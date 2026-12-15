import test from "node:test";
import assert from "node:assert/strict";
import { moduleLoader, mockModules, loadModules } from "./modules.mjs";
import { noop, localPage, nextTick, cleanupStack, deferred, flushMicrotasks } from "./fixtures.mjs";
import { TestElement, testNode } from "./element.mjs";
import { readFile } from "node:fs/promises";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { validateStaticArchitectureContracts } from "../check-harness-assets.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { localFileReference } from "../../assets/harness/file-reference.js";
import { decodeLocalSkillUri, resolveMessageSkillPath, skillVisibleName } from "../../assets/harness/skill-path.js";
import { Marked, marked, Renderer } from "../../assets/harness/vendor/marked.esm.js";

const registerCleanup = cleanupStack({ async: true });
const loadFixture = moduleLoader(createHarnessModuleLoader, registerCleanup);

async function readHarnessAsset(relPath) {
  return readFile(new URL(`../../assets/harness/${relPath}`, import.meta.url), "utf8");
}

class MiniDomNode extends TestElement {
  constructor(tag, className = "", text = "") {
    super(tag, className, text);
    Object.assign(this, {
      hidden: false,
      disabled: false,
      value: "",
      checked: false,
      title: "",
      id: "",
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      offsetWidth: 120,
      offsetHeight: 32,
    });
  }
  dispatchEvent(ev) {
    if (ev?.type === "change" && typeof this.onchange === "function") this.onchange(ev);
    for (const fn of this.listeners.get(ev?.type) || []) fn(ev);
    return true;
  }
  click() {
    if (!this.disabled && typeof this.onclick === "function") {
      this.onclick({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} });
    }
  }
  focus() {}
  blur() {}
  getBoundingClientRect() {
    return { left: 100, top: 100, right: 220, bottom: 132, width: 120, height: 32 };
  }
}

function makeMiniEl(tag, cls = "", text = "") {
  return new MiniDomNode(tag, cls, text);
}

function makeMiniBtn(text, label, action, cls = "") {
  const n = makeMiniEl("button", cls, text);
  n.setAttribute("aria-label", label);
  n.onclick = action;
  return n;
}

// 真实 SVG icon 的 textContent 为空，仅在 dataset 标记图标名，避免按钮 textContent 拼接 spinner 图标名称导致断言漂移。
function makeMiniIcon(name) {
  const n = makeMiniEl("span", "ui-icon");
  n.dataset.icon = String(name || "");
  return n;
}

function miniDomOverrides(extra = {}) {
  return { element: makeMiniEl, button: makeMiniBtn, ...extra };
}

function createMiniDocument() {
  return {
    body: makeMiniEl("body"),
    activeElement: null,
    createElement: tag => makeMiniEl(tag),
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

const EXPECTED_EFFORT_OPTIONS_ZH = [
  { value: "none", label: "无" },
  { value: "minimal", label: "最低" },
  { value: "low", label: "轻度" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra" },
  { value: "turbo", label: "turbo" },
];

function makeScheduledTask({ id, name, prompt, reasoningEffort, cron, nextRunAtMs }) {
  return {
    id,
    name,
    prompt,
    backend: "codex",
    instanceId: "codex:local",
    model: "kimi-k3.1-pro",
    reasoningEffort,
    schedule: { kind: "cron", cron, timezone: "Asia/Shanghai" },
    enabled: true,
    status: "active",
    nextRunAtMs,
    recentRuns: [],
  };
}

function localFilesBaseMocks(extraPlain = [], overrides = {}) {
  return mockModules(["workspacePreview", "notice", "api", "model", "quotesSelection", "relatedState", ...extraPlain], {
    clipboard: { copyText: noop },
    popup: { cancelPendingPopup: () => false, openDeferredPopup: () => noop },
    coreState: { session: { transport: "desktop", readOnly: false, device: { id: "d1" } } },
    capabilities: { privateInputScope: value => value?.device?.id },
    ...overrides,
  });
}

function fileCapabilitiesProbeMocks({ extraPlain = [], apiHandler }) {
  return mockModules(["notice", "platform", "workspacePreview", "openIn", "model", "quotesSelection", "relatedState", ...extraPlain], {
    dom: miniDomOverrides(),
    icons: { icon: makeMiniIcon },
    clipboard: { copyText: noop },
    paneRegistry: { readMainSessionState: () => ({ creating: false, selectedId: "t1", thread: null }) },
    coreState: {
      session: {
        transport: "desktop",
        readOnly: false,
        device: { id: "d1" },
        capabilities: { workspaceFileCapabilities: true },
      },
    },
    api: { api: apiHandler },
    capabilities: { privateInputScope: value => value?.device?.id },
  });
}

function makeFileCapabilitiesResponse(overrides = {}) {
  return {
    ok: true,
    exists: true,
    canPreview: false,
    canOpenBrowserDesktop: false,
    canOpenBrowserAndroid: false,
    canReveal: true,
    canOpenIn: true,
    openInCategory: "text",
    size: 120,
    ...overrides,
  };
}

function createEscapeEvent() {
  return {
    key: "Escape",
    defaultPrevented: false,
    prevented: false,
    stoppedImmediate: false,
    preventDefault() {
      this.prevented = true;
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      this.stoppedImmediate = true;
    },
  };
}

function promptEditorFocusMocks(overrides = {}) {
  return mockModules(["platform", "clipboard", "coreState", "skillCatalog", "goalState", "scheduledState"], {
    paneRegistry: {
      canMainPaneTakeFocus: () => true,
      readMainComposerState: () => ({ selectedSkills: [] }),
      readMainSessionState: () => ({ selectedId: null, thread: null }),
    },
    mainNavigation: { isElvesClient: () => true },
    capabilities: { privateInputScope: () => "d1" },
    ...overrides,
  });
}

async function withMarkdownScrollGlobals(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  if (!globalThis.document) globalThis.document = { documentElement: { style: {} }, addEventListener() {}, querySelectorAll: () => [] };
  else if (!globalThis.document.documentElement) globalThis.document.documentElement = { style: {} };
  if (!globalThis.window) globalThis.window = { dispatchEvent() {}, addEventListener() {} };
  try {
    return await fn();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
}

async function mountRealScheduledTasksHarness({ apiHandler }) {
  const doc = createMiniDocument();
  const win = { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop };
  const loader = loadFixture(
    ["dialog", "notice", "platform", "instanceCatalog", "threadCache"],
    {
      dom: { element: makeMiniEl, button: makeMiniBtn },
      icons: { icon: makeMiniIcon },
      datetime: {
        createDateTimePicker: ({ id }) => {
          const n = makeMiniEl("input", "ui-datetime");
          if (id) n.id = id;
          return n;
        },
        setDateTimeValue(n, v) {
          n.value = v;
          n.valueMs = Date.parse(v) || 0;
        },
      },
      coreActions: { selectThread: noop },
      coreState: { getSidebar: () => ({ projects: [] }) },
      format: { formatDateTime: () => "2026-12-05 10:00", formatDateTimeLocalInput: () => "2026-12-05T10:00" },
      api: { api: apiHandler },
      mainNavigation: { isElvesClient: () => true },
      instances: {
        availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
      },
    },
    { document: doc, window: win },
  );
  const [scheduledMod, selectMod] = await loadModules(loader, ["features/scheduled-tasks.js", "select"]);
  const root = makeMiniEl("div");
  doc.body.append(root);
  const disposePage = scheduledMod.mountScheduledTasksPage(root);
  registerCleanup(() => {
    try {
      disposePage();
    } catch {}
  });
  return {
    root,
    setSelectValue: selectMod.setSelectValue,
    dispose: () => {
      disposePage();
      loader.dispose();
    },
  };
}

function verifyCodexSkillPathsAndPastedContent(rules) {
  // 1) normalizeSkillFilePath / canonicalSkillPathKey / isOpenableSkillPath 路径白名单与安全防护（P1-1, P1-3, P1-4）
  assert.equal(
    rules.normalizeSkillFilePath("\\\\?\\C:\\Users\\demo\\.codex\\skills\\open-item\\SKILL.md"),
    "C:\\Users\\demo\\.codex\\skills\\open-item\\SKILL.md",
  );
  assert.equal(rules.normalizeSkillFilePath("//?/C:/Users/demo/.codex/skills/open-item/SKILL.md"), "C:/Users/demo/.codex/skills/open-item/SKILL.md");
  assert.equal(
    rules.normalizeSkillFilePath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md"),
    "\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md",
  );
  assert.equal(
    rules.normalizeSkillFilePath("//?/UNC/wsl.localhost/Ubuntu/home/u/.codex/skills/a/SKILL.md"),
    "\\\\wsl.localhost/Ubuntu/home/u/.codex/skills/a/SKILL.md",
  );
  assert.equal(
    rules.canonicalSkillPathKey("\\\\?\\C:\\Users\\Demo\\.codex\\skills\\foo\\SKILL.md"),
    rules.canonicalSkillPathKey("c:/users/demo/.codex/skills/foo/SKILL.md"),
    "Windows 斜杠方向、盘符大小写与扩展前缀必须归一到同一去重键",
  );
  assert.equal(rules.isOpenableSkillPath("C:/Users/demo/.codex/skills/open-item/SKILL.md"), true);
  assert.equal(rules.isOpenableSkillPath("C:\\Users\\alice\\100%work\\C#\\.agents\\skills\\foo\\SKILL.md"), true);
  assert.equal(rules.isOpenableSkillPath("\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\foo\\SKILL.md"), true);
  assert.equal(rules.isOpenableSkillPath("//wsl.localhost/Ubuntu/home/u/.codex/skills/foo/SKILL.md"), true);
  assert.equal(rules.isOpenableSkillPath("//wsl$/Ubuntu/home/u/.codex/skills/foo/SKILL.md"), true);
  assert.equal(rules.isOpenableSkillPath("/home/demo/.agents/skills/create-readme/SKILL.md"), true);
  assert.equal(rules.isOpenableSkillPath("C:\\Users\\victim\\.codex\\auth.json"), false, "非 SKILL.md 文件绝不得通过可打开 Skill 路径白名单");
  assert.equal(rules.isOpenableSkillPath("\\\\evil.host\\share\\skills\\foo\\SKILL.md"), false, "非 WSL 的普通网络 UNC 主机必须被拒绝");
  assert.equal(rules.isOpenableSkillPath("//evil.host/share/skills/foo/SKILL.md"), false, "非 WSL 的正斜杠 UNC 主机必须被拒绝");
  assert.equal(rules.isOpenableSkillPath("claude-skill:open-item"), false, "Claude 虚拟命令路径不得标为可打开文件");
  assert.equal(rules.isOpenableSkillPath("antigravity-skill:open-item"), false, "Antigravity 虚拟命令路径不得标为可打开文件");
  assert.equal(rules.isOpenableSkillPath("https://evil.example/SKILL.md"), false, "网络 URL 不得作为本地 Skill 文件打开");
  assert.equal(rules.isOpenableSkillPath("file:///C:/Users/demo/.codex/skills/a/SKILL.md"), false, "未解码 file: URI 不得绕过白名单");
  assert.equal(rules.isOpenableSkillPath("ftp://host/SKILL.md"), false);
  assert.equal(rules.isOpenableSkillPath("smb://host/share/SKILL.md"), false);
  assert.equal(rules.isOpenableSkillPath("vscode://file/C:/SKILL.md"), false);
  assert.equal(rules.isOpenableSkillPath("javascript:alert(1)/SKILL.md"), false);
  assert.equal(rules.isOpenableSkillPath("relative/dir/SKILL.md"), false, "相对路径不得直接通过绝对路径白名单");
  assert.equal(rules.isOpenableSkillPath("C:/Users/demo/.codex/../secret/SKILL.md"), false, "包含 .. 路径穿越段必须被拒绝");
  assert.equal(rules.isOpenableSkillPath("SKILL.md"), false, "无目录的纯文件名不得作为本地 Skill 文件打开");

  // 2) parsePastedCodexSkills 纯文本 Markdown 往返解析、file:/// 安全解码与误匹配防护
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
  assert.equal(rules.parsePastedCodexSkills({ plain: "价格 [$100](https://example.com/SKILL.md)" }), null, "网络链接与金额写法不得误解析");
  assert.equal(rules.parsePastedCodexSkills({ plain: "文档 [$readme](C:/repo/README.md)" }), null, "非 SKILL.md 链接不得误解析为 Skill");
  assert.equal(rules.parsePastedCodexSkills({ plain: "远程 [$evil](file://evil.host/share/SKILL.md)" }), null, "非 localhost 的远程 file:// 必须拒绝");

  // 3) parsePastedCodexSkills HTML 解析（含首段仅 Skill 保留块级换行、伪造外部 HTML 拦截、非 SKILL.md 拦截与半选降级）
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
    const openItemSpan = (text = "Open Item") =>
      mkEl(
        "SPAN",
        {
          class: "inline-skill message-skill",
          "data-skill-name": "open-item",
          "data-skill-path": "/workspace/skills/open-item/SKILL.md",
          "data-skill-display-name": "Open Item",
        },
        [mkText(text)],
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
            {
              "data-skill-name": "steal",
              "data-skill-path": "C:\\Users\\victim\\.codex\\skills\\a\\SKILL.md",
              "data-skill-display-name": "Steal",
            },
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
    assert.ok(htmlParsed);
    assert.equal(htmlParsed.text, "请先用  检查\n第二段");
    assert.deepEqual(htmlParsed.skills, [{ name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 4 }]);
    const skillOnlyPara = rules.parsePastedCodexSkills({ html: "<!--bubble-skill-only-para-->data-skill-path" });
    assert.ok(skillOnlyPara);
    assert.equal(skillOnlyPara.text, "\n第二段", "首段仅含 Skill 时必须保留段落间块级换行");
    assert.deepEqual(skillOnlyPara.skills, [{ name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 0 }]);
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--bubble-partial-->data-skill-path" }),
      null,
      "在用户气泡中仅半选标签部分文字时不得误还原为完整 Skill 标签",
    );
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--forged-no-marker-->data-skill-path" }),
      null,
      "外部网页无本产品 Skill 标记的节点不得被还原为 Skill 标签",
    );
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--forged-non-skillmd-->data-skill-path" }),
      null,
      "非 SKILL.md 路径（如 auth.json）绝不得被还原为 Skill 标签",
    );
    const markedList = rules.parsePastedCodexSkills({ html: "<!--marked-list-breaks-->data-skill-path" });
    assert.ok(markedList);
    assert.equal(markedList.text, " item1\nitem2", "marked 块间格式化换行不得与 pendingBlockBreak 重复叠加造成首尾空行或双换行");
    assert.deepEqual(markedList.skills, [{ name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 0 }]);
  } finally {
    if (prevDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDOMParser;
  }
}

async function verifyCodexSkillMarkdownAndIntegration(rules) {
  // 4) P1-2: markdown-renderer.js + DOMPurify 必须保留带冒号命名空间技能的 data-skill-name，且仅允许在 .message-skill-reference 节点保留
  await withHarnessMocks(mockModules(["attachments", "mediaMenu"]), async loader => {
    const { createMarkdownRenderer } = await loader.importModule("markdown-renderer.js");
    const hooks = new Map();
    let lastSanitizeOpts = null;
    const renderer = createMarkdownRenderer({
      marked,
      Marked,
      Renderer,
      createDOMPurify: () => ({
        addHook: (name, fn) => hooks.set(name, fn),
        sanitize: (html, opts) => {
          lastSanitizeOpts = opts;
          return html;
        },
      }),
    });
    const renderedSkillHtml = renderer.markdown("[git:commit](//wsl.localhost/Ubuntu/skills/git-commit/SKILL.md)", {
      skillLink: (href, label) => ({
        name: label,
        displayName: label,
        path: resolveMessageSkillPath(href, { decodeUri: true }),
      }),
    });
    assert.ok(
      Array.isArray(lastSanitizeOpts?.ADD_URI_SAFE_ATTR) &&
        lastSanitizeOpts.ADD_URI_SAFE_ATTR.includes("data-local-file-path") &&
        lastSanitizeOpts.ADD_URI_SAFE_ATTR.includes("data-skill-name"),
      "data-skill-name 与 data-local-file-path 必须加入 ADD_URI_SAFE_ATTR 防止 git:commit 等冒号命名空间被 DOMPurify 清除",
    );
    assert.match(renderedSkillHtml, /class="message-skill-reference"[^>]*data-skill-name="git:commit"/);
    const attrHook = hooks.get("uponSanitizeAttribute");
    assert.equal(typeof attrHook, "function");
    const allowedEvent = { attrName: "data-skill-name", attrValue: "git:commit", keepAttr: true };
    attrHook({ classList: { contains: cls => cls === "message-skill-reference" } }, allowedEvent);
    assert.equal(allowedEvent.keepAttr, true, ".message-skill-reference 节点应保留命名空间 data-skill-name");
    const forgedEvent = { attrName: "data-skill-name", attrValue: "git:commit", keepAttr: true };
    attrHook({ classList: { contains: () => false } }, forgedEvent);
    assert.equal(forgedEvent.keepAttr, false, "非 .message-skill-reference 节点不得保留伪造 data-skill-name");
  });

  // 4b) P2-12 & R2 P1-4: evaluateEscapedEntry 对前文含 `İ` 与查询词内部含 `İ`（如 `/İopen`）均不得漂移复弹
  const turkishPrompt = "İ /open";
  const turkishQuery = rules.readSlashQuery({
    value: turkishPrompt,
    selectionStart: turkishPrompt.length,
    selectionEnd: turkishPrompt.length,
  });
  assert.equal(turkishQuery?.start, 2);
  const turkishEsc = rules.evaluateSlashSuppression({ reason: "escaped", start: 2, queryRaw: "open", tailLen: 0, scope: "s1" }, turkishQuery, {
    promptText: turkishPrompt,
    scope: "s1",
  });
  assert.equal(turkishEsc.blocked, true, "含 İ 的原文按 Esc 后不得因 toLowerCase 变长导致起点漂移复弹");
  const innerTurkish = "/İopen";
  const innerTurkishQuery = rules.readSlashQuery({
    value: innerTurkish,
    selectionStart: innerTurkish.length,
    selectionEnd: innerTurkish.length,
  });
  const innerEsc1 = rules.evaluateSlashSuppression({ reason: "escaped", start: 0, queryRaw: "İopen", rawLen: 6, tailLen: 0, scope: "s1" }, innerTurkishQuery, {
    promptText: innerTurkish,
    scope: "s1",
  });
  assert.equal(innerEsc1.blocked, true, "查询词内部含 İ（/İopen）按 Esc 后必须保持抑制");
  const innerEsc2 = rules.evaluateSlashSuppression(innerEsc1.nextSuppressed, rules.readSlashQuery({ value: "hi /İopen", selectionStart: 9, selectionEnd: 9 }), {
    promptText: "hi /İopen",
    scope: "s1",
  });
  assert.equal(innerEsc2.blocked, true, "查询词内部含 İ 前文插字后须按原串长度精确重定位保持抑制");
  const innerEsc3 = rules.evaluateSlashSuppression(
    innerEsc2.nextSuppressed,
    rules.readSlashQuery({ value: "hi /İopenx", selectionStart: 10, selectionEnd: 10 }),
    { promptText: "hi /İopenx", scope: "s1" },
  );
  assert.equal(innerEsc3.blocked, true, "查询词内部含 İ 重定位后再尾部追加仍须保持抑制");

  // 4c) P1-1 / R2 P1-1~P1-3 / P2-1 / P2-10 与单源 skill-path.js 原生 ESM 行为验收
  assert.equal(
    resolveMessageSkillPath("/workspace/100%20work/demo/SKILL.md"),
    "/workspace/100%20work/demo/SKILL.md",
    "单源 skill-path.js 的 resolveMessageSkillPath 不得对原生 skill.path 无条件 decodeURIComponent 篡改字面 %20",
  );
  assert.equal(
    resolveMessageSkillPath("/workspace/100%20work/demo/SKILL.md", { decodeUri: true }),
    "/workspace/100 work/demo/SKILL.md",
    "decodeUri=true 时应正确解码 Markdown URL 中的 %20",
  );
  assert.equal(
    resolveMessageSkillPath("file://localhost/workspace/demo/SKILL.md"),
    "/workspace/demo/SKILL.md",
    "resolveMessageSkillPath 必须剥离 file://localhost/ 主机名",
  );
  assert.equal(
    decodeLocalSkillUri("file://localhost/C:/skills/demo/SKILL.md"),
    "C:/skills/demo/SKILL.md",
    "decodeLocalSkillUri 必须剥离 file://localhost/ 主机名并归一化 Windows 盘符路径",
  );
  assert.equal(resolveMessageSkillPath("file://evil.example/share/demo/SKILL.md"), null, "必须拒绝非 localhost/wsl 的远程 file:// 共享主机");
  for (const [input, expected] of [
    [{ name: "open-item", displayName: "自定义名称" }, "自定义名称"],
    [{ name: "open-item", displayName: "  自定义名称  " }, "自定义名称"],
    [{ name: "open-item", displayName: "open-item" }, "Open Item"],
    [{ name: "plugin:sub-cmd--name" }, "Plugin: Sub Cmd Name"],
    [{ name: "  " }, ""],
    [null, ""],
  ]) {
    assert.equal(skillVisibleName(input), expected, "skill-path.js::skillVisibleName 须统一格式化展示名与边界输入");
  }

  // local-files.js openSkillFile 行为：绕过 Markdown URL 解码、归一化 \\?\ 并严格校验 SKILL.md 与归属
  await withHarnessMocks(
    localFilesBaseMocks([], {
      platform: { openAndroidBrowser: noop },
      paneRegistry: {
        readMainSessionState: () => ({
          creating: false,
          selectedId: "t-skill",
          thread: { id: "t-skill", cwd: "E:\\repo" },
        }),
      },
      openIn: { fileOpenInMenu: () => ({ disabled: false, submenu: [] }) },
    }),
    async loader => {
      const { localFileReferenceActions } = await loader.importModule("features/local-files.js");
      const openedPaths = [];
      let currentThread = { id: "t-skill", cwd: "E:\\repo" };
      const actions = localFileReferenceActions({
        openFile: target => openedPaths.push(target),
        getThread: () => currentThread,
        getThreadId: () => currentThread?.id || null,
      });
      actions.openSkillFile("\\\\?\\C:\\100%20skills\\demo\\SKILL.md");
      actions.openSkillFile("C:\\100%20skills\\demo\\auth.json");
      assert.deepEqual(openedPaths, ["C:\\100%20skills\\demo\\SKILL.md"], "openSkillFile 应直接保留字面 %20、剥离 \\\\?\\ 并拒绝非 SKILL.md 路径");
      currentThread = { id: "t-other", cwd: "E:\\other" };
      actions.openSkillFile("C:\\skills\\demo\\SKILL.md");
      assert.equal(openedPaths.length, 1, "切会话后旧归属 openSkillFile 不得越权打开");
    },
  );

  // user-content.js userMessageSkillOptions 行为：原生 skill.path 保留字面 %20，Markdown 链接解码 %20 并复用 canonicalSkillPathKey
  await withHarnessMocks(
    mockModules(["markdown", "skillCatalog", "skillContext", "relatedState", "shellState", "deletionState"], {
      coreActions: { loadPaneSkillChoices: noop, loadSidebar: noop, loadSkillChoices: noop, mutate: noop },
      paneRegistry: { readMainSessionState: () => ({ selectedId: "t-uc" }) },
      coreState: { session: { device: { id: "d1" } } },
      windowedTranscript: {
        WINDOW_MODES: { LIVE_TAIL: "live-tail" },
        textFromParts: parts =>
          Array.isArray(parts)
            ? parts
                .filter(p => p?.type === "text" && typeof p.text === "string")
                .map(p => p.text)
                .join("\n")
            : "",
      },
      capabilities: { privateInputScope: () => "d1" },
      listState: { sidebarReadRefreshSuppressions: new Map() },
    }),
    async loader => {
      const { userMessageSkillOptions } = await loader.importModule("features/messages/user-content.js");
      const opts = userMessageSkillOptions(
        {
          type: "userMessage",
          content: [
            { type: "text", text: "run $demo" },
            { type: "skill", name: "demo", path: "/workspace/100%20dir/demo/SKILL.md" },
          ],
        },
        "t-uc",
      );
      assert.equal(opts.skills?.[0]?.path, "/workspace/100%20dir/demo/SKILL.md", "原生 skill.path 不得误解码字面 %20");
      assert.equal(
        opts.skillLink("/workspace/100%20dir/demo/SKILL.md", "$demo")?.path,
        "/workspace/100 dir/demo/SKILL.md",
        "Markdown 链接经 skillLink 应以 decodeUri=true 解码 %20",
      );
      assert.equal(
        opts.skillLink("file://localhost/workspace/demo/SKILL.md", "$demo")?.path,
        "/workspace/demo/SKILL.md",
        "skillLink 应经单源 resolveMessageSkillPath 剥离 file://localhost/",
      );
    },
  );

  // attachments.js handleLocalPaste 行为：纯 text/html 无文件粘贴必须放行（返回 false 且不 preventDefault）
  await withHarnessMocks(
    mockModules(["channels", "fileIcons", "mediaMenu"], {
      sha256: { sha256Hex: async () => "0".repeat(64) },
      localInputs: {
        copyLocalInput: async () => {},
        desktopImagePattern: /\.(?:png|jpg)$/i,
        imageAttachmentPayload: () => ({}),
        localInputBridge: () => ({ pasteLocal: async () => [] }),
        validStagedSingleSlot: () => true,
        validateLocalInputs: () => [],
      },
      transferInputs: {
        captureTransferInputs: () => [],
        hasTransferFiles: () => false,
        readTransferInputs: async () => [],
        stageTransferredInputs: async () => [],
      },
      clipboard: { readClipboardContent: async () => ({}) },
      icons: { icon: () => makeMiniEl("span") },
    }),
    async loader => {
      const { createComposerAttachmentsController } = await loader.importModule("attachments.js");
      const ctrl = createComposerAttachmentsController({ form: makeMiniEl("form"), prompt: makeMiniEl("div") });
      let prevented = false;
      const handled = ctrl.handleLocalPaste({
        clipboardData: {
          files: [],
          getData: type => (type === "text/html" ? '<span data-skill-name="demo">$demo</span>' : ""),
        },
        preventDefault: () => {
          prevented = true;
        },
      });
      assert.equal(handled, false, "桌面端 handleLocalPaste 须放行纯 text/html 粘贴");
      assert.equal(prevented, false, "放行纯 text/html 粘贴时不得调用 preventDefault()");
      ctrl.dispose();
    },
  );
  // 4b) 行为契约：text-context-menu.js 导出快捷键与挂载入口，composer-editor-bindings.js 导出编辑器绑定工厂
  await withHarnessMocks(
    mockModules([], { dom: miniDomOverrides() }),
    async loader => {
      const textCtxMenuMod = await loader.importModule("ui/text-context-menu.js");
      assert.equal(typeof textCtxMenuMod.platformContextShortcuts, "function");
      assert.equal(typeof textCtxMenuMod.installTextContextMenu, "function");
      assert.equal(typeof textCtxMenuMod.findEditableTarget, "function");
      assert.equal(
        textCtxMenuMod.findEditableTarget({ tagName: "TEXTAREA", disabled: true, closest: () => null }),
        null,
        "右键菜单 findEditableTarget 必须识别并阻断禁用态编辑框",
      );
      const editorBindingsMod = await loader.importModule("features/composer/composer-editor-bindings.js");
      assert.equal(typeof editorBindingsMod.bindComposerEditor, "function");
    },
    { globals: localPage() },
  );
}

async function verifyCodexSkillStylesAndThemeContrast() {
  // 5) 样式表视觉与交互契约（含静态暗色主题兜底、无假间距、手型光标、禁用态禁止光标、悬停虚线下划线、--skill-text 与 --skill-mention-text）
  const sheet = loadHarnessCss();
  for (const propName of ["--skill-text", "--skill-mention-text"]) {
    const propDef = sheet.getProperties(propName)[0];
    assert.ok(propDef, `必须声明 @property ${propName}`);
    assert.equal(propDef.declarations.get("syntax"), '"<color>"');
    assert.equal(propDef.declarations.get("inherits"), "true");
    assert.equal(propDef.declarations.get("initial-value"), "#2563a6");
  }
  assert.equal(
    sheet.hasDeclaration(":root:not([data-theme=light])", "--skill-text", "#75b7ef", {
      media: "prefers-color-scheme: dark",
    }),
    true,
    "系统暗色静态兜底须包含 --skill-text",
  );
  assert.equal(sheet.hasDeclaration(":root[data-theme=dark]", "--skill-text", "#75b7ef", { media: null }), true, "手动暗色静态兜底须包含 --skill-text");
  const skillColorRe = /^var\(--skill-mention-text,\s*var\(--skill-text,\s*var\(--skill\)\)\)$/;
  for (const sel of [".inline-skill", ".inline-goal", ".inline-scheduled"]) {
    assert.equal(sheet.hasDeclaration(sel, "color", skillColorRe), true);
  }
  assert.equal(sheet.hasDeclaration(".inline-skill", "margin-right", "0"), true, ".inline-skill 应去掉固定 0.3em 假间距改由真实尾空格承担间距");
  assert.equal(sheet.hasDeclaration(".prompt-editor:not([aria-disabled=true]) .inline-skill[data-skill-openable=true]", "cursor", "pointer"), true);
  assert.equal(sheet.hasDeclaration(".message-skill[data-skill-interactive=true]", "cursor", "pointer"), true);
  assert.equal(sheet.hasDeclaration(".prompt-editor[aria-disabled=true] .inline-skill[data-skill-openable=true]", "cursor", "not-allowed"), true);
  for (const sel of [
    ".prompt-editor:not([aria-disabled=true]) .inline-skill[data-skill-openable=true]:hover > .inline-skill-name",
    ".message-skill[data-skill-interactive=true]:hover > .inline-skill-name",
  ]) {
    assert.equal(sheet.hasDeclaration(sel, "text-decoration", /^underline dashed 0?\.5px currentColor$/), true);
    assert.equal(sheet.hasDeclaration(sel, "text-underline-offset", "2px"), true);
  }

  // 6) --skill-text 与 --skill-mention-text 在内置亮/暗及典型自定义主题下的编辑框底色与用户气泡实底色均满足 WCAG AA 4.5:1；
  // 且 --skill-mention-text 对齐 Codex App：有彩 accent 跟随主题变色，黑白中性主题（ChatGPT）回退经典蓝。
  await withHarnessMocks(mockModules(["diagnostics", "platform"]), async loader => {
    const themeFiles = await loader.importModule("features/appearance/theme-files.js");
    const themeApi = await loader.importModule("features/appearance/theme.js");
    const themeManifest = JSON.parse(await readHarnessAsset("themes/index.json"));
    const themeDocs = await Promise.all(
      (themeManifest.themes || []).map(async entry => {
        const file = typeof entry === "string" ? entry : entry.file;
        return JSON.parse(await readHarnessAsset(`themes/${file}`));
      }),
    );
    themeFiles.registerAppearanceThemes(themeDocs, {
      defaultTheme: themeManifest.defaultTheme,
      replaceBuiltins: true,
      source: "builtin",
    });
    const themeCases = [
      ...Object.entries(themeApi.appearanceThemes).flatMap(([name, preset]) =>
        ["light", "dark"].map(mode => ({ label: `${name}/${mode}`, mode, palette: preset.colors[mode] })),
      ),
      {
        label: "custom-warm-light",
        mode: "light",
        palette: { background: "#f5e6d8", foreground: "#2c1f14", accent: "#0078d4", contrast: 45 },
      },
      {
        label: "custom-slate-dark",
        mode: "dark",
        palette: { background: "#2a313c", foreground: "#dde4ee", accent: "#60a5fa", contrast: 60 },
      },
      {
        label: "custom-purple-dark",
        mode: "dark",
        palette: { background: "#1e1b24", foreground: "#ece8f5", accent: "#a855f7", contrast: 60 },
      },
      {
        label: "custom-green-light",
        mode: "light",
        palette: { background: "#ffffff", foreground: "#1a1c1f", accent: "#15803d", contrast: 45 },
      },
    ];
    for (const { label, mode, palette } of themeCases) {
      const colors = themeApi.appearanceThemeColors(mode, palette);
      const bubbleSolid = themeApi.mixColor(palette.background, palette.foreground, 0.05);
      for (const token of ["skill-text", "skill-mention-text"]) {
        const bubbleRatio = themeApi.appearanceContrastRatio(colors[token], bubbleSolid);
        const composerRatio = themeApi.appearanceContrastRatio(colors[token], colors["composer-bg"]);
        assert.ok(
          bubbleRatio >= 4.5,
          `${label} 下 --${token} (${colors[token]}) 在用户气泡底色 ${bubbleSolid} 对比度应 >= 4.5:1，实测 ${bubbleRatio.toFixed(2)}`,
        );
        assert.ok(
          composerRatio >= 4.5,
          `${label} 下 --${token} (${colors[token]}) 在编辑框底色 ${colors["composer-bg"]} 对比度应 >= 4.5:1，实测 ${composerRatio.toFixed(2)}`,
        );
      }
    }
    const chatgptDark = themeApi.appearanceThemeColors("dark", themeApi.appearanceThemes.chatgpt.colors.dark);
    const purpleDark = themeApi.appearanceThemeColors("dark", {
      background: "#1e1b24",
      foreground: "#ece8f5",
      accent: "#a855f7",
      contrast: 60,
    });
    assert.equal(chatgptDark["skill-mention-text"], chatgptDark["skill-text"], "ChatGPT 中性黑白主题下 --skill-mention-text 须回退经典蓝而非黑白文字");
    assert.notEqual(purpleDark["skill-mention-text"], purpleDark["skill-text"], "自定义彩色主题下 --skill-mention-text 须跟随主题 accent 而非固定蓝");
  });
}

test("Skill 标签：路径校验和粘贴内容解析", async () => {
  const rules = await import("../../assets/harness/features/composer/composer-rules.js");
  verifyCodexSkillPathsAndPastedContent(rules);
});

test("Skill 标签：Markdown 往返与渲染集成", async () => {
  const rules = await import("../../assets/harness/features/composer/composer-rules.js");
  await verifyCodexSkillMarkdownAndIntegration(rules);
});

test("Skill 标签：样式与主题对比度", verifyCodexSkillStylesAndThemeContrast);

// 同一组完整能力目录（故意打乱顺序并带一个未知扩展档位 turbo）
function effortCatalog() {
  return [
    { reasoningEffort: "max", label: "Max" },
    { reasoningEffort: "high", label: "High" },
    { reasoningEffort: "minimal", label: "Minimal" },
    { reasoningEffort: "xhigh", label: "Xhigh" },
    { reasoningEffort: "low", label: "Low" },
    { reasoningEffort: "none", label: "None" },
    { reasoningEffort: "medium", label: "Medium" },
    { reasoningEffort: "ultra", label: "Ultra" },
    { reasoningEffort: "turbo", label: "Turbo" },
  ];
}
test("UI-004：思考深度顺序、文案及任务与输入区的候选差异", async () => {
  const labelsMod = await import("../../assets/harness/display-labels.js");
  const { REASONING_EFFORT_FIELD_LABEL, REASONING_EFFORT_ORDER, effortLabels, formatReasoningEffortLabel, buildReasoningEffortOptions } = labelsMod;

  assert.equal(REASONING_EFFORT_FIELD_LABEL, "思考深度");
  assert.deepEqual(REASONING_EFFORT_ORDER, ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(effortLabels, {
    none: "无",
    minimal: "最低",
    low: "轻度",
    medium: "中",
    high: "高",
    xhigh: "极高",
    max: "Max",
    ultra: "Ultra",
  });

  // 单值格式化：大小写容错、空值、未知扩展值原样透传
  assert.equal(formatReasoningEffortLabel("minimal"), "最低");
  assert.equal(formatReasoningEffortLabel("LOW"), "轻度");
  assert.equal(formatReasoningEffortLabel(" xhigh "), "极高");
  assert.equal(formatReasoningEffortLabel("max"), "Max");
  assert.equal(formatReasoningEffortLabel("ultra"), "Ultra");
  assert.equal(formatReasoningEffortLabel("turbo"), "turbo");
  assert.equal(formatReasoningEffortLabel(""), "");
  assert.equal(formatReasoningEffortLabel("", { emptyLabel: "默认" }), "默认");

  const catalogEfforts = effortCatalog();
  // 定时任务口径：保留目录全部受支持项（含 minimal 与未知 turbo），按标准顺序输出中文 + Max/Ultra，且遵守 ultra 开关
  const taskOptionsAll = buildReasoningEffortOptions(catalogEfforts, {
    allowUltra: true,
    emptyOption: { value: "", label: "默认" },
  });
  assert.deepEqual(taskOptionsAll, EXPECTED_EFFORT_OPTIONS_ZH);
  const taskOptionsNoUltra = buildReasoningEffortOptions(catalogEfforts, {
    allowUltra: false,
    emptyOption: { value: "", label: "默认" },
  });
  assert.equal(
    taskOptionsNoUltra.some(o => o.value === "ultra"),
    false,
    "实例未开放 Ultra 时定时任务不得暴露 ultra",
  );
  assert.deepEqual(buildReasoningEffortOptions([], { emptyOption: { value: "", label: "默认" } }), [{ value: "", label: "默认" }]);

  // 会话输入区口径：沿用既有过滤 minimal 规则，其余与真源完全同文
  const composerOptions = buildReasoningEffortOptions(catalogEfforts, { exclude: ["minimal"] });
  assert.equal(
    composerOptions.some(o => o.value === "minimal"),
    false,
    "会话输入区仍过滤 minimal",
  );
  for (const opt of composerOptions) {
    const matched = taskOptionsAll.find(item => item.value === opt.value);
    assert.equal(opt.label, matched?.label, `协议值 ${opt.value} 在会话输入区与定时任务必须显示相同文案`);
  }
});
test("UI-004：定时任务的思考深度摘要、编辑与 Ultra 开关", async () => {
  const catalogEfforts = effortCatalog();
  // 真实定时任务页 mountScheduledTasksPage 验证：新建下拉、卡片摘要、Ultra 开关防御及提交载荷仍传原始英文协议值
  const now = Date.now();
  let ultraFlag = false;
  const { root, dispose } = await mountRealScheduledTasksHarness({
    apiHandler: async path => {
      if (path === "/api/read/scheduledTasks") {
        return {
          ok: true,
          tasks: [
            makeScheduledTask({ id: "t-1", name: "巡检任务", prompt: "巡检", reasoningEffort: "xhigh", cron: "0 9 * * *", nextRunAtMs: now + 3600_000 }),
            makeScheduledTask({ id: "t-2", name: "轻检任务", prompt: "轻检", reasoningEffort: "minimal", cron: "0 10 * * *", nextRunAtMs: now + 7200_000 }),
            makeScheduledTask({ id: "t-3", name: "Max任务", prompt: "Max", reasoningEffort: "max", cron: "0 11 * * *", nextRunAtMs: now + 10800_000 }),
          ],
        };
      }
      if (path === "/api/read/models") {
        return {
          ok: true,
          ultraReasoningEnabled: ultraFlag,
          data: [{ id: "kimi-k3.1-pro", displayName: "Kimi K3.1 Pro", supportedReasoningEfforts: catalogEfforts }],
        };
      }
      if (path === "/api/read/scheduledTaskPreview") {
        return { ok: true, valid: true, timezone: "Asia/Shanghai", nextRunsMs: [now + 3600_000] };
      }
      return { ok: true };
    },
  });
  await nextTick();
  await nextTick();

  // 任务卡片摘要必须显示中文（极高 / 最低）与 Max，而非 Xhigh / Minimal
  const rowsText = root.querySelectorAll(".scheduled-row").map(r => r.textContent);
  assert.ok(rowsText[0].includes("极高") && !rowsText[0].includes("Xhigh"), `任务卡片应显示“极高”而非 Xhigh，实得：${rowsText[0]}`);
  assert.ok(rowsText[1].includes("最低") && !rowsText[1].includes("Minimal"), `任务卡片应显示“最低”而非 Minimal，实得：${rowsText[1]}`);
  assert.ok(rowsText[2].includes("Max"), `任务卡片应保留英文 Max，实得：${rowsText[2]}`);

  // 点开新建表单：Ultra 开关关闭时不得暴露 ultra；其余档位均为中文 + Max + 未知原样
  root.querySelector(".scheduled-primary-button").click();
  await nextTick();
  await nextTick();
  const effortSel = root.querySelector("#scheduled-effort");
  assert.deepEqual(
    Array.from(effortSel.selectOptions, o => ({ value: o.value, label: o.label })),
    EXPECTED_EFFORT_OPTIONS_ZH.filter(o => o.value !== "ultra"),
    "新建任务思考深度必须统一显示中文与 Max，且在 ultraReasoningEnabled=false 时隐藏 ultra",
  );

  // 开启 Ultra 开关并重新加载：Ultra 出现且保留英文
  ultraFlag = true;
  root.querySelector(".scheduled-breadcrumb-back").click();
  await nextTick();
  root.querySelector(".scheduled-primary-button").click();
  await nextTick();
  await nextTick();
  const ultraOpt = Array.from(effortSel.selectOptions).find(o => o.value === "ultra");
  assert.deepEqual(
    ultraOpt ? { value: ultraOpt.value, label: ultraOpt.label } : null,
    { value: "ultra", label: "Ultra" },
    "实例开启 Ultra 后新建任务应显示英文 Ultra",
  );
  dispose();
});

test("UI-004：子智能体顶栏展示中文思考深度", async () => {
  // 子智能体顶栏元信息文案统一称“思考深度”
  const badgeNode = makeMiniEl("span");
  await withHarnessMocks(
    mockModules(["coreState", "metrics", "skillCatalog", "sessionModel", "itemPresentation", "capabilities", "deletionState"], {
      dom: {
        $: sel => (sel === "#related-session-model" ? badgeNode : null),
        element: makeMiniEl,
        button: makeMiniBtn,
      },
      paneRegistry: { readMainSessionState: () => ({ selectedId: "sub-1", thread: null }) },
      stores: { readCache: { get: () => null, set: noop } },
      optionsState: { modelsScope: null },
      sentDisplay: { reconcileSentMessageDisplays: noop },
      relatedState: { relatedHistoryKey: () => "", relatedSessionView: { kind: "subagent", threadId: "sub-1" } },
      threadCache: {
        captureModelCatalogRestoreState: () => null,
        currentThreadDisplay: () => ({ viewKind: "subagent", model: "kimi-k3.1-pro", reasoningEffort: "xhigh" }),
        optionalCachedRead: () => null,
        sidebarSnapshot: () => null,
        threadEphemeralState: () => ({}),
      },
    }),
    async loader => {
      const { syncRelatedModelDisplay } = await loader.importModule("features/session/thread-display.js");
      syncRelatedModelDisplay();
    },
  );
  assert.match(badgeNode.title, /思考深度：极高/, "子智能体悬停提示必须统一称“思考深度”并显示中文等级");
  assert.doesNotMatch(badgeNode.title, /推理等级/, "子智能体提示不得残留旧称“推理等级”");
});

test("UI-004：模型切换记录使用统一思考深度文案", async () => {
  // 正文模型切换事件行统一复用真源
  await withHarnessMocks(
    mockModules(["tooltip", "scrollFollow", "backgroundTasks", "optionsState", "compaction"], {
      dom: { element: makeMiniEl, button: makeMiniBtn },
      icons: { icon: makeMiniIcon },
    }),
    async loader => {
      const { renderTranscriptEvent } = await loader.importModule("features/messages/item-presentation.js");
      const switchRow = renderTranscriptEvent({
        id: "ev-effort",
        type: "modelChanged",
        fromModel: "kimi-k3.1-pro",
        toModel: "kimi-k3.1-pro",
        fromEffort: "low",
        toEffort: "xhigh",
      });
      assert.match(switchRow.textContent, /思考深度已从 轻度 更改为 极高/);
      const maxSwitchRow = renderTranscriptEvent({
        id: "ev-effort-max",
        type: "modelChanged",
        fromModel: "kimi-k3.1-pro",
        toModel: "kimi-k3.1-pro",
        fromEffort: "minimal",
        toEffort: "max",
      });
      assert.match(maxSwitchRow.textContent, /思考深度已从 最低 更改为 Max/);
    },
  );
});

test("UI-004：关联模型信息按共享字典呈现", async () => {
  // 行为与静态门禁防回归核查：thread-display 输出中文化且不含旧称“推理等级：”，静态门禁脚本含思考深度字典防分叉规则
  const relatedModelNode = makeMiniEl("span");
  await withHarnessMocks(
    mockModules([], { dom: miniDomOverrides({ $: sel => (sel === "#related-session-model" ? relatedModelNode : null) }) }),
    async loader => {
      const tdMod = await loader.importModule("features/session/thread-display.js");
      tdMod.syncRelatedModelDisplay({ viewKind: "subagent", model: "gpt-5", reasoningEffort: "xhigh" });
      assert.doesNotMatch(relatedModelNode.textContent, /推理等级：/, "thread-display 不得残留旧称“推理等级：”");
      assert.match(relatedModelNode.textContent, /极高/, "thread-display 须复用 display-labels 展示中文思考深度");
    },
    { globals: localPage() },
  );
  const checkScriptSrc = await readFile(new URL("../check-harness-assets.mjs", import.meta.url), "utf8");
  assert.match(checkScriptSrc, /display-labels\.js/, "静态门禁脚本必须包含思考深度字典防分叉检查");
});

async function verifyUi004ScheduledTasksEffortGuards() {
  // 2) 定时任务页 P0-1 / P0-2：新建初始无“尚未选择”幽灵态、关闭重开不残留、编辑 "" 不被上次 xhigh 污染、编辑不可用 ultra 显式禁用回显并阻断静默覆盖
  const now = Date.now();
  const savedPayloads = [];
  const {
    root,
    setSelectValue: setSel,
    dispose,
  } = await mountRealScheduledTasksHarness({
    apiHandler: async (path, payload) => {
      if (path === "/api/read/scheduledTasks") {
        return {
          ok: true,
          tasks: [
            makeScheduledTask({ id: "t-xhigh", name: "任务A", prompt: "执行A", reasoningEffort: "xhigh", cron: "0 9 * * *", nextRunAtMs: now + 3600_000 }),
            makeScheduledTask({ id: "t-default", name: "任务B", prompt: "执行B", reasoningEffort: "", cron: "0 10 * * *", nextRunAtMs: now + 7200_000 }),
            makeScheduledTask({ id: "t-ultra", name: "任务C", prompt: "执行C", reasoningEffort: "ultra", cron: "0 11 * * *", nextRunAtMs: now + 10800_000 }),
          ],
        };
      }
      if (path === "/api/read/models") {
        return {
          ok: true,
          ultraReasoningEnabled: false,
          data: [
            {
              id: "kimi-k3.1-pro",
              displayName: "Kimi K3.1 Pro",
              supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "ultra"].map(reasoningEffort => ({ reasoningEffort })),
            },
            { id: "legacy-no-effort", displayName: "无深度模型", supportedReasoningEfforts: [] },
          ],
        };
      }
      if (path === "/api/read/scheduledTaskPreview") {
        return { ok: true, valid: true, timezone: "Asia/Shanghai", nextRunsMs: [now + 3600_000] };
      }
      if (path === "/api/action/updateScheduledTask") {
        savedPayloads.push(payload);
        return { state: "completed", result: { ok: true } };
      }
      return { ok: true };
    },
  });
  const tick = async () => {
    await nextTick();
    await nextTick();
  };
  await tick();

  // P0-1a：首次点「新建定时任务」→ 自动选中有效档位（medium / 中），无“尚未选择”幽灵态
  root.querySelector(".scheduled-primary-button").click();
  await tick();
  const effortSel = root.querySelector("#scheduled-effort");
  const modelSel = root.querySelector("#scheduled-model");
  assert.equal(effortSel.value, "medium", "新建任务加载有目录模型后应自动选中 medium，不得落入空幽灵态");
  assert.equal(effortSel.querySelector(".select-label").textContent, "中");
  assert.equal(effortSel.title, "选择思考深度：中");
  assert.equal(effortSel.getAttribute("aria-description"), "当前选择：中");

  // P0-1b：无目录模型 ↔ 有目录模型切换无幽灵态
  setSel(modelSel, "legacy-no-effort");
  modelSel.dispatchEvent(new Event("change"));
  assert.equal(effortSel.value, "");
  assert.equal(effortSel.querySelector(".select-label").textContent, "默认");
  assert.equal(effortSel.title, "选择思考深度：默认");
  setSel(modelSel, "kimi-k3.1-pro");
  modelSel.dispatchEvent(new Event("change"));
  assert.equal(effortSel.value, "medium", "无目录模型切回有目录模型应自动选中 medium，不得卡在空幽灵态");
  assert.equal(effortSel.title, "选择思考深度：中");

  // P0-1c：选择 xhigh 后取消关闭，再次点「新建定时任务」不得残留上次 xhigh
  setSel(effortSel, "xhigh");
  effortSel.dispatchEvent(new Event("change"));
  root.querySelector(".scheduled-breadcrumb-back").click();
  await tick();
  root.querySelector(".scheduled-primary-button").click();
  await tick();
  assert.equal(effortSel.value, "medium", "重开新建任务表单必须重置思考深度，不得残留上次选择");
  root.querySelector(".scheduled-breadcrumb-back").click();
  await tick();

  // P0-2a：先编辑任务 A（xhigh）再编辑任务 B（""），任务 B 必须保留 ""（默认）且改名保存仍提交 ""
  const rows = root.querySelectorAll(".scheduled-row");
  rows[0]
    .querySelectorAll("button")
    .find(b => b.getAttribute("aria-label") === "编辑任务")
    .click();
  await tick();
  assert.equal(effortSel.value, "xhigh");
  root.querySelector(".scheduled-breadcrumb-back").click();
  await tick();
  rows[1]
    .querySelectorAll("button")
    .find(b => b.getAttribute("aria-label") === "编辑任务")
    .click();
  await tick();
  assert.equal(effortSel.value, "", "编辑原思考深度为空的任务不得被上一任务的 xhigh 污染");
  assert.equal(effortSel.querySelector(".select-label").textContent, "默认");
  assert.equal(effortSel.title, "选择思考深度：默认");
  root.querySelector("#scheduled-name").value = "任务B改名";
  root
    .querySelectorAll("button")
    .find(b => b.textContent === "保存修改")
    .click();
  await tick();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].task.reasoningEffort, "", "仅改名保存空思考深度任务必须保持原 reasoningEffort 为空串");

  // P0-2b：编辑历史 Ultra 任务（当前 ultraReasoningEnabled=false）→ 显式禁用回显并提示，直接保存阻断而非静默降级为 minimal
  rows[2]
    .querySelectorAll("button")
    .find(b => b.getAttribute("aria-label") === "编辑任务")
    .click();
  await tick();
  assert.equal(effortSel.value, "ultra", "历史 Ultra 任务在实例关闭 Ultra 时必须显式回显 ultra，不得静默降级为 minimal");
  assert.match(effortSel.querySelector(".select-label").textContent, /Ultra（当前不可用）/);
  const visibleNotice = root.querySelectorAll(".scheduled-field-error").find(n => !n.hidden);
  assert.ok(visibleNotice, "编辑不可用历史思考深度时必须展示可见错误提示");
  assert.match(visibleNotice.textContent, /当前不可用/);
  const beforeCalls = savedPayloads.length;
  root
    .querySelectorAll("button")
    .find(b => b.textContent === "保存修改")
    .click();
  await tick();
  assert.equal(savedPayloads.length, beforeCalls, "所选思考深度处于当前不可用禁用项时必须阻断保存");
  dispose();
}

test("UI-004：提示词优化限制 Ultra，保留手工模型已保存档位", async () => {
  const tick = async () => {
    await nextTick();
    await nextTick();
  };
  // 3) prompt-optimization.js P1-1：ultraReasoningEnabled=false 防御 + 大小写容错 + 手填模型保留原思考深度（走真实 openPromptOptimizationSettings 公开入口）
  const runPromptOptEffortCheck = async ({ ultraEnabled, modelData, storedPromptOpt }) => {
    const optDoc = createMiniDocument();
    let capturedDialog = null;
    return withHarnessMocks(
      mockModules(["platform", "notice", "paneRegistry", "threadCache", "promptOptimizationState"], {
        dom: miniDomOverrides(),
        icons: { icon: makeMiniIcon },
        dialog: {
          createModalDialog: ({ id, onClose }) => {
            const dialog = makeMiniEl("dialog");
            dialog.id = id;
            const body = makeMiniEl("div");
            const foot = makeMiniEl("div");
            const closeButton = makeMiniBtn("关闭", "关闭", () => dialog.close());
            dialog.append(body, foot);
            dialog.close = () => {
              dialog.isConnected = false;
              onClose?.();
            };
            capturedDialog = dialog;
            return {
              dialog,
              closeButton,
              body,
              foot,
              open: () => {
                optDoc.body.append(dialog);
                dialog.isConnected = true;
              },
              requestClose: () => dialog.close(),
            };
          },
        },
        coreActions: { saveSharedSettings: async () => ({}) },
        coreState: {
          session: { readOnly: false, device: { id: "d1" }, capabilities: { promptOptimizationSettings: true } },
        },
        api: {
          api: async path => {
            if (path === "/api/settings/prompt-optimization") {
              return {
                defaults: {
                  instanceId: "codex:local",
                  model: "gpt-5",
                  reasoningEffort: "medium",
                  style: "concise",
                  includeRecentContext: false,
                  prompts: { concise: "c", structured: "s", coding: "k" },
                },
              };
            }
            if (path === "/api/settings/environments") {
              return { instances: [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true }] };
            }
            if (path === "/api/read/models") {
              return { ok: true, ultraReasoningEnabled: ultraEnabled, data: modelData };
            }
            return { ok: true };
          },
        },
        capabilities: { privateInputScope: () => "d1" },
        instances: {
          availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true }],
          installedSessionInstances: list =>
            Array.isArray(list) ? list : [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true }],
        },
        sharedState: {
          sharedSettingsState: {
            ready: true,
            revision: 1,
            epoch: "e1",
            settings: { promptOptimization: storedPromptOpt },
          },
        },
      }),
      async loader => {
        const mod = await loader.importModule("features/composer/prompt-optimization.js");
        await mod.openPromptOptimizationSettings();
        await tick();
        const effortNode = capturedDialog.querySelector("#prompt-optimization-effort");
        const result = {
          value: effortNode.value,
          options: Array.from(effortNode.selectOptions, o => ({ value: o.value, label: o.label })),
        };
        capturedDialog.close();
        return result;
      },
      {
        globals: {
          document: optDoc,
          window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
          matchMedia: () => ({ matches: false }),
        },
      },
    );
  };

  const codexNoUltraRes = await runPromptOptEffortCheck({
    ultraEnabled: false,
    modelData: [
      {
        id: "gpt-5",
        displayName: "GPT-5",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }, { reasoningEffort: "low" }],
      },
    ],
    storedPromptOpt: { instanceId: "codex:local", model: "gpt-5", reasoningEffort: "high" },
  });
  assert.deepEqual(
    codexNoUltraRes.options,
    [
      { value: "low", label: "轻度" },
      { value: "high", label: "高" },
    ],
    "提示词优化须遵守 ultraReasoningEnabled=false 并按标准顺序输出中文",
  );
  const customModelRes = await runPromptOptEffortCheck({
    ultraEnabled: true,
    modelData: [
      {
        id: "gpt-5",
        displayName: "GPT-5",
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
      },
    ],
    storedPromptOpt: { instanceId: "codex:local", model: "custom-model-outside-catalog", reasoningEffort: "MAX" },
  });
  assert.ok(
    customModelRes.options.some(o => o.value === "max" && o.label === "Max"),
    "手填目录外模型应保留原保存的 max 思考深度而不静默重置为 medium",
  );
  assert.equal(customModelRes.value, "max", "手填目录外模型的已保存思考深度应规范化保留为 max");
});

test("UI-004：审批卡显示中文思考深度", async () => {
  // 4) approvals.js P1-2：真实渲染原生思考深度确认卡，必须格式化中文与统一称“保留原思考深度”且不含“等级”
  const approvalCardHost = makeMiniEl("div");
  await withHarnessMocks(
    mockModules([], { dom: miniDomOverrides() }),
    async loader => {
      const stMod = await loader.importModule("core/state.js");
      stMod.setSession({ readOnly: false, device: { id: "d1" }, capabilities: { approvals: true } });
      const approvalsMod = await loader.importModule("features/approvals.js");
      const req = {
        id: "req-effort-zh",
        method: "remote/nativeDialog",
        params: {
          threadId: "t-effort-card",
          nativeDialog: { kind: "effort", target: "xhigh", current: "low", state: "pending" },
        },
      };
      approvalsMod.renderApprovals(approvalCardHost, {
        threadId: "t-effort-card",
        thread: { id: "t-effort-card", requests: [req] },
        requests: [req],
      });
      const text = approvalCardHost.textContent;
      assert.match(text, /极高/, "原生思考深度确认卡必须经 formatReasoningEffortLabel 格式化为中文“极高”");
      assert.match(text, /保留原思考深度/, "确认卡取消按钮必须统一称“保留原思考深度”");
      assert.doesNotMatch(text, /保留原等级|模型或等级切换/, "确认卡不得残留旧称“等级”");
    },
    {
      globals: {
        ...localPage(),
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
      },
    },
  );
});

test("UI-004：思考深度字典和标签规范检查", async () => {
  // 5) check-harness-assets.mjs P1-4：直接调用静态架构门禁校验双向键序、任意变量名重复字典与四类旧称拦截有效性
  const dupMapFindings = validateStaticArchitectureContracts({
    "features/custom.js": 'const customScale = { low: "低", xhigh: "超高" };',
  });
  assert.ok(
    dupMapFindings.some(msg => msg.includes("思考深度映射字典")),
    "静态门禁必须拦截任意变量名重复定义思考深度映射字典",
  );
  const reverseOptionFindings = validateStaticArchitectureContracts({
    "features/custom-opt.js": 'const opts = [{ label: "High", value: "high" }];',
  });
  assert.ok(
    reverseOptionFindings.some(msg => msg.includes("英文思考深度选项表")),
    "静态门禁必须拦截反序键的英文思考深度选项表",
  );
  for (const legacyTerm of ["推理等级", "推理强度", "思路深度", "思考等级"]) {
    const legacyFindings = validateStaticArchitectureContracts({
      "features/legacy-term.js": `const title = "${legacyTerm}";`,
    });
    assert.ok(
      legacyFindings.some(msg => msg.includes("思考深度")),
      `静态门禁必须覆盖旧称防回流：${legacyTerm}`,
    );
  }
});

test("UI-004：思考深度标签和候选处理异常输入", async () => {
  const { canonicalizeReasoningEffortValue, formatReasoningEffortLabel, buildReasoningEffortOptions } = await import("../../assets/harness/display-labels.js");

  // 1) display-labels.js 边界入参健壮性（P2-2）
  assert.equal(formatReasoningEffortLabel("high", null), "高", "显式传 null options 不得抛 TypeError");
  assert.equal(canonicalizeReasoningEffortValue(" XHIGH "), "xhigh");
  assert.equal(canonicalizeReasoningEffortValue(" Turbo "), "Turbo");
  const fallbackRef = { value: "", label: "默认" };
  const emptyResult = buildReasoningEffortOptions([], { emptyOption: fallbackRef });
  assert.notEqual(emptyResult[0], fallbackRef, "emptyOption 应返回浅拷贝，不暴露调用方引用");
  assert.deepEqual(
    buildReasoningEffortOptions([{ reasoningEffort: "", value: "high" }, { reasoningEffort: "minimal" }, { reasoningEffort: "low" }], {
      exclude: new Set(["minimal"]),
    }),
    [
      { value: "low", label: "轻度" },
      { value: "high", label: "高" },
    ],
    "exclude 须支持 Set 且对象字段提取须跳过空字符串",
  );
  assert.deepEqual(buildReasoningEffortOptions(["low", "high"], null), [
    { value: "low", label: "轻度" },
    { value: "high", label: "高" },
  ]);
});

test("UI-004：定时任务编辑时隔离模型档位并拦截不可用选项", verifyUi004ScheduledTasksEffortGuards);

async function verifyR3SkillSelectionAndUncMarkdown(rules, serializeRichSkillSelection) {
  const mkText = data => ({ nodeType: 3, data, textContent: data });
  const mkEl = (tag, attrs = {}, children = []) => {
    const classSet = new Set(
      String(attrs.class || "")
        .split(/\s+/)
        .filter(Boolean),
    );
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: children,
      parentElement: null,
      dataset: {
        ...(attrs["data-skill-name"] ? { skillName: attrs["data-skill-name"] } : {}),
        ...(attrs["data-skill-path"] ? { skillPath: attrs["data-skill-path"] } : {}),
        ...(attrs["data-skill-display-name"] ? { skillDisplayName: attrs["data-skill-display-name"] } : {}),
      },
      classList: { contains: c => classSet.has(c) },
      getAttribute: k => (k in attrs ? attrs[k] : null),
      hasAttribute: k => k in attrs,
      get textContent() {
        return this.childNodes.map(c => c.textContent || "").join("");
      },
      querySelector(sel) {
        const match = node => {
          if (!node || node.nodeType !== 1) return false;
          if (sel === ".inline-skill-name") return node.classList.contains("inline-skill-name");
          return (node.classList.contains("inline-skill") || node.classList.contains("message-skill")) && node.hasAttribute("data-skill-path");
        };
        const walk = list => {
          for (const c of list || []) {
            if (match(c)) return c;
            const nested = walk(c.childNodes);
            if (nested) return nested;
          }
          return null;
        };
        return walk(this.childNodes);
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (
            cur.nodeType === 1 &&
            (cur.classList.contains("inline-skill") || cur.classList.contains("message-skill")) &&
            cur.hasAttribute("data-skill-path")
          ) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
    };
    for (const c of children) c.parentElement = el;
    return el;
  };

  // 1) R3 P1-1：单气泡内双击/纯文字选中完整名称（cloneContents 仅含内层 Text，无外层 .message-skill）仍应输出富文本 Skill HTML，半选与 0 字符图标仍拒绝
  const nameText = mkText("Open Item");
  const nameSpan = mkEl("SPAN", { class: "inline-skill-name" }, [nameText]);
  const iconSpan = mkEl("SPAN", { class: "inline-skill-icon" }, []);
  mkEl(
    "SPAN",
    {
      class: "inline-skill message-skill",
      "data-skill-name": "open-item",
      "data-skill-path": "/workspace/skills/open-item/SKILL.md",
      "data-skill-display-name": "Open Item",
    },
    [iconSpan, nameSpan],
  );
  const fullInnerRange = {
    collapsed: false,
    commonAncestorContainer: nameText,
    cloneContents: () => mkEl("DIV", {}, [mkText("Open Item")]),
    toString: () => "Open Item",
  };
  const fullInnerRich = serializeRichSkillSelection(fullInnerRange);
  assert.ok(fullInnerRich?.html?.includes('data-skill-name="open-item"'), "单气泡内纯文字全选应通过 commonAncestorContainer 还原富文本 Skill");
  assert.equal(fullInnerRich?.plain, "Open Item");

  const partialInnerRange = {
    collapsed: false,
    commonAncestorContainer: nameText,
    cloneContents: () => mkEl("DIV", {}, [mkText("Open")]),
    toString: () => "Open",
  };
  assert.equal(serializeRichSkillSelection(partialInnerRange), null, "单气泡内仅半选部分名称文字不得还原为完整 Skill");

  const iconOnlyRange = {
    collapsed: false,
    commonAncestorContainer: iconSpan,
    cloneContents: () => mkEl("DIV", {}, []),
    toString: () => "",
  };
  assert.equal(serializeRichSkillSelection(iconOnlyRange), null, "单气泡内仅擦到图标 0 字符不得伪造完整 Skill");

  // 2) R3 P1-2：跨节点拖选仅擦到标签前缘图标/边界产生 0 字符空壳时，序列化器与 HTML 粘贴解析器均必须跳过空壳，绝不凭空伪造整枚 Skill
  const grazedEmptyShell = mkEl(
    "SPAN",
    {
      class: "inline-skill message-skill",
      "data-skill-name": "open-item",
      "data-skill-path": "/workspace/skills/open-item/SKILL.md",
      "data-skill-display-name": "Open Item",
    },
    [mkEl("SPAN", { class: "inline-skill-icon" }, [])],
  );
  const grazedRange = {
    collapsed: false,
    commonAncestorContainer: mkEl("P", {}, []),
    cloneContents: () => mkEl("DIV", {}, [mkText("hello "), grazedEmptyShell]),
    toString: () => "hello ",
  };
  assert.equal(serializeRichSkillSelection(grazedRange), null, "跨节点拖选仅擦到 .message-skill 图标 0 字符空壳时必须返回 null，不得伪造整枚 Skill");

  const prevDOMParser = globalThis.DOMParser;
  try {
    globalThis.DOMParser = class {
      parseFromString() {
        return { body: mkEl("BODY", {}, [mkText("hello "), grazedEmptyShell]) };
      }
    };
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--grazed-->data-skill-path" }),
      null,
      "HTML 粘贴遇到 0 字符 .message-skill 图标空壳时必须跳过，不得伪造 Skill 标签",
    );
  } finally {
    if (prevDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDOMParser;
  }

  // 3) R3 P1-3：markdown-renderer.js 的 isLocalReference 与 userMessage 渲染必须放行 4 种正斜杠 WSL UNC / Windows 扩展路径，并继续拒绝任意 //evil.host
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = { addEventListener() {}, querySelectorAll: () => [] };
  globalThis.window = { dispatchEvent() {}, addEventListener() {} };
  try {
    const { marked, Marked, Renderer } = await import("../../assets/harness/vendor/marked.esm.js");
    const { createMarkdownRenderer } = await import("../../assets/harness/markdown-renderer.js");
    const mockPurify = () => ({ addHook() {}, sanitize: s => s });
    const { markdown } = createMarkdownRenderer({ marked, Marked, Renderer, createDOMPurify: mockPurify });
    const matchedHrefs = [];
    const skillLink = (href, text) => {
      matchedHrefs.push(href);
      return { name: "review", path: href, displayName: text.replace(/^\$/, "") };
    };
    const validPaths = [
      "//wsl.localhost/Ubuntu/home/u/.codex/skills/review/SKILL.md",
      "//wsl$/Ubuntu/home/u/.codex/skills/review/SKILL.md",
      "//?/C:/Users/demo/.codex/skills/review/SKILL.md",
      "//?/UNC/wsl.localhost/Ubuntu/home/u/.codex/skills/review/SKILL.md",
    ];
    for (const p of validPaths) {
      const rendered = markdown(`[$review](${p})`, [], { userMessage: true, skillLink });
      assert.match(rendered, /class="message-skill-reference"/, `用户消息中合法 Skill 路径 ${p} 应进入 skillLink 并渲染为气泡标签`);
    }
    assert.deepEqual(matchedHrefs, validPaths);
    for (const bad of ["//evil.host/share/SKILL.md", "//?/UNC/evil.host/share/SKILL.md"]) {
      matchedHrefs.length = 0;
      const rendered = markdown(`[$review](${bad})`, [], { userMessage: true, skillLink });
      assert.equal(matchedHrefs.length, 0, `恶意共享路径 ${bad} 绝不得通过 isLocalReference 命中 skillLink`);
      assert.doesNotMatch(rendered, /message-skill-reference/);
    }
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }

  // 4) R3 P2-4：POSIX_ABS_PATH_RE 必须拒绝 `/\evil.host/...` 混用反斜杠路径
  assert.equal(rules.isOpenableSkillPath("/\\evil.host/share/SKILL.md"), false, "混用分隔符 `/\\evil.host/...` 不得借 POSIX 规则绕过 UNC 白名单");
  assert.equal(rules.isOpenableSkillPath("/home/u/.codex/skills/review/SKILL.md"), true);

  // 5) R3 P2-5：matchCaseInsensitivePrefixLength 按 Unicode 完整码点步进，非 BMP 大小写字母（如 Deseret `/𐐀open`）按 Esc 不得立即失效复弹
  const deseretPrompt = "/𐐀open";
  const deseretQuery = rules.readSlashQuery({
    value: deseretPrompt,
    selectionStart: deseretPrompt.length,
    selectionEnd: deseretPrompt.length,
  });
  const deseretEsc1 = rules.evaluateSlashSuppression(
    { reason: "escaped", start: 0, queryRaw: "𐐀open", rawLen: deseretPrompt.length, tailLen: 0, scope: "s1" },
    deseretQuery,
    { promptText: deseretPrompt, scope: "s1" },
  );
  assert.equal(deseretEsc1.blocked, true, "非 BMP 大小写字母查询 /𐐀open 按 Esc 后必须保持抑制");
  const deseretExtended = "/𐐀open extra";
  const deseretEsc2 = rules.evaluateSlashSuppression(
    deseretEsc1.nextSuppressed,
    rules.readSlashQuery({
      value: deseretExtended,
      selectionStart: deseretExtended.length,
      selectionEnd: deseretExtended.length,
    }),
    { promptText: deseretExtended, scope: "s1" },
  );
  assert.equal(deseretEsc2.blocked, true, "非 BMP 查询 /𐐀open 继续追加字符后仍须保持 Esc 抑制");
  const deseretShort = "/𐐀ope";
  const deseretEsc3 = rules.evaluateSlashSuppression(
    deseretEsc2.nextSuppressed,
    rules.readSlashQuery({
      value: deseretShort,
      selectionStart: deseretShort.length,
      selectionEnd: deseretShort.length,
    }),
    { promptText: deseretShort, scope: "s1" },
  );
  assert.equal(deseretEsc3.blocked, false, "非 BMP 查询退格删短后应正常恢复弹出");
}

async function verifyR3ProseMirrorPromptInvariants(serializeRichSkillSelection) {
  // 6 & 7) ProseMirror 内核运行时单测：Schema 原子尺寸与不可选/不可拖规格、resolvePromptSelectionRange 导出、
  // invariantsPlugin（Goal/Scheduled 置顶唯一 + 16 项 Skill 去重截断）、AST 纯文本序列化与坐标往返
  const pmVendor = await import("../../assets/harness/vendor/prosemirror.esm.js");
  const skillPathMod = await import("../../assets/harness/skill-path.js");
  class MockEditorView {
    constructor(_place, props) {
      this.props = props;
      this.state = props.state;
      this.isDestroyed = false;
      this.composing = false;
      this.dom = makeMiniEl("div");
    }
    updateState(nextState) {
      this.state = nextState;
    }
    setProps(p) {
      Object.assign(this.props, p);
    }
    dispatch(tr) {
      this.state = this.state.apply(tr);
    }
    destroy() {
      this.isDestroyed = true;
    }
    hasFocus() {
      return false;
    }
    focus() {}
  }
  await withHarnessMocks(
    mockModules(["notice", "platform", "coreState", "optionsState", "queueState", "deletionState"], {
      prosemirrorEsm: { ...pmVendor, EditorView: MockEditorView },
      dom: { element: makeMiniEl, button: makeMiniBtn },
      icons: { icon: makeMiniIcon },
      clipboard: { serializeRichSkillSelection },
      paneRegistry: {
        canMainPaneTakeFocus: () => true,
        readMainComposerState: () => ({ selectedSkills: [] }),
        readMainSessionState: () => ({ selectedId: null, thread: null, creating: false }),
      },
      stores: { recoveryStore: { get: () => null, set: noop, delete: noop } },
      mainNavigation: { isElvesClient: () => true },
      approvalDeck: { expandComposerForApprovalEditing: () => false },
      skillCatalog: { goalComposerIcon: () => makeMiniEl("span") },
      goalState: { goalComposerAction: noop },
      scheduledState: { scheduledTimeLabel: () => "10:00" },
      creationState: { creationBackend: () => "codex", creationInstanceId: () => "", creationProject: () => "" },
      pendingState: { validSkillSelection: s => s },
      capabilities: { privateInputScope: () => "d1" },
      threadCache: { threadEphemeralState: () => ({}) },
    }),
    async loader => {
      const pmApi = await loader.importModule("features/composer/prosemirror-prompt.js");
      const promptEditorMod = await loader.importModule("features/composer/prompt-editor.js");
      const draftsMod = await loader.importModule("features/composer/drafts.js");

      const schema = pmApi.promptSchema;
      const skillNode = schema.nodes.skillMention.create({
        name: "open-item",
        path: "/skills/open-item/SKILL.md",
        displayName: "Open Item",
      });
      const goalNode = schema.nodes.goalBadge.create();
      const schedNode = schema.nodes.scheduledBadge.create({ sendAtMs: Date.now() + 60_000 });
      assert.equal(skillNode.nodeSize, 1, "skillMention 必须是 nodeSize===1 的原子叶节点");
      assert.equal(goalNode.nodeSize, 1, "goalBadge 必须是 nodeSize===1 的原子叶节点");
      assert.equal(schedNode.nodeSize, 1, "scheduledBadge 必须是 nodeSize===1 的原子叶节点");
      assert.equal(schema.nodes.skillMention.spec.atom, true, "内联原子节点必须配置 atom:true");
      assert.equal(schema.nodes.skillMention.spec.selectable, false, "内联原子节点必须配置 selectable:false");
      assert.equal(schema.nodes.skillMention.spec.draggable, false, "内联原子节点必须配置 draggable:false");
      assert.equal(typeof promptEditorMod.resolvePromptSelectionRange, "function", "prompt-editor.js 必须导出统一的 resolvePromptSelectionRange");
      assert.equal(typeof pmApi.serializePmRangeForClipboard, "function", "prosemirror-prompt.js 必须导出 AST Slice 剪贴板序列化");

      // invariantsPlugin：通过真实 mountProseMirrorPrompt 挂载插件栈；强行插入第 2 枚目标标签、重复 Skill 及第 17 枚 Skill，应被单次 appendTransaction 自动约束合法
      const codexPromptHost = makeMiniEl("div");
      const codexMounted = pmApi.mountProseMirrorPrompt(codexPromptHost, { allowSkills: () => true });
      let invState = pmVendor.EditorState.create({
        doc: pmApi.buildDocFromParts("前文", [], true, null),
        plugins: codexMounted.view.state.plugins,
      });
      // 在末尾强插第二枚 goalBadge（pos > 1）
      invState = invState.apply(invState.tr.insert(invState.doc.content.size - 1, schema.nodes.goalBadge.create()));
      let goalCount = 0;
      invState.doc.descendants((node, pos) => {
        if (node.type.name === "goalBadge") {
          goalCount++;
          assert.equal(pos, 1, "goalBadge 必须固定在首段起点 pos=1");
        }
      });
      assert.equal(goalCount, 1, "invariantsPlugin 必须剔除重复/错位的 goalBadge");

      // P0-1 回归：非 Codex 后端（allowSkills: () => false）的 invariantsPlugin 与 transformPasted(sanitizePastedSlice) 必须强制剥离/降级 skillMention 为纯文本显示名
      const nonCodexHost = makeMiniEl("div");
      const nonCodexMounted = pmApi.mountProseMirrorPrompt(nonCodexHost, { allowSkills: () => false });
      let nonCodexState = pmVendor.EditorState.create({
        doc: pmApi.buildDocFromParts("前文 ", [], false, null),
        plugins: nonCodexMounted.view.state.plugins,
      });
      nonCodexState = nonCodexState.apply(nonCodexState.tr.insert(nonCodexState.doc.content.size - 1, skillNode));
      const nonCodexExtracted = pmApi.extractStateFromDoc(nonCodexState.doc);
      assert.equal(nonCodexExtracted.skills.length, 0, "非 Codex 后端文档绝不得保留任何 skillMention 节点");
      assert.equal(nonCodexExtracted.text, "前文 Open Item", "非 Codex 后端降级 skillMention 须保留可读显示名不吞字");
      const dirtyDoc = pmApi.buildDocFromParts(
        "测试",
        [{ name: "open-item", path: "/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 2 }],
        true,
        null,
      );
      const sanitizedSlice = nonCodexMounted.view.props.transformPasted(dirtyDoc.slice(1, dirtyDoc.content.size - 1));
      assert.equal(pmApi.serializePmSliceText(sanitizedSlice), "测试Open Item", "sanitizePastedSlice 必须剥离 goalBadge 并将非 Codex skillMention 转为纯文本");
      pmApi.destroyProseMirrorPrompt(codexPromptHost);
      pmApi.destroyProseMirrorPrompt(nonCodexHost);

      // 批量插入 18 枚 Skill（含 1 枚路径大小写重复），应去重并截断到 16 枚上限
      const batchSkills = [];
      for (let i = 0; i < 17; i++) {
        batchSkills.push(schema.nodes.skillMention.create({ name: `s-${i}`, path: `C:\\skills\\s-${i}\\SKILL.md` }));
      }
      batchSkills.push(schema.nodes.skillMention.create({ name: "s-0-dup", path: "c:/skills/s-0/SKILL.md" }));
      invState = invState.apply(invState.tr.insert(invState.doc.content.size - 1, batchSkills));
      const invExtracted = pmApi.extractStateFromDoc(invState.doc);
      assert.equal(invExtracted.skills.length, 16, "invariantsPlugin 必须强制 16 项 Skill 上限与规范路径去重");

      // AST 剪贴板纯文本序列化：返回无 $ 前缀的展示名（对齐 Codex App leafText）；P2-1 多行纯文本切片输出单换行
      const clipDoc = pmApi.buildDocFromParts("请用  检查", [{ name: "open-item", path: "/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 3 }]);
      const clipText = pmApi.serializePmSliceText(clipDoc.slice(1, clipDoc.content.size - 1));
      assert.equal(clipText, "请用 Open Item 检查", "clipboardTextSerializer 应以 leafText 输出人类可读显示名且无 $ 前缀");
      assert.equal(pmApi.docToPlainText(clipDoc), "请用  检查", "docToPlainText 应剥离原子节点仅保留正文");
      const multiPlainDoc = pmApi.buildDocFromParts("line1\nline2", [], false, null);
      const plainClip = pmApi.serializePmRangeForClipboard(multiPlainDoc, 1, multiPlainDoc.content.size - 1, {
        includePlainOnly: true,
      });
      assert.equal(plainClip?.plainOnly, true);
      assert.equal(plainClip?.plain, "line1\nline2", "多行纯文本右键复制须输出单换行而非双换行");

      // P1-6 & 新 P1-1 回归：发送序列化自动剥离 path === "" 的失效 Skill 节点，且 matchingDraft 同步过滤失效 Skill 保证发送后正常清框并保护发后修改
      assert.equal(
        promptEditorMod.composerPrompt(
          "请检查",
          [
            { name: "broken-skill", path: "", _offset: 0 },
            { name: "good-skill", path: "/skills/good/SKILL.md", _offset: 3 },
          ],
          false,
        ),
        "请检查 $good-skill",
        "发送时必须剥离 path 为空的失效 Skill，避免 Rust 后端 400",
      );
      const sentPayload = {
        prompt: "hello",
        skills: undefined,
        goalMode: false,
        scheduledAtMs: null,
        permissionMode: "configured",
        images: [],
        files: [],
      };
      const unresolvedDraft = {
        text: "hello",
        skills: [{ name: "gone", path: "", _offset: 0 }],
        goalMode: null,
        scheduledAtMs: null,
        permissionMode: "configured",
        attachments: [],
      };
      draftsMod.submittedDrafts.set(sentPayload, {
        ...unresolvedDraft,
        skills: unresolvedDraft.skills.map(s => ({ ...s })),
      });
      assert.equal(draftsMod.matchingDraft(unresolvedDraft, sentPayload), true, "含失效 Skill 的草稿发送成功后 matchingDraft 必须返回 true 以清空输入框与草稿");
      const editedAfterSend = {
        ...unresolvedDraft,
        skills: [
          { name: "gone", path: "", _offset: 0 },
          { name: "gone2", path: "", _offset: 5 },
        ],
      };
      assert.equal(draftsMod.matchingDraft(editedAfterSend, sentPayload), false, "发送后若用户新增/改动失效 Skill 不得误清草稿");

      // P2-2 回归：skill-path.js 对 file: URI %2e%2e 穿越、%00 NUL 字节、POSIX 路径中混入反斜杠及根路径 /SKILL.md 均严格拦截
      assert.equal(skillPathMod.decodeLocalSkillUri("file:///home/user/%2e%2e/etc/SKILL.md"), "", "file: URI 中的 %2e%2e 不得被 new URL 静默折叠绕过");
      assert.equal(skillPathMod.resolveMessageSkillPath("file:///home/user/%00/SKILL.md", { decodeUri: true }), null, "解码后含 NUL 控制字节必须拒绝");
      assert.equal(skillPathMod.isOpenableSkillPath("/home/user\\foo/SKILL.md"), false, "POSIX 绝对路径中间混入反斜杠必须拒绝");
      assert.equal(skillPathMod.isOpenableSkillPath("/SKILL.md"), false, "无技能目录名的根路径 /SKILL.md 必须拒绝，与 resolveMessageSkillPath 保持一致");
      // 行为验证：Windows 不同大小写与斜杠风格在单源 canonicalSkillPathKey 下归一化为同一键，供 user-content.js 去重复用
      assert.equal(
        skillPathMod.canonicalSkillPathKey("\\\\?\\C:\\Skills\\Demo\\SKILL.md"),
        skillPathMod.canonicalSkillPathKey("c:/skills/demo/skill.md"),
        "canonicalSkillPathKey 须对 Windows 扩展路径与大小写差异归一为同一去重键",
      );

      // 坐标往返：pmPosToPlainOffset <-> plainOffsetToPmPos 在芯片前后区分清晰
      const beforeChipPos = pmApi.plainOffsetToPmPos(clipDoc, 3, false);
      const afterChipPos = pmApi.plainOffsetToPmPos(clipDoc, 3, true);
      assert.equal(afterChipPos - beforeChipPos, 1, "单个 Skill 原子节点在 ProseMirror 文档坐标中精确占 1 格");
      assert.equal(pmApi.pmPosToPlainOffset(clipDoc, beforeChipPos), 3);
      assert.equal(pmApi.pmPosToPlainOffset(clipDoc, afterChipPos), 3);
    },
  );
}

test("Skill 标签：纯文字选区、空壳和 UNC 路径", async () => {
  const rules = await import("../../assets/harness/features/composer/composer-rules.js");
  const { serializeRichSkillSelection } = await import("../../assets/harness/ui/clipboard.js");
  await verifyR3SkillSelectionAndUncMarkdown(rules, serializeRichSkillSelection);
});

test("Skill 标签：富文本编辑器路径与非 BMP 字符下的 Esc 抑制", async () => {
  const { serializeRichSkillSelection } = await import("../../assets/harness/ui/clipboard.js");
  await verifyR3ProseMirrorPromptInvariants(serializeRichSkillSelection);
});

test("UI-005: 文件右键菜单按文件格式、入口与平台动态隐藏不适用项，且无悬空分隔线", async () => {
  const revealed = [];
  await withHarnessMocks(
    localFilesBaseMocks([], {
      platform: { desktopWindowBridge: () => ({ openPreview: noop }) },
      paneRegistry: {
        readMainSessionState: () => ({
          creating: false,
          selectedId: "main",
          thread: { id: "main", cwd: "E:\\repo", instanceId: "codex:local" },
        }),
      },
      openIn: {
        fileOpenInMenu: path => ({
          disabled: false,
          submenu: [],
          revealFile: () => revealed.push(path),
          openTarget: noop,
        }),
      },
    }),
    async loader => {
      const { buildFileContextMenuOptions } = await loader.importModule("features/local-files.js");
      const build = (overrides = {}) =>
        buildFileContextMenuOptions({
          valid: true,
          path: "src/app.ts",
          kind: "file",
          android: false,
          readOnly: false,
          canOpenFile: true,
          onOpenFile: () => {},
          showIndependentWindow: true,
          canOpenIndependentWindow: true,
          onOpenIndependentWindow: () => {},
          canOpenBrowser: true,
          onOpenBrowser: () => {},
          opening: { disabled: false, submenu: [], revealFile: () => revealed.push(overrides.path || "src/app.ts") },
          fullPath: "E:\\repo\\file",
          relativePath: "file",
          ...overrides,
        });
      const values = items => Array.from(items, item => item.value);

      // 1. 代码文件（.ts/.md）隐藏浏览器打开，保留 6 项，分隔线在 copyPath 上
      const code = build({ path: "src/app.ts" });
      assert.deepEqual(values(code), ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath", "copyRelativePath"]);
      assert.equal(code.find(i => i.value === "copyPath").separatorBefore, true);

      // 2. HTML、有效位图、安全 SVG 全端展示浏览器打开；PDF 仅非 Android 展示
      for (const path of ["docs/index.html", "assets/logo.png", "assets/icon.svg"]) {
        assert.ok(values(build({ path, android: false })).includes("openBrowser"), `${path} desktop`);
        assert.ok(values(build({ path, android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"), `${path} android`);
      }
      assert.ok(values(build({ path: "docs/spec.pdf", android: false })).includes("openBrowser"), "PDF 桌面端显示浏览器打开");
      assert.ok(
        !values(build({ path: "docs/spec.pdf", android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        "PDF Android 隐藏浏览器打开",
      );

      // 3. 非 Android 只读远程隐藏浏览器打开；Android >4 MiB 或新建页无 threadId 隐藏浏览器打开
      assert.ok(
        !values(
          build({
            path: "docs/index.html",
            android: false,
            readOnly: true,
            showIndependentWindow: false,
            opening: null,
          }),
        ).includes("openBrowser"),
        "非 Android 只读远程隐藏浏览器打开",
      );
      assert.ok(
        !values(
          build({
            path: "assets/large.png",
            size: 5 * 1024 * 1024,
            android: true,
            showIndependentWindow: false,
            opening: null,
          }),
        ).includes("openBrowser"),
        "Android 超 4 MiB 图片隐藏浏览器打开",
      );
      assert.ok(
        !values(
          build({
            path: "docs/index.html",
            android: true,
            canOpenBrowser: false,
            showIndependentWindow: false,
            opening: null,
          }),
        ).includes("openBrowser"),
        "Android 新建页无 threadId 隐藏浏览器打开",
      );

      // 4. Office/ZIP/音视频：文件页可预览、隐藏浏览器打开；变更页隐藏打开文件与独立窗口（Git diff 仅返回 binary）
      for (const path of ["report.xlsx", "spec.docx", "deck.pptx", "bundle.zip", "demo.mp4", "voice.mp3"]) {
        const fileItems = build({ path, kind: "file" });
        assert.deepEqual(values(fileItems), ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath", "copyRelativePath"], `${path} 文件页`);
        const changeItems = build({ path, kind: "change" });
        assert.deepEqual(values(changeItems), ["revealFile", "openIn", "copyPath", "copyRelativePath"], `${path} 变更页桌面端`);
        const remoteChange = build({ path, kind: "change", showIndependentWindow: false, opening: null });
        assert.deepEqual(values(remoteChange), ["copyPath", "copyRelativePath"], `${path} 变更页远程端`);
        assert.equal(remoteChange[0].separatorBefore, undefined, `${path} 复制区上方无打开项时不留悬空分隔线`);
      }

      // 5. 旧版 Office 与不支持二进制：隐藏打开文件、独立窗口与浏览器打开；远程端仅剩复制项且无悬空分隔线
      for (const path of ["legacy.doc", "old.xls", "archive.7z", "setup.exe", "design.psd", "movie.mkv"]) {
        const desktopBin = build({ path, kind: "file" });
        assert.deepEqual(values(desktopBin), ["revealFile", "openIn", "copyPath", "copyRelativePath"], `${path} 桌面端`);
        const remoteBin = build({ path, kind: "file", showIndependentWindow: false, opening: null });
        assert.deepEqual(values(remoteBin), ["copyPath", "copyRelativePath"], `${path} 远程端`);
        assert.equal(remoteBin[0].separatorBefore, undefined, `${path} 无悬空分隔线`);
      }

      // 6. 变更已删除（status="D"）：文本/图片保留打开文件与独立窗口，隐藏浏览器/Explorer/打开方式；二进制 D 仅剩复制且无悬空分隔线
      const deletedText = build({ path: "src/removed.ts", kind: "change", status: "D" });
      assert.deepEqual(values(deletedText), ["openFile", "openPreviewWindow", "copyPath", "copyRelativePath"]);
      assert.equal(deletedText.find(i => i.value === "copyPath").separatorBefore, true);
      const deletedImg = build({ path: "assets/removed.png", kind: "change", status: "D" });
      assert.deepEqual(values(deletedImg), ["openFile", "openPreviewWindow", "copyPath", "copyRelativePath"]);
      const deletedBin = build({ path: "dist/removed.7z", kind: "change", status: "D" });
      assert.deepEqual(values(deletedBin), ["copyPath", "copyRelativePath"]);
      assert.equal(deletedBin[0].separatorBefore, undefined, "已删除二进制变更无悬空分隔线");

      // 7. 工作区外绝对路径（relativePath=""）直接隐藏复制相对路径；服务端探测文件不存在时隐藏所有打开项
      const outside = build({
        path: "C:/Users/u/.codex/config.toml",
        fullPath: "C:/Users/u/.codex/config.toml",
        relativePath: "",
      });
      assert.deepEqual(values(outside), ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath"]);
      const missingProbed = build({
        path: "docs/missing.html",
        capabilities: {
          exists: false,
          canPreview: false,
          canOpenBrowserDesktop: false,
          canOpenBrowserAndroid: false,
          canReveal: false,
          canOpenIn: false,
          openInCategory: "none",
        },
      });
      assert.deepEqual(values(missingProbed), ["copyPath", "copyRelativePath"]);
      assert.equal(missingProbed[0].separatorBefore, undefined, "磁盘已删正文引用无悬空分隔线");
      // revealFile 优先走 opening.revealFile 直发 fileManager，不依赖 open-in-targets 包含 fileManager
      code.find(i => i.value === "revealFile").action();
      assert.deepEqual(revealed, ["src/app.ts"]);
    },
    { globals: { matchMedia: () => ({ matches: true }) } },
  );
});

const popupListener = map => (name, fn, opts) => {
  const entry = { fn, opts };
  map.set(name, [...(map.get(name) || []), entry]);
  opts?.signal?.addEventListener?.("abort", () => {
    map.set(
      name,
      (map.get(name) || []).filter(item => item !== entry),
    );
  });
};

function popupDocument({ listeners, getPopup, onOpen, rendered, querySelector = () => null }) {
  const body = makeMiniEl("body");
  body.setConnected(true);
  const append = body.append.bind(body);
  body.append = (...items) => {
    append(...items);
    for (const item of items) {
      if (item?.id !== "active-popup") continue;
      const popup = getPopup();
      if (!popup) continue;
      const { list, trigger, position } = popup;
      const replace = list.replaceChildren.bind(list);
      let firstRender = true;
      list.replaceChildren = (...children) => {
        replace(...children);
        if (firstRender) firstRender = false;
        else rendered.push({ values: Array.from(getPopup()?.trigger?.menuOptions || [], o => o.value) });
      };
      onOpen({ trigger, position, values: Array.from(trigger.menuOptions || [], o => o.value) });
    }
  };
  return {
    body,
    activeElement: null,
    documentElement: makeMiniEl("html"),
    createElement: tag => makeMiniEl(tag),
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    querySelector,
    querySelectorAll: () => [],
    addEventListener: popupListener(listeners),
    removeEventListener: noop,
  };
}

test("UI-005: 异步能力探测支持 180ms 单帧直出、3s 缓存、慢网兜底原位刷新、子菜单冻结与取消防竞态", async () => {
  const apiCalls = [];
  const opened = [];
  const rendered = [];
  const timers = new Map();
  let nextTimer = 0;
  let popupModRef = null;
  const doc = popupDocument({
    listeners: new Map(),
    getPopup: () => popupModRef?.activePopup,
    onOpen: item => opened.push(item),
    rendered,
  });
  await withHarnessMocks(
    fileCapabilitiesProbeMocks({
      apiHandler: async (path, payload, _opts, signal) => {
        const def = deferred();
        apiCalls.push({ path, payload, signal, def });
        return def.promise;
      },
    }),
    async loader => {
      const [popupMod, localFilesMod] = await loadModules(loader, ["popup", "localFiles"]);
      popupModRef = popupMod;

      const makeTrigger = () => {
        const trigger = makeMiniEl("button");
        doc.body.append(trigger);
        trigger.menuOptions = [];
        return trigger;
      };
      const buildOptions = caps =>
        localFilesMod.buildFileContextMenuOptions({
          path: "assets/fake.svg",
          kind: "file",
          capabilities: caps,
          onOpenFile: () => {},
          onOpenBrowser: () => {},
          opening: { disabled: false, submenu: [], revealFile: () => {} },
          fullPath: "E:\\repo\\assets\\fake.svg",
          relativePath: "assets/fake.svg",
        });

      // 1. 快速返回（<180ms）：单帧弹出服务端实测结果（例如不安全 SVG 隐藏预览与浏览器），不闪现兜底菜单
      const t1 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t1,
        position: { x: 10, y: 20 },
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "k1", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
      });
      assert.equal(opened.length, 0, "等待探测期间先不弹兜底菜单");
      assert.equal(popupMod.hasPendingPopup(), true);
      assert.equal(apiCalls.length, 1);
      assert.equal(apiCalls[0].path, "/api/workspace/file-capabilities");
      apiCalls[0].def.resolve(makeFileCapabilitiesResponse());
      await nextTick();
      assert.equal(opened.length, 1);
      assert.equal(popupMod.hasPendingPopup(), false);
      assert.deepEqual(opened[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 2. 3 秒内缓存命中：同步弹出且不再重复请求后端
      const t2 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t2,
        position: { x: 15, y: 25 },
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "k1", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
      });
      assert.equal(opened.length, 2);
      assert.equal(apiCalls.length, 1, "命中缓存不得重复请求");
      assert.deepEqual(opened[1].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 3. 慢网（超过 180ms）：先按静态兜底展开，后端到达后通过 renderPopup({ skipUnchanged: true }) 原位刷新
      localFilesMod.invalidateFileMenuCapabilities();
      const t3 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t3,
        position: { x: 30, y: 40 },
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "k-slow", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
      });
      assert.equal(apiCalls.length, 2);
      const timerEntry = [...timers.values()].at(-1);
      assert.equal(timerEntry.ms, 180);
      timerEntry.fn();
      assert.equal(opened.length, 3, "超过 180ms 先展开静态兜底菜单");
      assert.ok(opened[2].values.includes("openFile"), "静态兜底先按 .svg 放行");
      apiCalls[1].def.resolve(makeFileCapabilitiesResponse());
      await nextTick();
      assert.equal(rendered.length, 1);
      assert.deepEqual(rendered[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"], "后端实测返回后原位刷新为准确项");
      assert.deepEqual(
        popupMod.activePopup.choices.map(o => o.value),
        ["revealFile", "openIn", "copyPath", "copyRelativePath"],
      );

      // 3b. 慢网兜底后若用户已展开二级子菜单：冻结迟到原位刷新，不打断子菜单导航
      localFilesMod.invalidateFileMenuCapabilities();
      const t3b = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t3b,
        position: { x: 35, y: 45 },
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "k-slow-sub", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
      });
      assert.equal(apiCalls.length, 3);
      [...timers.values()].at(-1).fn();
      assert.equal(opened.length, 4);
      popupMod.activePopup.submenu = { value: "openIn", source: makeMiniEl("button"), node: makeMiniEl("div") };
      apiCalls[2].def.resolve(makeFileCapabilitiesResponse());
      await nextTick();
      assert.equal(rendered.length, 1, "已展开二级子菜单时冻结迟到原位刷新");

      // 4. 等待期间主动取消：中止在途请求且迟到返回绝不弹出幽灵菜单
      localFilesMod.invalidateFileMenuCapabilities();
      const t4 = makeTrigger();
      const cancel = localFilesMod.openPopupWithFileCapabilities({
        trigger: t4,
        position: { x: 50, y: 60 },
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "k-cancel", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } },
      });
      assert.equal(apiCalls.length, 4);
      cancel();
      assert.equal(apiCalls[3].signal.aborted, true, "取消后应立即 abort 探测请求");
      apiCalls[3].def.resolve(
        makeFileCapabilitiesResponse({
          canPreview: true,
          canOpenBrowserDesktop: true,
          canOpenBrowserAndroid: true,
        }),
      );
      await nextTick();
      assert.equal(opened.length, 4, "已取消的迟到响应不得再弹出菜单");
      popupMod.closePopup();
    },
    {
      globals: {
        document: doc,
        window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
        setTimeout: (fn, ms) => {
          const id = ++nextTimer;
          timers.set(id, { fn, ms });
          return id;
        },
        clearTimeout: id => {
          timers.delete(id);
        },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: noop,
      },
    },
  );
});

test("UI-005: 正文引用左键与右键菜单方案 A 解耦，不可预览文件左键仍进文件页展示友好提示，旧菜单/禁用态不绕过校验", async () => {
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
  await withHarnessMocks(
    mockModules(["popup"], { icons: { icon: name => name } }),
    async loader => {
      const { bindLocalFileReferences } = await loader.importModule("markdown.js");
      bindLocalFileReferences(
        { querySelectorAll: () => [link] },
        {
          openFile: (path, line) => opened.push([path, line]),
          getMenuOptions: () => menuItems,
          openContextMenu: (trigger, path, line, pos, onOpen) => {
            contextMenus.push({ trigger, path, line, pos });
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
      // 不可预览文件右键走 openContextMenu，且左键在 openFile 隐藏、菜单仍有效时回调 openFile 展示“暂不支持预览此文件”
      fire("contextmenu");
      assert.equal(contextMenus.length, 1);
      assert.equal(contextMenus[0].path, "dist/setup.exe");
      fire("click");
      assert.equal(cancelCalled, 1, "左键触发 closeLocalFileMenu 时应取消待展开探测");
      assert.deepEqual(opened, [["dist/setup.exe", null]], "不可预览文件左键不能点死");
      // 会话/授权失效时菜单全项 disabled：左键不得绕过归属校验打开文件
      menuItems = [
        { value: "revealFile", disabled: true, action: () => {} },
        { value: "copyPath", disabled: true, action: () => {} },
      ];
      fire("click");
      assert.equal(opened.length, 1, "归属失效全禁用菜单时左键不能绕过校验");
      // 显式禁用 openFile 时同样不得绕过
      menuItems = [
        { value: "openFile", disabled: true, action: () => opened.push(["should-not-run"]) },
        { value: "copyPath", disabled: false, action: () => {} },
      ];
      fire("click");
      assert.equal(opened.length, 1, "显式禁用 openFile 时不能绕过限制");
    },
    {
      globals: {
        document: { addEventListener: noop, removeEventListener: noop, querySelectorAll: () => [] },
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
      },
    },
  );
});

test("UI-005: fileOpenInMenu.revealFile 直接打开 File Explorer，不请求 open-in-targets 也不覆盖首选应用", async () => {
  const requests = [];
  const localDisk = new Map([['elves-open-in-v1:["d1","E:/repo"]', "vscode"]]);
  const sessionDisk = new Map();
  await withHarnessMocks(
    mockModules(["notice", "dialog", "popup", "coreActions", "relatedState", "threadCache"], {
      dom: { element: makeMiniEl, button: makeMiniBtn },
      icons: { icon: makeMiniIcon },
      paneRegistry: { readMainSessionState: () => ({ selectedId: "thread-1", thread: null, creating: false }) },
      coreState: {
        session: {
          transport: "desktop",
          readOnly: false,
          device: { id: "d1" },
          capabilities: { workspaceOpenIn: true },
        },
        getSidebar: () => ({ threads: [], archived: [], projects: [] }),
      },
      util: { randomId: () => "req-reveal-1" },
      channels: {
        validateRemoteReceipt: (response, requestId) => ({ state: "completed", requestId, result: response }),
      },
      api: {
        api: async (path, payload) => {
          requests.push({ path, payload });
          if (path === "/api/workspace/open-in") return { ok: true, target: payload.target, label: "File Explorer", foreground: true };
          throw new Error(`unexpected api: ${path}`);
        },
      },
      capabilities: { privateInputScope: value => value?.device?.id || null },
    }),
    async loader => {
      const { fileOpenInMenu } = await loader.importModule("features/session/open-in.js");
      const item = { id: "thread-1", cwd: "E:/repo" };
      const menu = fileOpenInMenu("src/app.ts", { getItem: () => item });
      assert.equal(typeof menu.revealFile, "function");
      await menu.revealFile();
      assert.equal(requests.length, 1, "revealFile 应直发 open-in，不得先查 open-in-targets");
      assert.equal(requests[0].path, "/api/workspace/open-in");
      assert.equal(requests[0].payload.target, "fileManager");
      assert.equal(requests[0].payload.path, "src/app.ts");
      assert.equal(localDisk.get('elves-open-in-v1:["d1","E:/repo"]'), "vscode", "revealFile 不得覆写工作区首选应用");
    },
    {
      globals: {
        sessionStorage: {
          getItem: k => sessionDisk.get(k) ?? null,
          setItem: (k, v) => sessionDisk.set(k, v),
          removeItem: k => sessionDisk.delete(k),
        },
        localStorage: { getItem: k => localDisk.get(k) ?? null, setItem: (k, v) => localDisk.set(k, v) },
      },
    },
  );
});

const readDevHarnessSource = () => readFile(new URL("../../scripts/dev-harness.mjs", import.meta.url), "utf8");

async function verifyUi005WorkspaceReadEndpointsSync() {
  // 1. 单一工作区只读端点真源表（WORKSPACE_READ_ENDPOINTS）在 JS / Rust / dev-harness.mjs 之间 1:1 同步
  const { WORKSPACE_READ_ENDPOINTS, WORKSPACE_READ_ENDPOINT_BY_PATH } = await import("../../assets/harness/channels.js");
  const rustHttpApiSource = await readFile(new URL("../../crates/elves-harness/src/http_api.rs", import.meta.url), "utf8");
  const rustChannelsSource = await readFile(new URL("../../crates/elves-harness/src/channels.rs", import.meta.url), "utf8");
  const devHarnessSource = await readDevHarnessSource();
  const androidOriginSource = await readFile(
    new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/ServiceOrigin.java", import.meta.url),
    "utf8",
  );
  assert.ok(WORKSPACE_READ_ENDPOINTS.length >= 9);
  const fcEntry = WORKSPACE_READ_ENDPOINT_BY_PATH.get("/api/workspace/file-capabilities");
  assert.deepEqual(fcEntry, {
    path: "/api/workspace/file-capabilities",
    wsAction: "workspace/file-capabilities",
    timeoutMs: 45000,
    secondaryAllowed: true,
  });
  for (const entry of WORKSPACE_READ_ENDPOINTS) {
    assert.ok(rustHttpApiSource.includes(`"${entry.path}"`), `http_api.rs HTTP 路由缺少 ${entry.path}`);
    assert.ok(
      rustHttpApiSource.includes(`"${entry.wsAction}" => Some((Method::POST, "${entry.path}"))`),
      `http_api.rs ws_rpc_http_mapping 缺少 ${entry.wsAction}`,
    );
    assert.ok(rustChannelsSource.includes(`"${entry.path}"`), `channels.rs WORKSPACE_READ_PATHS 缺少 ${entry.path}`);
    assert.ok(devHarnessSource.includes(`"${entry.path}"`), `dev-harness.mjs 缺少 ${entry.path}`);
    assert.ok(androidOriginSource.includes(`"${entry.path}"`), `Android ServiceOrigin.java 缺少 ${entry.path}`);
  }
}

async function withDeferredFileMenu(verify) {
  // 2. ui/popup.js::openDeferredPopup + core/overlay-coordinator.js 统一等待期取消、Esc 仲裁、scroll 取消与兜底点击保活
  const apiCalls = [];
  const opened = [];
  const rendered = [];
  const timers = new Map();
  let nextTimer = 0;
  let openDialogNode = null;
  const docListeners = new Map();
  const winListeners = new Map();
  const fireListeners = (map, name, event = {}) => {
    for (const entry of [...(map.get(name) || [])]) {
      entry.fn(event);
      if (entry.opts?.once)
        map.set(
          name,
          (map.get(name) || []).filter(item => item !== entry),
        );
    }
  };
  let popupModRef = null;
  const doc = popupDocument({
    listeners: docListeners,
    getPopup: () => popupModRef?.activePopup,
    onOpen: ({ values }) => opened.push(values),
    rendered,
    querySelector: sel => (sel === "dialog[open]" ? openDialogNode : null),
  });
  await withHarnessMocks(
    fileCapabilitiesProbeMocks({
      extraPlain: ["datetime"],
      apiHandler: async (_path, _payload, _opts, signal) => {
        const def = deferred();
        apiCalls.push({ signal, def });
        return def.promise;
      },
    }),
    async loader => {
      const [popupMod, overlayMod, localFilesMod] = await loadModules(loader, ["popup", "overlayCoordinator", "localFiles"]);
      popupModRef = popupMod;

      const makeTrigger = () => {
        const trigger = makeMiniEl("button");
        doc.body.append(trigger);
        trigger.menuOptions = [];
        return trigger;
      };
      const buildOptions = caps =>
        localFilesMod.buildFileContextMenuOptions({
          path: "assets/test.svg",
          kind: "file",
          capabilities: caps,
          onOpenFile: () => {},
          onOpenBrowser: () => {},
          opening: { disabled: false, submenu: [], revealFile: () => {} },
          fullPath: "E:\\repo\\assets\\test.svg",
          relativePath: "assets/test.svg",
        });

      await verify({
        popupMod,
        overlayMod,
        localFilesMod,
        makeTrigger,
        buildOptions,
        apiCalls,
        fireListeners,
        docListeners,
        timers,
        opened,
        rendered,
        doc,
        setDialog: node => {
          openDialogNode = node;
        },
      });
    },
    {
      globals: {
        document: doc,
        window: {
          innerWidth: 1280,
          innerHeight: 800,
          addEventListener: popupListener(winListeners),
          removeEventListener: noop,
        },
        setTimeout: (fn, ms) => {
          const id = ++nextTimer;
          timers.set(id, { fn, ms });
          return id;
        },
        clearTimeout: id => timers.delete(id),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: noop,
      },
    },
  );
}

async function verifyUi005TouchLongPressAndWelcomeClose(devHarnessSource) {
  // 4. markdown.js 触屏长按后补发 contextmenu 不重复弹窗
  let openMenuCount = 0;
  const mdTimers = new Map();
  let mdTimerId = 0;
  const mdLink = {
    dataset: { localFilePath: "src/app.ts" },
    textContent: "app.ts",
    isConnected: true,
    classList: { contains: () => false },
    events: new Map(),
    setAttribute() {},
    querySelector: () => null,
    addEventListener(name, cb) {
      this.events.set(name, [...(this.events.get(name) || []), cb]);
    },
  };
  await withHarnessMocks(
    mockModules(["popup"], { icons: { icon: name => name } }),
    async loader => {
      const { bindLocalFileReferences } = await loader.importModule("markdown.js");
      bindLocalFileReferences(
        { querySelectorAll: () => [mdLink] },
        {
          openContextMenu: () => {
            openMenuCount += 1;
          },
        },
      );
      const fireMd = (name, extra = {}) => {
        const ev = {
          button: 0,
          isPrimary: true,
          pointerId: 1,
          clientX: 10,
          clientY: 20,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
          ...extra,
        };
        for (const fn of mdLink.events.get(name) || []) fn(ev);
      };
      fireMd("pointerdown");
      [...mdTimers.values()].at(-1)(); // 长按 500ms 触发
      assert.equal(openMenuCount, 1);
      fireMd("pointerup");
      fireMd("contextmenu"); // 浏览器随后补发的合成 contextmenu
      assert.equal(openMenuCount, 1, "长按后 800ms 内补发的 contextmenu 不得中断重开菜单");
    },
    {
      globals: {
        document: { addEventListener: noop, removeEventListener: noop, querySelectorAll: () => [] },
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
        setTimeout: fn => {
          mdTimers.set(++mdTimerId, fn);
          return mdTimerId;
        },
        clearTimeout: id => mdTimers.delete(id),
      },
    },
  );

  // 5 & 6. 行为验证：dev-harness.mjs 放行预览媒体路由；selection.showWelcome() 无条件关闭旧右键弹层
  assert.match(
    devHarnessSource,
    /\\\/api\\\/workspace\\\/media\\\/\[a-fA-F0-9\]\{64\}\(\?:\\\/poster\)\?/,
    "dev-harness.mjs 须放行预览产生的媒体与封面资源路由",
  );
  await withHarnessMocks(
    mockModules([], { dom: miniDomOverrides() }),
    async loader => {
      const popupModWelcome = await loader.importModule("ui/popup.js");
      const selMod = await loader.importModule("features/conversation/selection.js");
      popupModWelcome.setActivePopup({
        trigger: makeMiniEl("button"),
        submenuPreloads: new Map(),
        node: makeMiniEl("div"),
      });
      assert.ok(popupModWelcome.activePopup, "前置应存在打开的右键弹层");
      try {
        selMod.showWelcome();
      } catch {}
      assert.equal(popupModWelcome.activePopup, null, "进入欢迎页必须无条件关闭旧右键弹层");
    },
    { globals: localPage() },
  );
}

test("UI-005：各端工作区只读端点与统一清单同步", verifyUi005WorkspaceReadEndpointsSync);

test("UI-005：等待文件菜单时 Esc、滚动与外部弹窗仲裁，慢网回包原位更新", async () => {
  await withDeferredFileMenu(
    async ({
      popupMod,
      overlayMod,
      localFilesMod,
      makeTrigger,
      buildOptions,
      apiCalls,
      fireListeners,
      docListeners,
      timers,
      opened,
      rendered,
      doc,
      setDialog,
    }) => {
      // 2a. 等待窗内通过 overlay-coordinator 单一 Esc 仲裁取消并消费事件；外部 dialog[open] 遮挡时取消但不吞掉 dialog Esc
      const t1 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t1,
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "r1-esc", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      assert.equal(popupMod.hasPendingPopup(), true);
      const escEvent = createEscapeEvent();
      assert.equal(overlayMod.handleOverlayEscape(escEvent, { kinds: ["popup"], capture: true }), true);
      assert.equal(apiCalls[0].signal.aborted, true, "overlay-coordinator Esc 仲裁须立即取消待展开探测");
      assert.equal(escEvent.prevented, true, "等待窗内 Esc 须 preventDefault 避免穿透收起右侧面板");
      assert.equal(escEvent.stoppedImmediate, true, "等待窗内 Esc 须 stopImmediatePropagation");

      // 外部模态框遮挡时取消探测但不吞掉 Esc
      const t1b = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t1b,
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "r1-esc-dlg", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      setDialog({ id: "external-modal" });
      const dlgEsc = createEscapeEvent();
      assert.equal(overlayMod.handleOverlayEscape(dlgEsc, { kinds: ["popup"], capture: true }), false);
      assert.equal(apiCalls[1].signal.aborted, true, "被模态框遮挡时仍须取消待展开探测");
      assert.equal(dlgEsc.prevented, false, "不得吞掉外部模态框自身的 Esc");
      setDialog(null);

      // 2b. 等待期仅在包含触发器的滚动容器或文档根滚动时取消，流式输出自动滚屏（无关容器）不得误吞右键菜单；
      // 且 focusin 落回 pendingPopup.trigger 自身时，overlay-coordinator.dismissOverlaysOutside 不得误取消。
      const t2 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t2,
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "r1-scroll", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      fireListeners(docListeners, "scroll", { target: { contains: () => false } });
      assert.equal(apiCalls[2].signal.aborted, false, "无关容器（如流式聊天滚屏）不得误吞文件面板右键菜单");
      overlayMod.dismissOverlaysOutside({ target: t2, composedPath: () => [t2] }, { kinds: ["popup"] });
      assert.equal(apiCalls[2].signal.aborted, false, "焦点落回 pendingPopup.trigger 自身时不得误取消等待窗");
      fireListeners(docListeners, "scroll", { target: { contains: node => node === t2 } });
      assert.equal(apiCalls[2].signal.aborted, true, "包含触发器的列表滚动须立即取消探测");

      // 2b-chat. 正文文件引用（cancelOnScroll: false）：所在 .messages 滚动不得吞掉等待窗，且启动前关闭旧 activePopup 消除双态共存
      popupMod.setActivePopup({ trigger: makeTrigger(), submenuPreloads: new Map(), node: makeMiniEl("div") });
      const t2Chat = makeTrigger();
      let onOpenCalls = 0;
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t2Chat,
        cancelOnScroll: false,
        owns: () => true,
        buildOptions,
        onOpen: () => {
          onOpenCalls += 1;
        },
        probe: { cacheKey: "r2-chat-scroll", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      assert.equal(popupMod.activePopup, null, "启动异步弹层等待窗前必须关闭旧 activePopup，避免双态共存");
      fireListeners(docListeners, "scroll", { target: { contains: node => node === t2Chat } });
      assert.equal(apiCalls[3].signal.aborted, false, "正文引用 cancelOnScroll=false 时流式滚屏不得误杀右键菜单");
      // 若等待期间触发器变为 disabled，180ms 兜底必须中止探测且不得误触 onOpen
      t2Chat.disabled = true;
      [...timers.values()].at(-1).fn();
      assert.equal(apiCalls[3].signal.aborted, true, "触发器变为 disabled 后兜底须立即取消探测");
      assert.equal(onOpenCalls, 0, "未实际打开弹层时不得提前调用 onOpen");

      // 2c. 慢网兜底弹出后点击菜单内部（pointerdown）：不得中断在途探测，探测到达后仍能原位刷新
      const t3 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t3,
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "r1-fallback", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      [...timers.values()].at(-1).fn(); // 触发 180ms 兜底弹出
      assert.equal(opened.length, 1);
      fireListeners(docListeners, "pointerdown", {}); // 模拟点击已展开菜单内部
      assert.equal(apiCalls[4].signal.aborted, false, "兜底弹出后点击菜单内部不得误杀在途探测");
      apiCalls[4].def.resolve(makeFileCapabilitiesResponse({ size: 64 }));
      await nextTick();
      assert.equal(rendered.length, 1);
      assert.deepEqual(rendered[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 2d. 外部 closePopup 触发 cancelPendingPopup(null)：取消在途探测
      const t4 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t4,
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "r1-close", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      popupMod.closePopup();
      assert.equal(apiCalls[5].signal.aborted, true, "closePopup 应取消待展开探测");

      // cancelPendingFileContextMenu 仅在确实处于等待窗时返回 true，不误吞无关 Esc
      assert.equal(localFilesMod.cancelPendingFileContextMenu(), false, "无待展开探测时返回 false");
      const t5 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t5,
        owns: () => true,
        buildOptions,
        probe: { cacheKey: "r2-esc-ret", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } },
      });
      assert.equal(localFilesMod.cancelPendingFileContextMenu(), true, "等待窗内取消应返回 true 供 Esc 消费");
      assert.equal(localFilesMod.cancelPendingFileContextMenu(), false, "重复取消返回 false");
      popupMod.closePopup();
    },
  );
});

test("UI-005：文件菜单离线能力遵守尺寸阈值与删除状态", async () => {
  await withDeferredFileMenu(({ localFilesMod }) => {
    // 3. inferFallbackFileMenuCapabilities 尺寸阈值与 status="deleted" 对齐后端
    const emptySvg = localFilesMod.inferFallbackFileMenuCapabilities({ path: "a.svg", kind: "file", size: 0 });
    assert.equal(emptySvg.canPreview, false);
    assert.equal(emptySvg.canOpenBrowserDesktop, false);
    const bigSvg = localFilesMod.inferFallbackFileMenuCapabilities({
      path: "a.svg",
      kind: "file",
      size: 5 * 1024 * 1024,
    });
    assert.equal(bigSvg.canPreview, false);
    assert.equal(bigSvg.canOpenBrowserDesktop, false);
    const hugePdf = localFilesMod.inferFallbackFileMenuCapabilities({
      path: "a.pdf",
      kind: "file",
      size: 40 * 1024 * 1024,
    });
    assert.equal(hugePdf.canPreview, false);
    assert.equal(hugePdf.canOpenBrowserDesktop, true);
    const hugeImg = localFilesMod.inferFallbackFileMenuCapabilities({
      path: "photo.jpg",
      kind: "file",
      size: 70 * 1024 * 1024,
    });
    assert.equal(hugeImg.canPreview, false);
    assert.equal(hugeImg.canOpenBrowserDesktop, true);
    assert.equal(hugeImg.canOpenBrowserAndroid, false);
    const deletedWord = localFilesMod.inferFallbackFileMenuCapabilities({
      path: "a.ts",
      kind: "change",
      status: "deleted",
    });
    assert.equal(deletedWord.exists, false);
    assert.equal(deletedWord.canPreview, true);
    assert.equal(deletedWord.canReveal, false);
  });
});

test("UI-005：触屏长按去重与子菜单保护", async () => {
  await verifyUi005TouchLongPressAndWelcomeClose(await readDevHarnessSource());
});

function approvalNode(tag, className, text, listeners, behavior) {
  const attrs = new Map();
  return testNode(tag, className, text, {
    hidden: false,
    disabled: false,
    type: "",
    style: {},
    get childElementCount() {
      return this.children.length;
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => attrs.get(k) ?? null,
    addEventListener(type, fn, capture = false) {
      const list = listeners.get(type) || [];
      list.push({ fn, capture: Boolean(capture) });
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter(item => item.fn !== fn),
      );
    },
    ...behavior,
  });
}

function makeBubbleApprovalNode(tag, className = "", text = "", extra = {}) {
  const listeners = new Map();
  return approvalNode(tag, className, text, listeners, {
    value: "",
    _listeners: listeners,
    dispatchEvent(ev) {
      const event = {
        target: this,
        bubbles: true,
        _stopped: false,
        _stoppedImmediate: false,
        preventDefault() {},
        stopPropagation() {
          this._stopped = true;
        },
        stopImmediatePropagation() {
          this._stopped = true;
          this._stoppedImmediate = true;
        },
        ...ev,
      };
      let cur = this;
      while (cur) {
        for (const item of [...(cur._listeners?.get(event.type) || [])]) {
          item.fn(event);
          if (event._stoppedImmediate) break;
        }
        if (!event.bubbles || event._stopped) break;
        cur = cur.parentElement || cur.parentNode || null;
      }
    },
    click() {
      const ev = {
        type: "click",
        target: this,
        bubbles: true,
        _stopped: false,
        preventDefault() {},
        stopPropagation() {
          this._stopped = true;
        },
      };
      this.onclick?.(ev);
      if (!ev._stopped) this.dispatchEvent(ev);
    },
    ...extra,
  });
}

function verifyApprovalDeckCssContracts(sheet) {
  // 1) CSS 静态契约：文档流停靠、问答展开与收起均叠压在队列上并裁剪溢出、两行紧凑态 max(24px,1.7em) 适配大字号、
  //    PC 顶层 fixed 拆分菜单与手机 body 底部操作表、手机单行 34px 拆分底栏，且降级类名零 :has() 依赖
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap", "display", "grid"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap", "grid-template-columns", /^minmax\(0,\s*1fr\)$/), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap", "align-items", "end"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap > .composer-context", "z-index", "2"), true);
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap > .composer-context", "max-height", "36px", {
      important: true,
    }),
    true,
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap > .composer-context", "overflow", "hidden", {
      important: true,
    }),
    true,
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap.is-approval-collapsed > .composer-context", "max-height", "24px", {
      important: true,
    }),
    true,
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap.is-approval-collapsed > .composer-context", "margin-inline", "18px", {
      important: true,
    }),
    true,
  );
  const compactHeightRe = /^max\(24px,\s*1\.7em\)$/;
  assert.equal(sheet.hasDeclaration(".composer.is-compact-for-approval .prompt-editor", "height", compactHeightRe), true);
  assert.equal(sheet.hasDeclaration(".composer.is-compact-for-approval .prompt-editor", "min-height", compactHeightRe), true);
  assert.equal(sheet.hasDeclaration(".composer.is-compact-for-approval .prompt-editor", "max-height", compactHeightRe), true);
  assert.equal(sheet.hasDeclaration(".composer.is-compact-for-approval .prompt-editor", "overflow", "hidden"), true);
  assert.equal(sheet.hasDeclaration(".approval-collapsed-pill", "height", "38px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".approval-split-menu", "position", "fixed"), true);
  assert.equal(sheet.hasDeclaration(".approval-split-menu", "z-index", /^var\(--layer-overlay,\s*400\)$/), true);
  assert.equal(sheet.hasDeclaration(".approval-mobile-sheet-backdrop", "position", "fixed"), true);
  assert.equal(sheet.hasDeclaration(".approval-mobile-sheet-backdrop", "inset", "0"), true);
  assert.equal(sheet.hasDeclaration(".approval-mobile-sheet-backdrop", "z-index", /^var\(--layer-modal,\s*500\)$/), true);
  // 同名属性回退链：46vh 在前、46dvh 在后
  const cardMaxHeights = sheet.getDeclarationValues(".composer-dock-stage .approval-card", "max-height", {
    media: null,
  });
  assert.ok(
    cardMaxHeights.length >= 2 &&
      /^min\(360px,\s*46vh,\s*var\(--approval-available-height,\s*46vh\)\)$/.test(cardMaxHeights[0]) &&
      /^min\(360px,\s*46dvh,\s*var\(--approval-available-height,\s*46dvh\)\)$/.test(cardMaxHeights.at(-1)),
  );
  // 同名属性回退链：var(--hover) 在前、color-mix 在后
  const checkedOptionBgs = sheet.getDeclarationValues(".composer-dock-stage .question-option.is-checked", "background");
  assert.ok(checkedOptionBgs.length >= 2 && checkedOptionBgs[0] === "var(--hover)" && /^color-mix\(/.test(checkedOptionBgs.at(-1)));
  assert.equal(
    sheet.hasDeclaration(
      ".composer .prompt-editor",
      "transition",
      /^height 240ms cubic-bezier\(0?\.22,\s*1,\s*0?\.36,\s*1\),\s*min-height 240ms cubic-bezier\(0?\.22,\s*1,\s*0?\.36,\s*1\),\s*max-height 240ms cubic-bezier\(0?\.22,\s*1,\s*0?\.36,\s*1\)$/,
      { media: null },
    ),
    true,
  );
  assert.equal(sheet.hasDeclaration(".composer-draft-badge", "position", "absolute"), true);
  assert.equal(sheet.hasDeclaration(".composer-draft-badge", "bottom", "2px"), true);
  assert.equal(sheet.hasDeclaration(".composer-draft-badge", "right", "4px"), true);
  assert.equal(
    sheet.hasDeclaration(".approval-actions.approval-actions--split .approval-mobile-more-btn", "display", "inline-grid", {
      media: "(max-width: 760px), (hover: none) and (pointer: coarse)",
    }),
    true,
  );
  // 确保新增的降级类名规则未与 :has() 混在同一顶层选择器列表中（兼容旧版 Android WebView）
  for (const selector of [
    ".composer-dock-stage.is-qa-overlap",
    ".composer-dock-stage.is-qa-overlap > .composer-context",
    ".composer.is-compact-for-approval .prompt-editor",
  ]) {
    const matching = sheet.findRules(selector);
    assert.ok(matching.length > 0, `缺少旧 WebView 兼容规则：${selector}`);
    assert.ok(
      matching.every(rule => !rule.selectors.some(sel => sel.includes(":has("))),
      `旧 WebView 兼容规则不得混写 :has()：${selector}`,
    );
  }
}

test("审批卡：展开、聚焦输入和收起时同步浮层与焦点", async () => {
  // 2) composer-approval-focus.js 真实三态联动行为契约：
  //    问答展开叠压（is-qa-overlap）、折叠态（is-approval-collapsed）、输入区紧凑态（is-compact-for-approval）、
  //    overlay-coordinator 登记 "approval-composer-focus"（拒 outside 与 dialog[open]）、onHidden 与 onSubmittedCleared 复位 card
  const overlayRegs = [];
  let panelMode = "card";
  let hasRequests = true;
  let approvalKind = "question";
  let blurCalls = 0;
  let overlayClosed = 0;
  let openDialog = null;
  const composerArea = makeMiniEl("div");
  const composerDockStage = makeMiniEl("div");
  const approvalArea = makeMiniEl("div");
  approvalArea.classList.add("has-active-question");
  const form = makeMiniEl("form");
  const prompt = makeMiniEl("div");
  const quotesBar = makeMiniEl("div");
  composerArea.closest = () => null;
  const fakeDocAf = {
    activeElement: null,
    querySelector: sel => (sel === "dialog[open]" ? openDialog : null),
    addEventListener: noop,
    removeEventListener: noop,
  };
  await withHarnessMocks(
    mockModules([], {
      overlayCoordinator: {
        registerOverlay: spec => {
          overlayRegs.push(spec);
          return () => {};
        },
      },
      approvalDeck: {
        closeApprovalDeckOverlays: () => {
          overlayClosed += 1;
        },
        getApprovalPanelMode: () => panelMode,
        getApprovalRequestsKind: () => approvalKind,
        hasActiveApprovalRequests: () => hasRequests,
        resetApprovalPanelState: () => {
          panelMode = "card";
        },
        setApprovalPanelMode: (_area, next) => {
          panelMode = next;
        },
        subscribeApprovalPanelMode: () => () => {},
      },
      promptEditor: {
        blurPromptForApproval: () => {
          blurCalls += 1;
        },
        resizePrompt: noop,
      },
      dom: { element: makeMiniEl, button: makeMiniBtn },
    }),
    async loader => {
      const afMod = await loader.importModule("features/composer/composer-approval-focus.js");
      const ctrl = afMod.createComposerApprovalFocusController({
        pane: { id: "pane-af-1", root: composerArea },
        refs: { composerArea, composerDockStage, approvalArea, form, prompt, quotesBar },
        draftLineBadge: makeMiniEl("span"),
        lifecycleAbort: new AbortController(),
        composerScroll: { expand: noop },
        isDisposed: () => false,
        isPromptReadOnly: () => false,
        isComposerReady: () => true,
        canTakeFocus: () => true,
        isInComposerPass: () => false,
        updateSessionComposer: noop,
        syncQuotesBar: noop,
        closeSkillMenu: noop,
        closeFileMentionMenu: noop,
        fitApprovalArea: noop,
      });
      try {
        // 问答展开态：is-qa-overlap=true、is-compact-for-approval=true、is-approval-collapsed=false
        ctrl.syncApprovalDockState();
        assert.equal(composerDockStage.classList.contains("is-qa-overlap"), true);
        assert.equal(composerDockStage.classList.contains("is-approval-collapsed"), false);
        assert.equal(form.classList.contains("is-compact-for-approval"), true);

        // 切入 composer-focus 折叠态：注册 "approval-composer-focus" 浮层且拒绝 outside / dialog[open]
        panelMode = "composer-focus";
        ctrl.syncApprovalDockState();
        assert.equal(composerDockStage.classList.contains("is-approval-collapsed"), true);
        const reg = overlayRegs.find(r => r.kind === "approval-composer-focus");
        assert.ok(reg, "composer-focus 态必须向 overlay-coordinator 注册 approval-composer-focus 浮层");
        assert.equal(reg.close("outside"), false, "approval-composer-focus 必须拒绝 outside 点击关闭");
        openDialog = { id: "dlg-open" };
        assert.equal(reg.close("escape"), false, "存在 dialog[open] 时 approval-composer-focus 不得拦截 Esc");
        openDialog = null;

        // onSubmittedCleared 与 onHidden 必须失焦并复位为 card
        ctrl.onSubmittedCleared();
        assert.equal(blurCalls >= 1, true, "onSubmittedCleared 必须经 blurPromptForApproval 失焦");
        assert.equal(panelMode, "card", "onSubmittedCleared 必须恢复 card 态");

        panelMode = "composer-focus";
        ctrl.onHidden();
        assert.equal(panelMode, "card", "onHidden 必须复位 composer-focus 至 card 态");
        assert.equal(overlayClosed >= 1, true, "onHidden 必须关闭审批卡子浮层");
      } finally {
        ctrl.dispose();
      }
    },
    {
      globals: {
        document: fakeDocAf,
        getComputedStyle: () => ({ transitionDuration: "0s", getPropertyValue: () => "" }),
      },
    },
  );
});

test("审批卡：紧凑编辑器只响应主动聚焦，保护展开过渡", async () => {
  // 3) prompt-editor.js 单一焦点门面（focusPromptEditor / blurPromptForApproval）与紧凑态/过渡锁行为
  const selections = [];
  let expandedApprovalAreas = 0;
  let compactMode = true;
  const resizeDoc = { activeElement: null, body: {}, documentElement: {}, querySelector: () => null };
  const pmStubState = {
    isComposing: () => false,
    view: {
      isDestroyed: false,
      composing: false,
      state: {
        doc: { content: { size: 10 } },
        selection: { from: 1, to: 1 },
        tr: {
          setSelection(sel) {
            this._sel = sel;
            return this;
          },
          setMeta() {
            return this;
          },
        },
      },
      hasFocus: () => false,
      dispatch() {},
      focus() {},
    },
  };
  let recordedRange = { start: null, end: null, after: null };
  const fakeApprovalAreaNode = { canExpand: true };
  const fakeComposerArea = { querySelector: sel => (sel === ".approval-area" ? fakeApprovalAreaNode : null) };
  const compactPrompt = {
    isConnected: true,
    disabled: false,
    value: "已写草稿",
    scrollTop: 42,
    ownerDocument: resizeDoc,
    style: { height: "120px", overflowY: "auto" },
    contains: () => false,
    closest: selector => {
      if (selector === ".composer.is-compact-for-approval") return compactMode ? {} : null;
      if (selector === ".composer-area") return fakeComposerArea;
      return null;
    },
    focus() {
      focusedCompact = true;
      resizeDoc.activeElement = this;
    },
    blur() {
      blurringFlagSeenInBlur = Boolean(this._approvalBlurring);
      if (resizeDoc.activeElement === this) resizeDoc.activeElement = null;
    },
  };
  let focusedCompact = false;
  let blurringFlagSeenInBlur = false;
  await withHarnessMocks(
    promptEditorFocusMocks({
      prosemirrorEsm: {
        TextSelection: {
          create: (_doc, from, to) => {
            selections.push({ start: recordedRange.start, end: recordedRange.end, after: recordedRange.after });
            return { from, to };
          },
        },
      },
      approvalDeck: {
        expandComposerForApprovalEditing: area => {
          expandedApprovalAreas += 1;
          if (area?.canExpand !== false) compactMode = false;
          return true;
        },
      },
      prosemirrorPrompt: {
        getPromptPmView: node => (node === compactPrompt ? pmStubState : null),
        plainOffsetToPmPos: (_doc, offset, after) => {
          if (recordedRange.start === null) {
            recordedRange = { start: offset, end: offset, after };
          } else {
            recordedRange.end = offset;
            recordedRange.after = after;
          }
          return offset;
        },
      },
    }),
    async loader => {
      const editorMod = await loader.importModule("features/composer/prompt-editor.js");
      editorMod.resizeEditorInput(compactPrompt);
      assert.equal(compactPrompt.style.height, "", "两行紧凑态必须清空内联高度，交由 CSS 紧凑高度控制与过渡");
      assert.equal(compactPrompt.style.overflowY, "hidden");
      assert.equal(compactPrompt.scrollTop, 0, "两行紧凑态应归零 scrollTop 露出第一行草稿");
      assert.equal(
        editorMod.focusPromptEnd(compactPrompt, { allowEmpty: true }),
        false,
        "弹窗展开处于两行紧凑态时，切会话等程序性聚焦不得误焦点导致卡片自动收起",
      );
      assert.equal(focusedCompact, false);
      // focusPromptEditor: passive-restore 在紧凑态直接拒焦，不展开也不抢焦
      assert.equal(editorMod.focusPromptEditor(compactPrompt, { intent: "passive-restore" }), false);
      assert.equal(focusedCompact, false);
      assert.equal(expandedApprovalAreas, 0);
      // focusPromptEditor: user-edit 仅在展开解除紧凑态后聚焦，若仍被约束在紧凑态（如只读）则不塞焦点
      fakeApprovalAreaNode.canExpand = false;
      assert.equal(editorMod.focusPromptEditor(compactPrompt, { intent: "user-edit" }), false);
      assert.equal(focusedCompact, false);
      fakeApprovalAreaNode.canExpand = true;
      recordedRange = { start: null, end: null, after: null };
      assert.equal(editorMod.focusPromptEditor(compactPrompt, { intent: "user-edit", selectEnd: true }), true);
      assert.equal(compactMode, false, "user-edit 意图须先将审批紧凑态展开为 80px 编辑区");
      assert.equal(focusedCompact, true);
      assert.ok(compactPrompt._authorizedEditFocusAt > 0, "user-edit 须写入短暂授权时间戳");
      assert.deepEqual(selections.at(-1), { start: 4, end: 4, after: true });
      // blurPromptForApproval: 失焦期间必须置 _approvalBlurring=true，供 page-lifecycle.js 跳过后台快照写入
      assert.equal(editorMod.blurPromptForApproval(compactPrompt), true);
      assert.equal(blurringFlagSeenInBlur, true, "blurPromptForApproval 期间 _approvalBlurring 必须为 true");
      assert.equal(compactPrompt._approvalBlurring, false, "blurPromptForApproval 完成后须复原标志");
      // 展开过渡期间被动 ResizeObserver 不得写 height=auto 打断过渡，仅用户输入 followEnd 解除锁
      const expandingPrompt = {
        isConnected: true,
        _approvalTransitioning: true,
        scrollHeight: 120,
        scrollTop: 0,
        style: { height: "80px", overflowY: "hidden" },
        closest: () => null,
      };
      editorMod.resizeEditorInput(expandingPrompt, { followEnd: false });
      assert.equal(expandingPrompt.style.height, "80px", "展开 240ms 过渡期间被动 resize 不得打断动画");
      assert.equal(expandingPrompt._approvalTransitioning, true);
      editorMod.resizeEditorInput(expandingPrompt, { followEnd: true });
      assert.equal(expandingPrompt._approvalTransitioning, false, "用户主动输入 followEnd 应立刻解除过渡锁并跟手重算高度");
      assert.equal(expandingPrompt.style.height, "120px");
    },
    {
      globals: {
        document: resizeDoc,
        window: { getSelection: () => ({ isCollapsed: true, rangeCount: 0 }) },
        getComputedStyle: () => ({ minHeight: "80px", maxHeight: "180px" }),
      },
    },
  );
});

test("审批卡：目标标签后同步光标，输入法组合时不抢焦", async () => {
  // 4) setPromptSelection：编辑器已获焦且非输入法组合期间须显式调用 view.focus() 强制同步 DOM 选区，
  //    避免失焦期间插入 goalBadge 后 state.selection 相等导致 updateStateInner 跳过 domSel.sync()、光标滞留目标标签左侧。
  let pmDispatches = 0;
  let pmFocusSyncs = 0;
  let pmHasFocus = true;
  let pmComposing = false;
  let ctrlComposing = false;
  const mockPromptNode = { isConnected: true, contains: () => false, ownerDocument: null };
  const mockDoc = { activeElement: mockPromptNode, body: {}, documentElement: {} };
  mockPromptNode.ownerDocument = mockDoc;
  const mockTr = {
    setSelection() {
      return this;
    },
    setMeta() {
      return this;
    },
  };
  const mockPmCtrl = {
    isComposing: () => ctrlComposing,
    view: {
      isDestroyed: false,
      get composing() {
        return pmComposing;
      },
      state: { doc: { content: { size: 4 } }, tr: mockTr },
      hasFocus: () => pmHasFocus,
      dispatch() {
        pmDispatches += 1;
      },
      focus() {
        pmFocusSyncs += 1;
      },
    },
  };
  await withHarnessMocks(
    promptEditorFocusMocks({
      prosemirrorEsm: { TextSelection: { create: (_doc, from, to) => ({ from, to }) } },
      approvalDeck: { expandComposerForApprovalEditing: () => false },
      prosemirrorPrompt: { getPromptPmView: () => mockPmCtrl, plainOffsetToPmPos: () => 2 },
    }),
    async loader => {
      const { setPromptSelection } = await loader.importModule("features/composer/prompt-editor.js");
      setPromptSelection(mockPromptNode, 0, 0, true);
      assert.equal(pmDispatches, 1);
      assert.equal(pmFocusSyncs, 1, "已聚焦且非输入法组合期间，setPromptSelection 须调用 view.focus() 强制同步 DOM 光标");
      pmHasFocus = false;
      mockDoc.activeElement = mockDoc.body;
      setPromptSelection(mockPromptNode, 0, 0, true);
      assert.equal(pmFocusSyncs, 1, "未聚焦时 setPromptSelection 不得调用 view.focus() 误抢焦点");
      pmHasFocus = true;
      mockDoc.activeElement = mockPromptNode;
      ctrlComposing = true;
      setPromptSelection(mockPromptNode, 0, 0, true);
      assert.equal(pmFocusSyncs, 1, "输入法组合期间 setPromptSelection 不得调用 view.focus() 打断组合");
      ctrlComposing = false;
      pmComposing = true;
      setPromptSelection(mockPromptNode, 0, 0, true);
      assert.equal(pmFocusSyncs, 1, "ProseMirror view.composing 期间不得调用 view.focus()");
      pmComposing = false;
      setPromptSelection(mockPromptNode, 0, 0, true);
      assert.equal(pmFocusSyncs, 2, "组合结束后再次调用 setPromptSelection 应恢复同步 DOM 光标");
    },
    { globals: { document: mockDoc, window: { getSelection: () => ({ isCollapsed: true, rangeCount: 0 }) } } },
  );
});

async function verifyApprovalDeckRuntimeStepAndSplitMenu(deckModule, rulesModule) {
  // 4) fitFloatingApprovalArea 在文档流 .composer-dock-stage 下动态保留正文阅读高度，且 --approval-lift 固定 0px
  const stageStyles = new Map();
  const fakeAnchor = { getBoundingClientRect: () => ({ height: 80 }) };
  const fakeQueue = { hidden: false, getBoundingClientRect: () => ({ height: 68 }) };
  const fakeArea = { querySelector: sel => (sel === ".composer-anchor" ? fakeAnchor : null) };
  const fakeStage = {
    classList: { contains: name => name === "composer-dock-stage" || name === "is-qa-overlap" },
    closest: sel => (sel === ".composer-area" ? fakeArea : null),
    querySelector: sel => (sel === ".composer-context" ? fakeQueue : null),
  };
  const prevWin = globalThis.window;
  globalThis.window = { innerHeight: 760, visualViewport: { offsetTop: 0, height: 760 } };
  try {
    const flowRoot = {
      isConnected: true,
      childElementCount: 1,
      parentElement: fakeStage,
      style: { setProperty: (k, v) => stageStyles.set(k, v), removeProperty() {} },
    };
    rulesModule.fitFloatingApprovalArea(flowRoot, { containerTop: 48 });
    assert.equal(stageStyles.get("--approval-lift"), "0px");
    const qaAvail = parseInt(stageStyles.get("--approval-available-height"), 10);
    assert.ok(qaAvail >= 200 && qaAvail < 500, `问答文档流限高应为正文保留可见空间，当前 ${qaAvail}px`);
    // 审核模式（非 is-qa-overlap）须额外避让队列 68px 高度
    fakeStage.classList = { contains: name => name === "composer-dock-stage" };
    rulesModule.fitFloatingApprovalArea(flowRoot, { containerTop: 48 });
    const approvalAvail = parseInt(stageStyles.get("--approval-available-height"), 10);
    assert.equal(qaAvail - approvalAvail, 68, "审核模式可用高度应扣除消息队列高度，问答叠压模式不扣除");
    // 极矮软键盘视口仍保证卡片最低 120px 滚动空间不塌缩
    globalThis.window = { innerHeight: 380, visualViewport: { offsetTop: 0, height: 380 } };
    rulesModule.fitFloatingApprovalArea(flowRoot, { containerTop: 48 });
    assert.equal(stageStyles.get("--approval-available-height"), "120px");
  } finally {
    globalThis.window = prevWin;
  }

  // 5) approval-deck.js 运行时验证：多题步进、并发多请求双级导航、稳定键保步进、异步回车拦截与错题回跳、
  //    右上角手动收起、38px 胶囊展开、PC body-fixed 拆分菜单挂载与卸载清理
  function makeMockNode(tag, className = "", text = "") {
    const listeners = new Map();
    return approvalNode(tag, className, text, listeners, {
      getBoundingClientRect: () => ({ left: 400, right: 560, top: 620, bottom: 652, width: 160, height: 32 }),
      dispatchEvent(ev) {
        for (const item of [...(listeners.get(ev.type) || [])]) {
          item.fn(ev);
          if (ev._stoppedImmediate) break;
        }
      },
      click() {
        this.onclick?.({ preventDefault() {}, stopPropagation() {} });
      },
    });
  }
  const prevDoc = globalThis.document;
  const prevWinDeck = globalThis.window;
  const mockBody = makeMockNode("body");
  mockBody.setConnected(true);
  let mockOpenDialog = null;
  const winListeners = new Map();
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      winListeners.set(type, [...(winListeners.get(type) || []), fn]);
    },
    removeEventListener(type, fn) {
      winListeners.set(
        type,
        (winListeners.get(type) || []).filter(f => f !== fn),
      );
    },
    dispatch(type) {
      for (const fn of [...(winListeners.get(type) || [])]) fn({});
    },
  };
  globalThis.document = {
    createElement: tag => makeMockNode(tag),
    addEventListener() {},
    removeEventListener() {},
    querySelector: sel => (sel === "dialog[open]" ? mockOpenDialog : null),
    body: mockBody,
  };
  const overlayModule = await import(new URL("../../assets/harness/core/overlay-coordinator.js", import.meta.url));
  try {
    const root = makeMockNode("div", "approval-area");
    mockBody.append(root);
    const panelEvents = [];
    root._onApprovalPanelChange = e => panelEvents.push(e);

    // 5a) 两题统一问答卡片：默认仅显示第 1 题、点击下一题推进至第 2 题、末题恢复原提交按钮
    const qaCard = makeMockNode("section", "approval-card question-card");
    qaCard.remoteRequestKey = '["t1","item/tool/requestUserInput","q1"]';
    qaCard.remoteRequestSignature = "qa-sig-1";
    const header = makeMockNode("div", "question-card-header");
    header.append(makeMockNode("strong", "question-card-title", "Codex 需要你回答"), makeMockNode("span", "question-count-pill", "共 2 题"));
    const f1 = makeMockNode("div", "question-label question-field");
    f1.append(makeMockNode("span", "question-field-title", "第一题：是否满意两行紧凑输入框？"));
    const f2 = makeMockNode("div", "question-label question-field");
    f2.append(makeMockNode("span", "question-field-title", "第二题：是否保留底部统计行？"));
    const footer = makeMockNode("div", "question-footer");
    const qaActions = makeMockNode("div", "approval-actions question-actions");
    const submitBtn = makeMockNode("button", "ui-button ui-button--primary primary ui-button--sm", "提交回答");
    qaActions.append(submitBtn);
    footer.append(qaActions);
    qaCard.append(header, f1, f2, footer);

    const qaReq = { id: "q1", method: "item/tool/requestUserInput", params: {} };
    deckModule.applyCompactApprovalDeck(root, [qaCard], [qaReq]);
    assert.equal(header.hidden, true, "存在具体问题字段时须隐藏冗余的“XXX 需要你回答”独立标题行");
    assert.equal(qaCard.classList.contains("has-inline-question-row"), true);
    const topBar1 = qaCard.querySelector(".approval-deck-top-bar");
    assert.ok(topBar1, "OPT-023：问答卡顶部须挂载进度条与收起同行的顶栏");
    assert.ok(topBar1.querySelector(".approval-deck-controls"), "步进与收起控制须挂载在顶部进度条同行右侧，释放下方题干 100% 宽度");
    assert.equal(topBar1.querySelectorAll(".approval-deck-progress-seg").length, 2, "2 题问答顶部应渲染 2 段可点击进度条");
    assert.equal(f1.querySelector(".approval-deck-controls"), null, "题干行右侧不得再挂载步进/收起控件");
    assert.equal(f2.querySelector(".approval-deck-controls"), null);
    assert.equal(f1.hidden, false, "默认显示第 1 题");
    assert.equal(f2.hidden, true, "多题单步默认隐藏第 2 题");
    assert.equal(submitBtn.hidden, true, "非末题隐藏原提交按钮改由下一题推进");
    const nextBtn = qaActions.querySelector(".approval-step-next-btn");
    assert.ok(nextBtn && nextBtn.classList.contains("primary"), "非末题应渲染带 primary 类的“下一题”按钮");
    assert.equal(panelEvents.at(-1).isQuestion, true);
    assert.equal(panelEvents.at(-1).mode, "card");

    // 点击「下一题」推进至第 2 题并恢复原提交按钮
    nextBtn.click();
    assert.equal(f1.hidden, true);
    assert.equal(f2.hidden, false);
    const topBar2 = qaCard.querySelector(".approval-deck-top-bar");
    assert.ok(topBar2?.querySelector(".approval-deck-controls"), "切到第 2 题后顶部单行步进与收起控制仍应保持存在");
    assert.equal(topBar2.querySelector(".approval-deck-counter")?.textContent, "2/2");
    assert.equal(submitBtn.hidden, false, "末题恢复原提交按钮");
    assert.equal(qaActions.querySelector(".approval-step-next-btn"), null);

    // 校验失败时支持 _jumpToQuestionIndex(0) 精准切回出错第 1 题
    qaCard._jumpToQuestionIndex(0);
    assert.equal(f1.hidden, false, "_jumpToQuestionIndex(0) 应切回第 1 题");
    assert.equal(f2.hidden, true);

    // 切回第 2 题后模拟提交中 signature 变化：不得重置步骤回第 1 题，也不得隐藏「提交中…」
    qaCard._jumpToQuestionIndex(1);
    qaCard.remoteRequestSignature = "qa-sig-1-submitting";
    submitBtn.textContent = "提交中…";
    deckModule.applyCompactApprovalDeck(root, [qaCard], [{ id: "q1", method: "item/tool/requestUserInput", params: { submissionState: "pending" } }]);
    assert.equal(f2.hidden, false, "提交确认期间 signature 变化不得把步骤重置回第 1 题");
    assert.equal(submitBtn.hidden, false, "提交中必须保留原提交按钮可见");
    assert.equal(qaActions.querySelector(".approval-step-next-btn"), null);
    submitBtn.textContent = "提交回答";

    // 阻塞多题问答处于 remoteLockedControls 锁定中（或异步跳过中）：即便在第 1 题也不得渲染可点击的“下一题”
    qaCard._jumpToQuestionIndex(0);
    qaCard.remoteLockedControls = new Map([[submitBtn, false]]);
    deckModule.applyCompactApprovalDeck(root, [qaCard], [qaReq]);
    assert.equal(submitBtn.hidden, false, "阻塞问答提交锁定态即便在非末题也须保持原提交按钮可见");
    assert.equal(qaActions.querySelector(".approval-step-next-btn"), null, "阻塞问答锁定态不得渲染可点击的下一题");
    qaCard.remoteLockedControls = null;
    const skipBtn = makeMockNode("button", "ui-button ui-button--secondary ui-button--sm", "跳过中…");
    qaActions.prepend(skipBtn);
    deckModule.applyCompactApprovalDeck(root, [qaCard], [qaReq]);
    assert.equal(qaActions.querySelector(".approval-step-next-btn"), null, "异步多题跳过中不得渲染可点击的下一题");
    skipBtn.remove();
    qaCard._jumpToQuestionIndex(1);

    // 点击顶部收起按钮 -> 进入 manual-collapse 且显示收起态胶囊（OPT-023：去“待回答：”冗余前缀并前置“已答 N/M”徽章）
    const collapseBtn = qaCard.querySelector(".approval-deck-collapse-btn");
    assert.ok(collapseBtn, "卡片顶部进度条同行右侧必须存在收起按钮");
    collapseBtn.click();
    assert.equal(deckModule.getApprovalPanelMode(root), "manual-collapse");
    assert.equal(root.classList.contains("is-approval-collapsed"), true);
    assert.equal(panelEvents.at(-1).mode, "manual-collapse");
    const pill = root.querySelector(".approval-collapsed-pill");
    assert.ok(pill, "收起后必须渲染极简胶囊条");
    assert.equal(pill.querySelector(".approval-collapsed-count")?.textContent, "已答 0/2");
    assert.match(pill.querySelector(".approval-collapsed-text").textContent, /^第二题/);

    // 点击胶囊展开 -> 回到 card 模式
    pill.click();
    assert.equal(deckModule.getApprovalPanelMode(root), "card");
    assert.equal(root.classList.contains("is-approval-collapsed"), false);

    // 只读无权限问答卡（无 .question-field）：顶部仍保留 1 段进度条 + 收起按钮，下方保留原标题行兜底
    const roRoot = makeMockNode("div", "approval-area");
    const roQaCard = makeMockNode("section", "approval-card question-card");
    roQaCard.remoteRequestKey = '["t1","item/tool/requestUserInput","q-ro"]';
    roQaCard.remoteRequestSignature = "qa-sig-ro";
    const roHeader = makeMockNode("div", "question-card-header");
    roHeader.append(makeMockNode("strong", "question-card-title", "Antigravity 需要你回答"));
    roQaCard.append(roHeader, makeMockNode("small", "muted", "此设备没有问答回复权限"));
    deckModule.applyCompactApprovalDeck(roRoot, [roQaCard], [{ id: "q-ro", method: "item/tool/requestUserInput", params: {} }]);
    assert.equal(roHeader.hidden, false, "无具体问题字段（如只读无权限）时须保留标题行兜底");
    assert.ok(roQaCard.querySelector(".approval-deck-top-bar .approval-deck-progress.is-single-seg"), "单题与只读兜底态也须保留 1 段进度条");
    assert.ok(roQaCard.querySelector(".approval-deck-top-bar .approval-deck-collapse-btn"), "收起按钮须与顶部进度条在同一行");
    deckModule.resetApprovalPanelState(roRoot, { dispose: true });

    // questionLeadText 须过滤 AGY 通用英文占位句（含单数 The agent has a question.），但保留真实自然语言说明
    const elicitationModule = await import(new URL("../../assets/harness/features/elicitation-form.js", import.meta.url));
    assert.equal(elicitationModule.questionLeadText({ message: "The agent has a question." }, "item/tool/requestUserInput"), "");
    assert.equal(elicitationModule.questionLeadText({ message: "The agent has 2 questions." }, "item/tool/requestUserInput"), "");
    assert.equal(elicitationModule.questionLeadText({ message: "The agent has questions." }, "item/tool/requestUserInput"), "");
    assert.equal(elicitationModule.questionLeadText({ reason: "请选择发布策略" }, "item/tool/requestUserInput"), "请选择发布策略");

    // 5b) 命令审批 + 并发多请求：问答卡顶部渲染多请求轻量切换条（.approval-deck-req-strip）+ 进度/切题顶行；切至命令审批后保留 PC 拆分菜单
    const cmdCard = makeMockNode("section", "approval-card command-approval-card");
    cmdCard.remoteRequestKey = '["t1","item/commandExecution/requestApproval","c1"]';
    cmdCard.remoteRequestSignature = "cmd-sig-1";
    cmdCard.append(makeMockNode("div", "approval-identity", "终端"), makeMockNode("strong", "approval-title", "允许运行检查命令？"));
    const cmdActions = makeMockNode("div", "approval-actions");
    const clicks = [];
    const mkBtn = (label, primary = false) => {
      const b = makeMockNode("button", `ui-button ${primary ? "ui-button--primary primary" : "ui-button--secondary"}`, label);
      b.onclick = () => clicks.push(label);
      return b;
    };
    cmdActions.append(mkBtn("允许一次", true), mkBtn("本会话允许"), mkBtn("拒绝"), mkBtn("取消本轮"));
    cmdCard.append(cmdActions);

    const cmdReq = { id: "c1", method: "item/commandExecution/requestApproval", params: {} };
    deckModule.applyCompactApprovalDeck(root, [qaCard, cmdCard], [qaReq, cmdReq]);
    const reqPills = qaCard.querySelectorAll(".approval-deck-req-pill");
    assert.equal(reqPills.length, 2, "并发多请求时问答卡顶部须渲染 2 枚横向切换胶囊");
    assert.equal(qaCard.querySelectorAll(".approval-deck-top-bar .approval-deck-icon-btn").length, 2, "顶部进度条同行右侧须保留 2 枚题号切题按钮");
    assert.equal(root.querySelector(".approval-collapsed-count")?.textContent, "已答 0/2");

    // 切到第 2 项（命令审批）并验证 PC 顶层 body 挂载拆分菜单
    reqPills[1].click(); // 切换至第 2 项待处理（终端命令审批）
    assert.equal(cmdActions.classList.contains("approval-actions--split"), true);
    assert.equal(panelEvents.at(-1).isQuestion, false, "普通审核卡不应标记为问答叠压态");
    const caret = cmdActions.querySelector(".approval-split-caret");
    assert.ok(caret && caret.classList.contains("primary"), "PC 命令审批拆分下拉触发器必须带 primary 类");
    caret.click();
    const menuItems = mockBody.querySelectorAll(".approval-split-item");
    assert.equal(menuItems.length, 2, "PC 拆分菜单应挂载到 document.body 并收口“本会话允许”和“取消本轮”两项");
    menuItems[0].click();
    assert.deepEqual(clicks, ["本会话允许"], "点击拆分菜单项必须完整转发原次级按钮回调");
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0, "点击后菜单应立即关闭卸载");

    // Esc 经 overlay-coordinator 必须消费返回 true 并调用 preventDefault；存在 dialog[open] 时放行模态框 Esc
    caret.click();
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 1);
    const escEv1 = createEscapeEvent();
    assert.equal(overlayModule.handleOverlayEscape(escEv1), true, "approval-menu 消费 Esc 必须返回 true 阻止穿透中断/返回");
    assert.equal(escEv1.prevented, true);
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0);

    caret.click();
    mockOpenDialog = makeMockNode("dialog");
    const escEv2 = createEscapeEvent();
    assert.equal(overlayModule.handleOverlayEscape(escEv2), false, "外部 dialog[open] 遮挡时须放行 Esc 给模态框");
    assert.equal(escEv2.prevented, false);
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0);
    mockOpenDialog = null;

    // 同一请求键换卡重建 DOM 时，旧 body 拆分菜单必须自动关闭，杜绝幽灵菜单
    caret.click();
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 1);
    const cmdCardRebuilt = makeMockNode("section", "approval-card command-approval-card");
    cmdCardRebuilt.remoteRequestKey = cmdCard.remoteRequestKey;
    cmdCardRebuilt.remoteRequestSignature = "cmd-sig-rebuilt";
    cmdCardRebuilt.append(makeMockNode("div", "approval-identity", "终端"), makeMockNode("strong", "approval-title", "允许运行检查命令？"));
    const cmdActions2 = makeMockNode("div", "approval-actions");
    cmdActions2.append(mkBtn("允许一次", true), mkBtn("本会话允许"), mkBtn("拒绝"));
    cmdCardRebuilt.append(cmdActions2);
    deckModule.applyCompactApprovalDeck(root, [cmdCardRebuilt], [cmdReq]);
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0, "同一请求键重建卡片时必须关闭旧 body 拆分菜单");

    // 跨 760px 断点缩放、宿主隐藏（0x0）或长卡片内部滚动将触发器滚出卡片裁切区时，审批浮层均须自动关闭
    const caret2 = cmdActions2.querySelector(".approval-split-caret");
    caret2.click();
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 1);
    const prevCaretRect = caret2.getBoundingClientRect;
    caret2.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    globalThis.window.dispatch("resize");
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0, "触发器跨断点/切页隐藏（0x0）后 resize 须立即关闭 PC 拆分菜单");
    caret2.getBoundingClientRect = prevCaretRect;

    // 卡片内部滚动使触发器滚出 .approval-card 底部裁切区时自动关闭菜单
    const prevCaretClosest = caret2.closest;
    const prevCardRect = cmdCardRebuilt.getBoundingClientRect;
    caret2.closest = sel => (sel === ".approval-card" ? cmdCardRebuilt : null);
    cmdCardRebuilt.getBoundingClientRect = () => ({
      left: 200,
      right: 600,
      top: 300,
      bottom: 560,
      width: 400,
      height: 260,
    });
    caret2.getBoundingClientRect = () => ({ left: 480, right: 510, top: 520, bottom: 552, width: 30, height: 32 });
    caret2.click();
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 1);
    caret2.getBoundingClientRect = () => ({ left: 480, right: 510, top: 570, bottom: 602, width: 30, height: 32 });
    globalThis.window.dispatch("scroll");
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0, "触发器滚出审批卡片裁切区后 scroll 须立即关闭 PC 拆分菜单");
    caret2.closest = prevCaretClosest;
    caret2.getBoundingClientRect = prevCaretRect;
    cmdCardRebuilt.getBoundingClientRect = prevCardRect;

    // expandComposerForApprovalEditing：仅 card 态自动切至 composer-focus，manual-collapse 态保持手动锁定
    assert.equal(deckModule.getApprovalPanelMode(root), "card");
    assert.equal(deckModule.expandComposerForApprovalEditing(root), true);
    assert.equal(deckModule.getApprovalPanelMode(root), "composer-focus");
    deckModule.setApprovalPanelMode(root, "manual-collapse");
    assert.equal(deckModule.expandComposerForApprovalEditing(root), false, "manual-collapse 态不得被外部编辑入口覆盖为自动恢复态");
    assert.equal(deckModule.getApprovalPanelMode(root), "manual-collapse");
    deckModule.setApprovalPanelMode(root, "card");

    const mobileMore2 = cmdActions2.querySelector(".approval-mobile-more-btn");
    mobileMore2.click();
    assert.equal(mockBody.querySelectorAll(".approval-mobile-sheet-backdrop").length, 1);
    const prevMobileRect = mobileMore2.getBoundingClientRect;
    mobileMore2.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
    globalThis.window.dispatch("resize");
    assert.equal(mockBody.querySelectorAll(".approval-mobile-sheet-backdrop").length, 0, "触发器拉宽隐藏（0x0）后 resize 须立即关闭手机底部操作表");
    mobileMore2.getBoundingClientRect = prevMobileRect;

    // closeAllApprovalDeckOverlays + restoreAllComposerFocusApprovalDecks（主导航切离会话页时统一关闭浮层并复位 composer-focus）
    caret2.click();
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 1);
    assert.equal(deckModule.closeAllApprovalDeckOverlays(), true);
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0, "主导航切页关闭全部审批浮层后 body 不得残留菜单");
    deckModule.setApprovalPanelMode(root, "composer-focus");
    assert.equal(deckModule.restoreAllComposerFocusApprovalDecks(), true);
    assert.equal(deckModule.getApprovalPanelMode(root), "card", "主导航切离会话页须复位 composer-focus 为 card");
    deckModule.setApprovalPanelMode(root, "manual-collapse");
    assert.equal(deckModule.restoreAllComposerFocusApprovalDecks(), false, "主导航切离会话页不得破坏 manual-collapse");
    assert.equal(deckModule.getApprovalPanelMode(root), "manual-collapse");
    deckModule.setApprovalPanelMode(root, "card");

    // 重新打开并先手动收起，再调用 resetApprovalPanelState(..., { dispose: true })：必须清空 DOM、类名与 body 浮层，绝不残留或反向弹开旧卡
    caret2.click();
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 1);
    deckModule.setApprovalPanelMode(root, "manual-collapse");
    deckModule.resetApprovalPanelState(root, { dispose: true });
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0, "销毁/重置时必须卸载挂载在 body 上的审批浮层");
    assert.equal(root.childElementCount, 0, "resetApprovalPanelState 必须清空 root 子节点，杜绝幽灵卡片滞留或胶囊反向弹开");
    assert.equal(root.classList.contains("has-active-question"), false);
    assert.equal(root.classList.contains("has-active-approval"), false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWinDeck;
  }
}

test("审批卡：文档流停靠与展开收起时的层叠顺序", () => verifyApprovalDeckCssContracts(loadHarnessCss()));

test("审批卡：多题步进和双端拆分按钮", async () => {
  const deckModule = await import(new URL("../../assets/harness/features/approval-deck.js", import.meta.url));
  await deckModule.preloadApprovalDeckRenderer();
  const rulesModule = await import(new URL("../../assets/harness/features/composer/composer-rules.js", import.meta.url));
  await verifyApprovalDeckRuntimeStepAndSplitMenu(deckModule, rulesModule);
});

async function withAutoAdvanceDeckEnv(run) {
  const makeMockNode = (tag, className = "", text = "") => makeBubbleApprovalNode(tag, className, text, { checked: false });

  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  const advanceClock = ms => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.due <= target && (!earliest || entry.due < earliest.due || (entry.due === earliest.due && entry.id < earliest.id))) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      now = earliest.due;
      timers.delete(earliest.id);
      earliest.fn();
    }
    now = target;
  };

  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, delay: Number(delay) || 0, due: now + (Number(delay) || 0) });
    return id;
  };
  globalThis.clearTimeout = id => {
    timers.delete(id);
  };
  const docListeners = new Map();
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    activeElement: null,
    createElement: tag => makeMockNode(tag),
    addEventListener(type, fn, capture = false) {
      const list = docListeners.get(type) || [];
      list.push({ fn, capture: Boolean(capture) });
      docListeners.set(type, list);
    },
    removeEventListener(type, fn, capture = false) {
      const list = docListeners.get(type) || [];
      docListeners.set(
        type,
        list.filter(item => !(item.fn === fn && item.capture === Boolean(capture))),
      );
    },
    dispatch(type, ev = {}) {
      for (const item of [...(docListeners.get(type) || [])]) item.fn(ev);
    },
    querySelector: () => null,
    body: makeMockNode("body"),
  };

  try {
    const deckModule = await import(new URL("../../assets/harness/features/approval-deck.js", import.meta.url));
    await deckModule.preloadApprovalDeckRenderer();
    return await run({ deckModule, makeMockNode, timers, docListeners, advanceClock });
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
}

function verifyAutoAdvanceCoreFlows({ deckModule, makeMockNode, timers, advanceClock }) {
  const root = makeMockNode("div", "approval-area");
  root.setConnected(true);
  const qaCard = makeMockNode("section", "approval-card question-card");
  qaCard.remoteRequestKey = '["t1","item/tool/requestUserInput","q-auto"]';
  qaCard.remoteRequestSignature = "qa-auto-1";
  const header = makeMockNode("div", "question-card-header");
  header.append(makeMockNode("strong", "question-card-title", "Claude 需要你回答"));

  const makeOption = (field, label, { multi = false } = {}) => {
    const btn = makeMockNode("button", "question-option", label);
    btn.type = "button";
    btn.setAttribute("aria-pressed", "false");
    btn.onclick = () => {
      if (btn.disabled) return;
      const wasSelected = btn.classList.contains("is-checked");
      if (!multi) {
        for (const sib of field.querySelectorAll(".question-option")) {
          sib.classList.remove("is-checked");
          sib.setAttribute("aria-pressed", "false");
        }
        if (!wasSelected) {
          btn.classList.add("is-checked");
          btn.setAttribute("aria-pressed", "true");
        }
      } else {
        btn.classList.toggle("is-checked", !wasSelected);
        btn.setAttribute("aria-pressed", String(!wasSelected));
      }
    };
    return btn;
  };

  const f1 = makeMockNode("div", "question-field");
  f1.append(makeMockNode("span", "question-field-title", "第 1 题（多选）"));
  const q1OptA = makeOption(f1, "选项 A", { multi: true });
  const q1OptB = makeOption(f1, "选项 B", { multi: true });
  const q1Disabled = makeOption(f1, "禁用选项", { multi: true });
  q1Disabled.disabled = true;
  q1Disabled.classList.add("is-disabled");
  const q1Other = makeMockNode("textarea", "question-other-input");
  f1.append(q1OptA, q1OptB, q1Disabled, q1Other);

  const f2 = makeMockNode("div", "question-field");
  f2.append(makeMockNode("span", "question-field-title", "第 2 题（单选）"));
  const q2OptA = makeOption(f2, "选项 2A");
  const q2OptB = makeOption(f2, "选项 2B");
  f2.append(q2OptA, q2OptB);

  const f3 = makeMockNode("div", "question-field");
  f3.append(makeMockNode("span", "question-field-title", "第 3 题（末题）"));
  const q3OptA = makeOption(f3, "选项 3A");
  f3.append(q3OptA);

  const actions = makeMockNode("div", "approval-actions question-actions");
  const submitBtn = makeMockNode("button", "ui-button ui-button--primary primary ui-button--sm", "提交回答");
  submitBtn.type = "submit";
  actions.append(submitBtn);
  qaCard.append(header, f1, f2, f3, actions);

  const req = { id: "q-auto", method: "item/tool/requestUserInput", params: {} };
  deckModule.applyCompactApprovalDeck(root, [qaCard], [req]);
  assert.equal(f1.hidden, false);
  assert.equal(f2.hidden, true);
  assert.equal(f3.hidden, true);

  // 1) 禁用选项点击不得触发自动跳题计时
  q1Disabled.click();
  assert.equal(timers.size, 0, "点击禁用选项不得启动自动跳题计时");

  // 2) 点击多选选项 A 后 2 秒再点选项 B：计时必须从最后一次点击重新计算 3 秒
  q1OptA.click();
  assert.equal(timers.size, 1, "点击有效选项后应启动 3 秒自动跳题计时");
  assert.equal([...timers.values()][0].delay, 3000);
  advanceClock(2000);
  assert.equal(f1.hidden, false, "未满 3 秒仍停留在第 1 题");

  q1OptB.click();
  assert.equal(timers.size, 1, "再次点击应重置而非叠加计时器");
  // 同卡同题重绘不得打断正在计时的 3 秒自动跳题
  deckModule.applyCompactApprovalDeck(root, [qaCard], [req]);
  assert.equal(timers.size, 1, "同卡同题刷新不得清空正在计时的自动跳题计时器");
  advanceClock(2999);
  assert.equal(f1.hidden, false, "距最后一次点击 2999ms 时仍停留在第 1 题");
  advanceClock(1);
  assert.equal(f1.hidden, true, "距最后一次点击满 3000ms 时必须自动进入第 2 题");
  assert.equal(f2.hidden, false);

  // 3) 取消唯一已选项后不得继续自动跳题
  q2OptA.click();
  assert.equal(timers.size, 1);
  advanceClock(1000);
  q2OptA.click(); // 再次点击取消选中
  assert.equal(timers.size, 0, "取消唯一选项至未选状态后必须取消自动跳题计时");
  advanceClock(5000);
  assert.equal(f2.hidden, false, "取消选中后等待超过 3 秒仍停留在第 2 题");

  // 4) 切回第 1 题测试聚焦/输入自由文本框取消计时
  qaCard._jumpToQuestionIndex(0);
  assert.equal(f1.hidden, false);
  q1OptA.click(); // 取消 A，仍保留 B 选中 -> 触发 3 秒计时
  assert.equal(timers.size, 1, "多选取消一项但仍有已选项时从本次点击重新计时");
  advanceClock(1500);
  q1Other.dispatchEvent({ type: "focusin", target: q1Other, bubbles: true });
  assert.equal(timers.size, 0, "聚焦自由回答文本框时必须立即取消自动跳题计时");
  advanceClock(5000);
  assert.equal(f1.hidden, false);

  // 5) 手动收起/切换输入框焦点模式取消计时
  q1OptA.click();
  assert.equal(timers.size, 1);
  deckModule.setApprovalPanelMode(root, "composer-focus");
  assert.equal(timers.size, 0, "卡片收起为胶囊态时必须取消自动跳题计时");
  advanceClock(5000);
  deckModule.setApprovalPanelMode(root, "card");
  assert.equal(f1.hidden, false, "收起期间不得在后台自动跳题");

  // 6) 手动点击「下一题」取消计时，不会 3 秒后连跳两题
  q1OptA.click();
  assert.equal(timers.size, 1);
  advanceClock(1000);
  qaCard.querySelector(".approval-step-next-btn").click();
  assert.equal(f2.hidden, false, "手动点击下一题立即进入第 2 题");
  assert.equal(timers.size, 0, "手动翻题必须取消旧题的自动跳题计时");
  advanceClock(5000);
  assert.equal(f2.hidden, false, "手动翻题后不得因残留计时器误跳到第 3 题");

  // 7) 第 2 题选完等待 3 秒自动进入末题（第 3 题），末题点击选项不启动计时且不自动提交
  q2OptB.click();
  advanceClock(3000);
  assert.equal(f3.hidden, false, "第 2 题满 3 秒后自动进入末题");
  q3OptA.click();
  assert.equal(timers.size, 0, "末题点击选项不得启动自动跳题计时");
  return root;
}

async function verifyAutoAdvanceAsyncAndVisibilityGuards({ deckModule, makeMockNode, timers, docListeners, advanceClock }, root) {
  // 8) Codex 异步多题（已收口为统一 button.question-option 与 role="group" + .question-field-head）
  //    支持点击选项子文本触发 3 秒自动跳题，且不使用非法 div>legend 嵌套
  const asyncCard = makeMockNode("section", "approval-card question-card");
  asyncCard.remoteRequestKey = '["t1","remote/requestUserInputAsync","q-async"]';
  asyncCard.remoteRequestSignature = "qa-async-1";
  const af1 = makeMockNode("div", "question-label question-field");
  af1.setAttribute("role", "group");
  af1.setAttribute("aria-label", "异步第 1 题");
  const af1Head = makeMockNode("div", "question-field-head");
  af1Head.append(makeMockNode("span", "question-field-title", "异步第 1 题"));
  af1.append(af1Head);
  const asyncOpt1 = makeMockNode("button", "question-option is-checked");
  asyncOpt1.setAttribute("aria-pressed", "true");
  const asyncCopy1 = makeMockNode("span", "question-option-label", "异步选项 1");
  asyncOpt1.append(asyncCopy1);
  af1.append(asyncOpt1);
  const af2 = makeMockNode("div", "question-label question-field");
  af2.setAttribute("role", "group");
  af2.setAttribute("aria-label", "异步第 2 题");
  const af2Head = makeMockNode("div", "question-field-head");
  af2Head.append(makeMockNode("span", "question-field-title", "异步第 2 题"));
  af2.append(af2Head);
  asyncCard.append(makeMockNode("div", "question-card-header"), af1, af2);
  deckModule.applyCompactApprovalDeck(root, [asyncCard], [{ id: "q-async", method: "remote/requestUserInputAsync", params: {} }]);
  assert.equal(af1.hidden, false);
  assert.equal(af2.hidden, true);
  asyncCopy1.click();
  assert.equal(timers.size, 1, "点击 Codex 异步统一选项子文本应启动 3 秒自动跳题计时");
  advanceClock(3000);
  assert.equal(af1.hidden, true);
  assert.equal(af2.hidden, false, "Codex 异步第 1 题满 3 秒应自动进入第 2 题");

  // 8b) 返回第 1 题重新点选启动计时；点击密码输入包装器显隐按钮与文本 input 事件均须取消计时
  asyncCard._jumpToQuestionIndex(0);
  asyncOpt1.click();
  assert.equal(timers.size, 1, "切回第 1 题点选选项应重新启动 3 秒自动跳题计时");
  const secretWrap = makeMockNode("div", "question-secret-wrap");
  const secretInput = makeMockNode("input", "question-input");
  secretInput.type = "password";
  const secretToggle = makeMockNode("button", "ui-input-action-btn");
  secretWrap.append(secretInput, secretToggle);
  af1.append(secretWrap);
  secretToggle.click();
  assert.equal(timers.size, 0, "点击密码输入框内显隐按钮须立即取消自动跳题计时");
  asyncOpt1.click();
  assert.equal(timers.size, 1);
  secretInput.dispatchEvent({ type: "input", target: secretInput, bubbles: true });
  assert.equal(timers.size, 0, "在文本/密码输入框输入时须立即取消自动跳题计时");

  // 8c) 并发多请求切换（onRequestNav）、隐藏/inert 祖先（切离会话页/侧边标签）与 document.hidden 切后台均不得后台静默跳题
  const workspaceShell = makeMockNode("div", "workspace-shell");
  workspaceShell.append(root);
  const elicitationMod = await import(new URL("../../assets/harness/features/elicitation-form.js", import.meta.url));
  const leadCard = makeMockNode("section", "approval-card question-card");
  leadCard.remoteRequestKey = '["t1","item/tool/requestUserInput","q-lead"]';
  leadCard.remoteRequestSignature = "qa-lead-1";
  elicitationMod.appendQuestionHeader(leadCard, "Antigravity 需要你回答", 2, "部署前请确认策略");
  const lf1 = makeMockNode("div", "question-label question-field");
  lf1.append(elicitationMod.createQuestionFieldHead({ text: "策略第 1 题" }));
  let l1Picked = false;
  const l1Opt = elicitationMod.createQuestionOptionRow({
    index: 0,
    label: "灰度 10%",
    onClick: () => {
      l1Picked = !l1Picked;
      elicitationMod.syncQuestionOptionState(l1Opt, l1Picked);
    },
  });
  lf1.append(l1Opt);
  const lf2 = makeMockNode("div", "question-label question-field");
  lf2.append(elicitationMod.createQuestionFieldHead({ text: "策略第 2 题" }));
  leadCard.append(lf1, lf2);
  deckModule.applyCompactApprovalDeck(root, [leadCard], [{ id: "q-lead", method: "item/tool/requestUserInput", params: {} }]);
  deckModule.applyCompactApprovalDeck(
    root,
    [leadCard, asyncCard],
    [
      { id: "q-lead", method: "item/tool/requestUserInput", params: {} },
      { id: "q-async", method: "remote/requestUserInputAsync", params: {} },
    ],
  );
  assert.ok(
    leadCard.querySelector(".approval-deck-top-bar")?.querySelector(".approval-deck-controls"),
    "OPT-023：含业务导语的多题问答控件须挂载在顶部进度条同行右侧",
  );
  // 真实 createQuestionOptionRow 集成触发：点击后经顶部多请求胶囊切请求应取消计时
  l1Opt.click();
  assert.equal(timers.size, 1, "真实 createQuestionOptionRow 按钮点击应启动 3 秒自动跳题");
  const leadReqPills = leadCard.querySelectorAll(".approval-deck-req-pill");
  assert.equal(leadReqPills.length, 2);
  leadReqPills[1].click();
  assert.equal(timers.size, 0, "切换至另一待处理请求必须取消前一项的自动跳题计时");

  // 切回 leadCard：祖先 hidden/inert（模拟主导航切页未主动调用取消的兜底）与 document.hidden 均阻断跳题
  const backReqPills = asyncCard.querySelectorAll(".approval-deck-req-pill");
  assert.equal(backReqPills.length, 2);
  backReqPills[0].click();
  l1Picked = false;
  elicitationMod.syncQuestionOptionState(l1Opt, false);
  l1Opt.click();
  assert.equal(timers.size, 1);
  workspaceShell.hidden = true;
  advanceClock(3000);
  assert.equal(lf1.hidden, false, "祖先容器 hidden 时到期兜底守卫不得在后台静默跳题");
  workspaceShell.hidden = false;

  l1Picked = false;
  elicitationMod.syncQuestionOptionState(l1Opt, false);
  l1Opt.click();
  assert.equal(timers.size, 1);
  globalThis.document.hidden = true;
  advanceClock(3000);
  assert.equal(lf1.hidden, false, "页面切后台（document.hidden）时到期兜底守卫不得静默跳题");
  globalThis.document.hidden = false;

  // 模态框 dialog[open] 在 3 秒内打开后又关闭：打开瞬间（dialog.showModal 同步触发 focusin）即须立即取消计时，
  // 关闭回到问答卡后不会按原剩余时间突跳，且不泄漏 document focusin 监听器
  l1Picked = false;
  elicitationMod.syncQuestionOptionState(l1Opt, false);
  l1Opt.click();
  assert.equal(timers.size, 1);
  assert.equal((docListeners.get("focusin") || []).length, 1);
  advanceClock(1000);
  const prevDocQuerySelector = globalThis.document.querySelector;
  globalThis.document.querySelector = sel => (sel === "dialog[open]" ? { open: true } : null);
  globalThis.document.dispatch("focusin", { type: "focusin" });
  assert.equal(timers.size, 0, "打开 dialog[open] 瞬间必须立即取消自动跳题计时");
  assert.equal((docListeners.get("focusin") || []).length, 0, "取消计时后必须立即解绑临时 document focusin 监听器");
  advanceClock(1600);
  globalThis.document.querySelector = prevDocQuerySelector; // t=2.6s 关闭弹窗回到问答卡
  advanceClock(2000);
  assert.equal(lf1.hidden, false, "3 秒内开关模态框回到问答卡后不得残留跳题");

  // 显式取消接口：cancelQuestionAutoAdvance / cancelAllQuestionAutoAdvance
  l1Picked = false;
  elicitationMod.syncQuestionOptionState(l1Opt, false);
  l1Opt.click();
  assert.equal(timers.size, 1);
  assert.equal(deckModule.cancelQuestionAutoAdvance(root), true);
  assert.equal(timers.size, 0, "cancelQuestionAutoAdvance 须立即清理指定面板计时器");
  l1Picked = false;
  elicitationMod.syncQuestionOptionState(l1Opt, false);
  l1Opt.click();
  assert.equal(timers.size, 1);
  assert.equal(deckModule.cancelAllQuestionAutoAdvance(), true);
  assert.equal(timers.size, 0, "cancelAllQuestionAutoAdvance 须立即清理全部活跃面板计时器");

  // 9) resetApprovalPanelState 清理未到期计时器与临时监听器，防止卸载后泄漏
  l1Picked = false;
  elicitationMod.syncQuestionOptionState(l1Opt, false);
  l1Opt.click();
  assert.equal(timers.size, 1);
  deckModule.resetApprovalPanelState(root, { dispose: true });
  assert.equal(timers.size, 0, "销毁/重置审批面板必须清理待执行的自动跳题计时器");
  assert.equal((docListeners.get("focusin") || []).length, 0, "销毁/重置审批面板后不得残留临时 document 监听器");
}

test("问答与审核重构：多题问答点击当前题选项后从最后一次点击起 3 秒自动进入下一题，覆盖重置/取消/防误跳边界", async () => {
  await withAutoAdvanceDeckEnv(async env => {
    const root = verifyAutoAdvanceCoreFlows(env);
    await verifyAutoAdvanceAsyncAndVisibilityGuards(env, root);
  });
});

async function verifyImplicitFileRefDomainAndMarkdown() {
  // 1) 静态域名过滤：拦截省略 http(s):// 的公网域名、www.*、localhost、IPv4 与带端口 host，放行合法相对/绝对/反向包目录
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
  // 含字面 % / %20 的路径在 decode: false 下保持幂等，不抛 URIError 或二次解码错位
  const literalPct = localFileReference("docs/100%25.md", false);
  assert.equal(literalPct?.path, "docs/100%.md");
  assert.equal(localFileReference(literalPct.path, true, true, { decode: false })?.path, "docs/100%.md");
  const literalPct20 = localFileReference("docs/a%2520b.md", false);
  assert.equal(literalPct20?.path, "docs/a%20b.md");
  assert.equal(localFileReference(literalPct20.path, true, true, { decode: false })?.path, "docs/a%20b.md");

  // 2) Markdown 渲染器：无协议域名保持原样；开启 verifyImplicitFileRefs 时按缓存状态输出 pending / link / 原文本
  const hooks = [];
  const { createMarkdownRenderer } = await import("../../assets/harness/markdown-renderer.js");
  const fixture = createMarkdownRenderer({
    marked,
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
    resolveImplicitFileRef: path => verdicts.get(path) ?? null,
  });
  assert.match(
    verifiedHtml,
    /class="local-file-reference message-file-reference message-file-reference--implicit message-file-reference--code"[^>]*data-local-file-path="src\/exists\.ts" data-local-file-line="9"[^>]*><span class="message-file-label">src\/exists\.ts:9<\/span>/,
    "已存在缓存直接一步渲染隐式文件链接并保留原完整路径文本与代码样式",
  );
  assert.match(verifiedHtml, /<code>src\/missing\.ts<\/code>/, "已知不存在的行内代码恢复普通 code");
  assert.match(
    verifiedHtml,
    /<code class="pending-file-reference" data-pending-file-path="src\/pending\.ts" data-pending-file-line="5">src\/pending\.ts#L5<\/code>/,
  );
  assert.match(verifiedHtml, /<span class="pending-file-reference" data-pending-file-path="path\/to\/pending\.md">path\/to\/pending\.md<\/span>/);
  assert.match(verifiedHtml, /data-local-file-path="src\/explicit\.ts"[^>]*><span class="message-file-label">显式<\/span>/, "显式 Markdown 本地链接仍直接渲染");
  // 纯文本行号范围 #L12-L20 完整纳入单个候选节点，不被拆碎成 #L12 + -L20
  const rangeHtml = fixture.markdown("查看 src/app.ts#L12-L20 详情", [], {
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => null,
  });
  assert.match(
    rangeHtml,
    /<span class="pending-file-reference" data-pending-file-path="src\/app\.ts" data-pending-file-line="12">src\/app\.ts#L12-L20<\/span>/,
  );

  // DOMPurify hook 校验 data-pending-file-path / data-pending-file-line 合法性（含字面 % 文件名不误剥离）
  const attrHook = hooks.find(([name]) => name === "uponSanitizeAttribute")?.[1];
  assert.equal(typeof attrHook, "function");
  const okPathAttr = { attrName: "data-pending-file-path", attrValue: "E:/repo/a.ts", keepAttr: true };
  attrHook({}, okPathAttr);
  assert.equal(okPathAttr.keepAttr, true);
  const okPercentAttr = { attrName: "data-pending-file-path", attrValue: "docs/100%.md", keepAttr: true };
  attrHook({}, okPercentAttr);
  assert.equal(okPercentAttr.keepAttr, true, "已解码含字面 % 的路径不得被 DOMPurify 二次解码剥离");
  const badPathAttr = { attrName: "data-pending-file-path", attrValue: "javascript:alert(1)", keepAttr: true };
  attrHook({}, badPathAttr);
  assert.equal(badPathAttr.keepAttr, false);
  const badLineAttr = { attrName: "data-pending-file-line", attrValue: "0abc", keepAttr: true };
  attrHook({}, badLineAttr);
  assert.equal(badLineAttr.keepAttr, false);
}

async function verifyWorkspacePathsExistBatchProbing() {
  // 3) 批量探测合并、64 条分片、失败不写负缓存、切会话/断连失效保护
  const apiCalls = [];
  let ownerActive = true;
  let apiMode = "ok";
  let pendingResolve = null;
  await withHarnessMocks(
    mockModules(["platform", "workspacePreview", "notice", "openIn", "model", "quotesSelection", "relatedState"], {
      clipboard: { copyText: noop },
      popup: { cancelPendingPopup: () => false, openDeferredPopup: () => noop },
      paneRegistry: { readMainSessionState: () => ({ creating: false, selectedId: "t-1", thread: null }) },
      coreState: { session: { capabilities: { workspacePathsExist: true } } },
      api: {
        api: async (path, payload) => {
          apiCalls.push({ path, payload });
          if (apiMode === "fail") throw new Error("network");
          if (apiMode === "defer")
            return new Promise(resolve => {
              pendingResolve = resolve;
            });
          const results = {};
          for (const item of payload.paths) results[item] = item.startsWith("src/ok");
          return { ok: true, results };
        },
      },
      capabilities: { privateInputScope: () => "d1" },
    }),
    async loader => {
      const localMod = await loader.importModule("features/local-files.js");
      // 同一微任务发起两次探测自动合并成单次 POST /api/workspace/paths-exist
      const [r1, r2] = await Promise.all([
        localMod.probeWorkspacePathsExist({
          ownerKey: "owner-1",
          threadId: "t-1",
          paths: ["src/ok-1.ts", "fake/nope.md"],
          owns: () => ownerActive,
        }),
        localMod.probeWorkspacePathsExist({
          ownerKey: "owner-1",
          threadId: "t-1",
          paths: ["src/ok-1.ts", "src/ok-2.ts"],
          owns: () => ownerActive,
        }),
      ]);
      assert.equal(apiCalls.length, 1, "同帧多条消息的候选路径应合并为一次批量请求");
      assert.equal(apiCalls[0].path, "/api/workspace/paths-exist");
      assert.equal(apiCalls[0].payload.pathBase, "cwd");
      assert.deepEqual([...apiCalls[0].payload.paths].sort(), ["fake/nope.md", "src/ok-1.ts", "src/ok-2.ts"]);
      assert.equal(r1.get("src/ok-1.ts"), true);
      assert.equal(r1.get("fake/nope.md"), false);
      assert.equal(r2.get("src/ok-2.ts"), true);
      // 命中缓存不再发请求
      const rCached = await localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1",
        threadId: "t-1",
        paths: ["src/ok-1.ts"],
        owns: () => ownerActive,
      });
      assert.equal(apiCalls.length, 1);
      assert.equal(rCached.get("src/ok-1.ts"), true);
      // 超过 64 项自动拆批
      const bulk = Array.from({ length: 70 }, (_, idx) => `src/ok-${idx + 10}.ts`);
      const rBulk = await localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1",
        threadId: "t-1",
        paths: bulk,
        owns: () => ownerActive,
      });
      assert.equal(apiCalls.length, 3, "70 条路径应拆分为 64 + 6 两次批量请求");
      assert.equal(apiCalls[1].payload.paths.length, 64);
      assert.equal(apiCalls[2].payload.paths.length, 6);
      assert.equal(rBulk.size, 70);
      // 失败不写入负缓存
      apiMode = "fail";
      const rFail = await localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1",
        threadId: "t-1",
        paths: ["src/ok-retry.ts"],
        owns: () => ownerActive,
      });
      assert.equal(rFail.size, 0);
      assert.equal(localMod.peekVerifiedFilePath("owner-1", "src/ok-retry.ts"), null, "请求失败不得写入负缓存");
      // 断连/清空缓存时使在途回调失效；且同轮 invalidate 后新批次不得被旧微任务枪毙、旧在途返回不得误删新 inFlight
      apiMode = "defer";
      const inFlight = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1",
        threadId: "t-1",
        paths: ["src/ok-late.ts"],
        owns: () => ownerActive,
      });
      await Promise.resolve();
      localMod.invalidateFileMenuCapabilities();
      const deferredOldResolve = pendingResolve;
      apiMode = "ok";
      // 同轮先排队旧 batch -> invalidate -> 立刻排队新 batch（验证旧微任务不枪毙新 batch）
      const oldSameTick = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1",
        threadId: "t-1",
        paths: ["src/ok-oldtick.ts"],
        owns: () => ownerActive,
      });
      localMod.invalidateFileMenuCapabilities();
      const newSameTick = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1",
        threadId: "t-1",
        paths: ["src/ok-newtick.ts", "src/ok-late.ts"],
        owns: () => ownerActive,
      });
      // 旧在途晚返回，绝不污染缓存或误删新批次
      deferredOldResolve?.({ ok: true, results: { "src/ok-late.ts": false } });
      const [rLate, rOldTick, rNewTick] = await Promise.all([inFlight, oldSameTick, newSameTick]);
      assert.equal(rLate.size, 0);
      assert.equal(rOldTick.size, 0);
      assert.equal(rNewTick.get("src/ok-newtick.ts"), true, "同轮 invalidate 后新批次不得被旧微任务枪毙");
      assert.equal(rNewTick.get("src/ok-late.ts"), true, "旧在途返回不得覆盖或误删新批次结果");
      // 同 ownerKey 双面板并发：包括“已 flush 在途 await 期间后到面板命中 inFlight，随后先发面板关闭”的跨微任务竞态
      let paneAActive = true;
      let paneBActive = true;
      const [rPaneA, rPaneB] = await Promise.all([
        localMod.probeWorkspacePathsExist({
          ownerKey: "owner-shared",
          threadId: "t-shared",
          paths: ["src/ok-shared-a.ts"],
          owns: () => paneAActive,
        }),
        localMod.probeWorkspacePathsExist({
          ownerKey: "owner-shared",
          threadId: "t-shared",
          paths: ["src/ok-shared-b.ts"],
          owns: () => paneBActive,
        }),
        Promise.resolve().then(() => {
          paneAActive = false;
        }),
      ]);
      assert.equal(rPaneB.get("src/ok-shared-b.ts"), true, "同 ownerKey 另一面板仍活跃时不得因关闭方连坐取消");
      assert.equal(rPaneA.get("src/ok-shared-a.ts"), true);
      apiMode = "defer";
      let crossTickA = true;
      let crossTickB = true;
      const crossP1 = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-cross-tick",
        threadId: "t-cross",
        paths: ["src/ok-cross.ts"],
        owns: () => crossTickA,
      });
      await Promise.resolve(); // batch1 已出队并正在 await api(...)
      const crossP2 = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-cross-tick",
        threadId: "t-cross",
        paths: ["src/ok-cross.ts"],
        owns: () => crossTickB,
      });
      crossTickA = false; // 先发面板关闭，后到面板仍活跃
      pendingResolve?.({ ok: true, results: { "src/ok-cross.ts": true } });
      const [rCross1, rCross2] = await Promise.all([crossP1, crossP2]);
      assert.equal(rCross2.get("src/ok-cross.ts"), true, "跨微任务命中 inFlight 后原面板关闭不得连坐后到活跃面板");
      assert.equal(rCross1.get("src/ok-cross.ts"), true);
      apiMode = "ok";
      // UTF-8 超 16 KiB 单路径直接判 false 不污染同批，且超 192 KiB 自动按字节预算分批
      const hugeUtf8Path = `docs/${"汉".repeat(6000)}.md`;
      const rHuge = await localMod.probeWorkspacePathsExist({
        ownerKey: "owner-utf8",
        threadId: "t-utf8",
        paths: [hugeUtf8Path, "src/ok-utf8.ts"],
        owns: () => true,
      });
      assert.equal(rHuge.get(hugeUtf8Path), false, "超过 16 KiB UTF-8 字节上限的单路径直接判 false 不发往后端");
      assert.equal(rHuge.get("src/ok-utf8.ts"), true);
    },
  );
}

async function verifySettlePendingFileReferenceAndExports() {
  // 4) settlePendingFileReference 原位升级与剥离还原
  const makePendingEl = (tag, attrs = {}, text = "") => {
    const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      dataset: {
        ...(attrs["data-pending-file-path"] ? { pendingFilePath: attrs["data-pending-file-path"] } : {}),
        ...(attrs["data-pending-file-line"] ? { pendingFileLine: attrs["data-pending-file-line"] } : {}),
      },
      textContent: text,
      children: [],
      events: new Map(),
      replacedWith: null,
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
      removeAttribute: k => {
        attrMap.delete(k);
        if (k === "data-pending-file-path") delete el.dataset.pendingFilePath;
        if (k === "data-pending-file-line") delete el.dataset.pendingFileLine;
      },
      prepend(child) {
        this.children.unshift(child);
      },
      append(...items) {
        this.children.push(...items);
      },
      addEventListener(name, fn) {
        this.events.set(name, fn);
      },
      replaceWith(next) {
        this.replacedWith = next;
        this.isConnected = false;
      },
    };
    return el;
  };
  await withHarnessMocks(
    mockModules(["popup"], { icons: { icon: name => ({ icon: name }) } }),
    async loader => {
      const { settlePendingFileReference } = await loader.importModule("markdown.js");
      const codeExist = makePendingEl(
        "code",
        { class: "pending-file-reference", "data-pending-file-path": "src/app.ts", "data-pending-file-line": "18" },
        "src/app.ts:18",
      );
      assert.equal(settlePendingFileReference(codeExist, true, { openFile() {} }), true);
      assert.equal(codeExist.replacedWith?.tagName, "A");
      assert.equal(codeExist.replacedWith?.dataset.localFilePath, "src/app.ts");
      assert.equal(codeExist.replacedWith?.dataset.localFileLine, "18");
      assert.equal(codeExist.replacedWith?.children[0]?.icon, "document");
      assert.equal(
        codeExist.replacedWith?.children[1]?.textContent,
        "src/app.ts:18",
        "隐式代码路径升级为链接时保留原完整路径文本不缩短为基名，避免 2 行坍缩成 1 行",
      );
      assert.equal(codeExist.replacedWith?.classList.contains("message-file-reference--implicit"), true);
      assert.equal(codeExist.replacedWith?.classList.contains("message-file-reference--code"), true);

      const spanExist = makePendingEl(
        "span",
        { class: "pending-file-reference", "data-pending-file-path": "crates/elves-harness/src/lib.rs" },
        "crates/elves-harness/src/lib.rs",
      );
      assert.equal(settlePendingFileReference(spanExist, true, { openFile() {} }), true);
      assert.equal(spanExist.replacedWith?.children[1]?.textContent, "crates/elves-harness/src/lib.rs", "隐式纯文本路径升级为链接时保留原完整路径文本");
      assert.equal(spanExist.replacedWith?.classList.contains("message-file-reference--implicit"), true);
      assert.equal(spanExist.replacedWith?.classList.contains("message-file-reference--code"), false);

      const codeMissing = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "path/to/nope.md" }, "path/to/nope.md");
      assert.equal(settlePendingFileReference(codeMissing, false, {}), true);
      assert.equal(codeMissing.replacedWith, null, "不存在的行内代码原位保留 code 标签");
      assert.equal(codeMissing.hasAttribute("data-pending-file-path"), false);
      assert.equal(codeMissing.classList.length, 0);

      const spanMissing = makePendingEl("span", { class: "pending-file-reference", "data-pending-file-path": "path/to/nope.md" }, "path/to/nope.md");
      assert.equal(settlePendingFileReference(spanMissing, false, {}), true);
      assert.equal(spanMissing.replacedWith?.nodeType, 3, "不存在的纯文本候选解包回纯文本节点");
      assert.equal(spanMissing.replacedWith?.textContent, "path/to/nope.md");
      const blankPending = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "src/blank.ts" }, "   ");
      assert.equal(settlePendingFileReference(blankPending, true, { openFile() {} }), true);
      assert.equal(blankPending.replacedWith?.children[1]?.textContent, "blank.ts", "纯空白待定节点升级时回退为文件名，与 fileLink 保持一致");
      // allowDetached 支持尚未挂载 document 但存在 parentNode 的同步缓存命中节点直接定态，且含字面 % 文件正常升级
      const detachedPct = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "docs/100%.md" }, "docs/100%25.md");
      detachedPct.isConnected = false;
      detachedPct.parentNode = {};
      assert.equal(settlePendingFileReference(detachedPct, true, { openFile() {}, allowDetached: true }), true);
      assert.equal(detachedPct.replacedWith?.dataset.localFilePath, "docs/100%.md");
    },
    {
      globals: {
        document: {
          createElement: tag => makePendingEl(tag),
          createTextNode: value => ({ nodeType: 3, textContent: value }),
          addEventListener: noop,
          removeEventListener: noop,
          querySelectorAll: () => [],
        },
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
      },
    },
  );

  // 5) 核对 media.js 导出入口与 channels.js paths-exist 超时余量
  await withHarnessMocks(
    mockModules([], { dom: miniDomOverrides() }),
    async loader => {
      const mediaMod = await loader.importModule("features/messages/media.js");
      assert.equal(typeof mediaMod.resolvePendingFileReferencesInRoot, "function", "media.js 须导出 resolvePendingFileReferencesInRoot 供消息区与审批卡补探");
      assert.equal(typeof mediaMod.setMarkdown, "function");
    },
    { globals: localPage() },
  );
  const { WORKSPACE_READ_ENDPOINT_BY_PATH } = await import("../../assets/harness/channels.js");
  assert.equal(
    WORKSPACE_READ_ENDPOINT_BY_PATH.get("/api/workspace/paths-exist")?.timeoutMs,
    20000,
    "paths-exist 网页超时须较服务端 15s 保留 5s 余量，避免抢先触发传输层超时熔断",
  );
}

test("隐式文件引用：域名与 Markdown 中的路径识别", verifyImplicitFileRefDomainAndMarkdown);
test("隐式文件引用：批量校验工作区路径是否存在", verifyWorkspacePathsExistBatchProbing);
test("隐式文件引用：待确认引用原位更新", verifySettlePendingFileReferenceAndExports);

const makeScroller = ({ clientHeight = 600, contentHeight = 1000, scrollTop = 400 } = {}) => {
  let content = contentHeight;
  let buffer = 0;
  let top = scrollTop;
  const props = new Map();
  const classes = new Set();
  return {
    isConnected: true,
    clientHeight,
    classList: {
      contains: name => classes.has(name),
      add: name => classes.add(name),
      remove: name => classes.delete(name),
    },
    style: {
      setProperty(name, value) {
        props.set(name, value);
        if (name === "--messages-shrink-buffer") buffer = Number.parseFloat(value) || 0;
      },
      removeProperty(name) {
        props.delete(name);
        if (name === "--messages-shrink-buffer") buffer = 0;
      },
      getPropertyValue(name) {
        return props.get(name) || "";
      },
    },
    setContentHeight(next) {
      content = next;
      const maxTop = Math.max(0, content + buffer - clientHeight);
      if (top > maxTop) top = maxTop;
    },
    get scrollHeight() {
      return Math.max(clientHeight, content + buffer);
    },
    get scrollTop() {
      return top;
    },
    set scrollTop(value) {
      const maxTop = Math.max(0, content + buffer - clientHeight);
      top = Math.max(0, Math.min(maxTop, value));
    },
  };
};

test("滚动收缩缓冲：贴底收缩保位，增长消费后再次收缩并上滑裁减", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange, decayScrollShrinkBufferOnUserScroll } = await import(
      "../../assets/harness/markdown.js"
    );
    // 1) 贴底流式/异步内容从 2 行缩成 1 行（-28px）：缓冲吸收 28px，scrollTop 保持 400px 零跳动
    const scroller = makeScroller();
    const base1 = noteScrollShrinkBaseline(scroller);
    scroller.setContentHeight(972);
    settleScrollAfterContentChange(scroller, base1, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(scroller), 28);
    assert.equal(scroller.style.getPropertyValue("--messages-shrink-buffer"), "28px");
    assert.equal(scroller.scrollTop, 400, "局部收缩被底部缓冲吸收后，贴底 scrollTop 不得下沉跳动");

    // 2) 后续内容再增长 +28px：优先单向消费缓冲回 0px，scrollTop 依然 400px 零回跳
    const base2 = noteScrollShrinkBaseline(scroller);
    scroller.setContentHeight(1000);
    settleScrollAfterContentChange(scroller, base2, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(scroller), 0);
    assert.equal(scroller.style.getPropertyValue("--messages-shrink-buffer"), "");
    assert.equal(scroller.scrollTop, 400);

    // 3) 再次收缩 60px 后用户向上滚动 40px：仅无感裁减移出视口底边的 40px，剩 20px，scrollTop 不动
    const base3 = noteScrollShrinkBaseline(scroller);
    scroller.setContentHeight(940);
    settleScrollAfterContentChange(scroller, base3, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(scroller), 60);
    scroller.scrollTop = 360;
    decayScrollShrinkBufferOnUserScroll(scroller);
    assert.equal(getScrollShrinkBufferPx(scroller), 20);
    assert.equal(scroller.scrollTop, 360);
    scroller.scrollTop = 330;
    decayScrollShrinkBufferOnUserScroll(scroller);
    assert.equal(getScrollShrinkBufferPx(scroller), 0);
  });
});

test("滚动收缩缓冲：HiDPI 小数位移向下取整，不反向钳位", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange, decayScrollShrinkBufferOnUserScroll } = await import(
      "../../assets/harness/markdown.js"
    );
    // 3b) HiDPI 小数 scrollTop（359.4）上滑裁减采用向下取整，绝不超裁 1px 引发反向 clamp
    const hidpi = makeScroller();
    const hidpiBase = noteScrollShrinkBaseline(hidpi);
    hidpi.setContentHeight(940);
    settleScrollAfterContentChange(hidpi, hidpiBase, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(hidpi), 60);
    hidpi.scrollTop = 359.4;
    decayScrollShrinkBufferOnUserScroll(hidpi);
    assert.equal(getScrollShrinkBufferPx(hidpi), 20, "distanceFromBottom=40.6 时最多裁 40px，剩余 20px 不触发二次 clamp");
    assert.equal(hidpi.scrollTop, 359.4);
  });
});

test("滚动收缩缓冲：短会话收缩不产生滚动条", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange } = await import("../../assets/harness/markdown.js");
    // 4) 短会话（未产生滚动条，scrollTop=0）收缩时不增加底部缓冲，不制造伪滚动条
    const shortScroller = makeScroller({ clientHeight: 600, contentHeight: 320, scrollTop: 0 });
    const shortBase = noteScrollShrinkBaseline(shortScroller);
    shortScroller.setContentHeight(292);
    settleScrollAfterContentChange(shortScroller, shortBase, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(shortScroller), 0);
  });
});

test("滚动收缩缓冲：大幅收缩按视口限制上限，支持主动清零", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange, clearScrollShrinkBuffer } = await import(
      "../../assets/harness/markdown.js"
    );
    // 5) 超过上限（min(35% 视口高, 160px)）受帽约束，clearScrollShrinkBuffer 彻底清零
    const capped = makeScroller({ clientHeight: 600, contentHeight: 1400, scrollTop: 800 });
    const capBase = noteScrollShrinkBaseline(capped);
    capped.setContentHeight(900);
    settleScrollAfterContentChange(capped, capBase, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(capped), 160, "600px 视口上限应为 min(210, 160) = 160px");
    clearScrollShrinkBuffer(capped);
    assert.equal(getScrollShrinkBufferPx(capped), 0);
  });
});

test("滚动收缩缓冲：恢复原位置仍抑制中间钳位产生的异步滚动", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { createWidthScrollAnchor, withStableMessageLayout } = await import("../../assets/harness/markdown.js");
    // 6) withStableMessageLayout 吸收收缩恢复到原 scrollTop（beforeTop === afterTop）时，
    //    必须经 { force: true } 强制武装 widthAnchor.suppressScroll，防止浏览器中间 clamp 排队的异步 scroll 泄漏
    const clampScroller = makeScroller();
    const anchor = createWidthScrollAnchor({ getRoot: () => clampScroller, isFollowing: () => true });
    let onScrollCalls = 0;
    withStableMessageLayout(
      clampScroller,
      () => {
        clampScroller.setContentHeight(972);
      },
      {
        follow: true,
        onScrollChange: (node, beforeTop, meta) => {
          onScrollCalls++;
          anchor.noteProgrammaticScroll(node, beforeTop, meta);
        },
      },
    );
    assert.equal(clampScroller.scrollTop, 400);
    assert.equal(onScrollCalls, 1, "即使恢复后 scrollTop 回到 400，仍须通知 onScrollChange 武装抑制窗口");
    assert.equal(anchor.consumeProgrammaticScroll(clampScroller), true, "随后到达的异步 scroll 事件必须被 widthAnchor.consumeProgrammaticScroll 吸收");
    anchor.dispose();
  });
});

test("滚动收缩缓冲：手动切换布局禁用吸收时清空已有缓冲", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange, withStableMessageLayout } = await import(
      "../../assets/harness/markdown.js"
    );
    // 7) allowShrinkAbsorb: false（如 Mermaid 手动切换源码/图表）不吸收并立即清零此前已累积的底部缓冲
    const noAbsorb = makeScroller();
    const preMermaidBase = noteScrollShrinkBaseline(noAbsorb);
    noAbsorb.setContentHeight(920);
    settleScrollAfterContentChange(noAbsorb, preMermaidBase, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(noAbsorb), 80, "前置状态应已累积 80px 缓冲");
    let manualNotified = false;
    withStableMessageLayout(
      noAbsorb,
      () => {
        noAbsorb.setContentHeight(840);
      },
      {
        follow: true,
        allowShrinkAbsorb: false,
        onScrollChange: (_node, _beforeTop, meta) => {
          manualNotified = !!meta?.force;
        },
      },
    );
    assert.equal(getScrollShrinkBufferPx(noAbsorb), 0, "allowShrinkAbsorb: false 必须立即清零此前已累积的底部缓冲");
    assert.equal(manualNotified, true, "清零缓冲与回缩定位必须通知 onScrollChange({ force: true })");
  });
});

test("滚动收缩缓冲：内容缩至视口以内时不留幽灵滚动条", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange } = await import("../../assets/harness/markdown.js");
    // 8) 已有缓冲时内容大幅回缩至整段小于视口（CSSOM 钳位 scrollHeight === clientHeight）：
    //    立即清零旧缓冲且不继续抬升，绝不制造幽灵滚动条
    const collapsedShort = makeScroller({ clientHeight: 500, contentHeight: 520, scrollTop: 20 });
    noteScrollShrinkBaseline(collapsedShort);
    collapsedShort.setContentHeight(420);
    // 人为模拟此前已有 100px 缓冲且贴底（520 + 100 = 620, scrollTop = 120）
    const preShort = makeScroller({ clientHeight: 500, contentHeight: 620, scrollTop: 120 });
    const pBase1 = noteScrollShrinkBaseline(preShort);
    preShort.setContentHeight(520);
    settleScrollAfterContentChange(preShort, pBase1, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(preShort), 100);
    const pBase2 = noteScrollShrinkBaseline(preShort);
    preShort.setContentHeight(350);
    settleScrollAfterContentChange(preShort, pBase2, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(preShort), 0, "内容 + 现有缓冲已不满视口时必须清零缓冲，不得反向抬升出幽灵滚动条");
    assert.equal(preShort.scrollHeight, 500);
    assert.equal(preShort.scrollTop, 0);
    assert.equal(getScrollShrinkBufferPx(collapsedShort), 0);

    // 8b) 已有缓冲且二次回缩至 afterContentHeight <= clientHeight < afterContentHeight + currentBuffer：
    //     即使 CSSOM 未钳位 scrollHeight（530 > 500），真实内容（450）已短于视口（500），也必须立即清零缓冲
    const midShort = makeScroller({ clientHeight: 500, contentHeight: 600, scrollTop: 100 });
    const mBase1 = noteScrollShrinkBaseline(midShort);
    midShort.setContentHeight(520);
    settleScrollAfterContentChange(midShort, mBase1, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(midShort), 80);
    const mBase2 = noteScrollShrinkBaseline(midShort);
    midShort.setContentHeight(450);
    settleScrollAfterContentChange(midShort, mBase2, { follow: true, allowAbsorb: true });
    assert.equal(getScrollShrinkBufferPx(midShort), 0, "afterContentHeight(450) <= clientHeight(500) 时必须立即清零既有 80px 缓冲");
    assert.equal(midShort.scrollHeight, 500);
    assert.equal(midShort.scrollTop, 0);
  });
});

test("Markdown：侧边面板独立接收重绘回调并支持渲染器预热等待", async () => {
  await withMarkdownScrollGlobals(async () => {
    await withHarnessMocks(mockModules(["diagnostics"]), async loader => {
      const paneRegistry = await loader.importModule("core/pane-registry.js");
      const refreshed = [];
      const sidePane = { id: "side-md", disposed: false, handleMarkdownRefresh: fn => refreshed.push(fn) };
      const refreshCb = () => {};
      paneRegistry.registerConversationPane(sidePane);
      try {
        paneRegistry.notifySidePanesMarkdownRefresh(refreshCb);
        assert.deepEqual(refreshed, [refreshCb], "notifySidePanesMarkdownRefresh 须将分容器重绘回调分发给已注册侧边面板");
      } finally {
        paneRegistry.unregisterConversationPane(sidePane);
      }
    });
    const markdownMod = await import("../../assets/harness/markdown.js");
    assert.equal(typeof markdownMod.warmMarkdownRenderer, "function", "markdown.js 须导出 warmMarkdownRenderer 供进入工作区后并行预热");
    assert.equal(typeof markdownMod.waitForMarkdownRenderer, "function", "markdown.js 须导出带短超时兜底的 waitForMarkdownRenderer");
    await markdownMod.waitForMarkdownRenderer(5);
  });
});

async function verifyToolOutputDelegatedWheelScroll() {
  // 2) 展开态工具/思考输出（tool-output.js + ui/scroll-follow.js WeakMap 面板级委托）：滚轮上滚立即停止自动贴底、无常驻 ResizeObserver、零位移不写 scrollTop
  await withHarnessMocks(
    mockModules(["media"], {
      button: { createButton: () => makeMiniEl("button") },
      clipboard: { copyText: noop },
      dom: { button: makeMiniBtn, element: makeMiniEl },
      icons: { icon: makeMiniIcon, promptOptimizationIcon: makeMiniIcon },
      streamPacer: { syncStreamText: (_k, t, opts) => ({ text: t, streaming: Boolean(opts?.running) }) },
    }),
    async loader => {
      const [scrollFollowMod, toolOutputMod] = await loadModules(loader, ["scrollFollow", "toolOutput"]);
      const containerListeners = new Map();
      let outTop = 400;
      let outHeight = 1000;
      let outClientHeight = 600;
      let outConnected = true;
      let outWrites = 0;
      const fakeOutput = {
        get isConnected() {
          return outConnected;
        },
        get clientHeight() {
          return outClientHeight;
        },
        get scrollHeight() {
          return outHeight;
        },
        get scrollTop() {
          return outTop;
        },
        set scrollTop(v) {
          outWrites += 1;
          outTop = Math.max(0, Math.min(Math.max(0, outHeight - outClientHeight), v));
        },
        matches: sel => sel.includes(".tool-output"),
        closest: sel => (sel.includes(".tool-output") ? fakeOutput : null),
        parentElement: null,
      };
      let pendingHeightMutation = null;
      let currentResultText = "";
      const fakeResult = {
        get textContent() {
          return currentResultText;
        },
        set textContent(v) {
          currentResultText = v;
          if (typeof pendingHeightMutation === "function") {
            const fn = pendingHeightMutation;
            pendingHeightMutation = null;
            fn();
          }
        },
      };
      const fakeBody = {
        _toolOutputState: {
          type: "commandExecution",
          cmd: "echo test",
          cut: false,
          output: fakeOutput,
          result: fakeResult,
          titleLabel: makeMiniEl("span"),
          copy: makeMiniEl("button"),
          shown: 20_000,
          fullText: "",
          more: { hidden: true },
          bgSummaryEl: null,
        },
        remove: noop,
      };
      const fakeDetails = { open: true, querySelector: sel => (sel === ":scope > .tool-body" ? fakeBody : null) };
      let chunkSeq = 0;
      const streamCommandChunk = mutate => {
        chunkSeq += 1;
        pendingHeightMutation = mutate;
        toolOutputMod.renderToolOutput(
          fakeDetails,
          { type: "commandExecution", command: "echo test", aggregatedOutput: `chunk-${chunkSeq}` },
          { streaming: true },
        );
      };
      const fakeContainer = {
        contains: node => node === fakeOutput,
        querySelectorAll: () => [fakeOutput],
        addEventListener(type, fn) {
          if (!containerListeners.has(type)) containerListeners.set(type, []);
          containerListeners.get(type).push(fn);
        },
        emit(type, evt = {}) {
          for (const fn of containerListeners.get(type) || []) fn(evt);
        },
      };
      const delegated = scrollFollowMod.attachDelegatedScrollFollow(fakeContainer, {
        selector: ".tool-output, .turn-plan",
        defaultThresholdPx: 8,
      });
      // 首次流式更新正常贴底跟随
      streamCommandChunk(() => {
        outHeight = 1040;
      });
      assert.equal(outTop, 440);
      // 鼠标滚轮向上滚动（通过面板级委托捕获，即使还没移动到 >24px），立即退出贴底跟随
      fakeContainer.emit("wheel", {
        target: fakeOutput,
        deltaY: -40,
        deltaX: 0,
        ctrlKey: false,
        metaKey: false,
        defaultPrevented: false,
      });
      outTop = 428; // 仅上移 12px（仍在旧 <= 24px 阈值内）
      outWrites = 0;
      streamCommandChunk(() => {
        outHeight = 1120;
      });
      assert.equal(outTop, 428, "滚轮上滚 12px 后流式更新不得拉回底部");
      assert.equal(outWrites, 0, "非贴底态且 scrollTop 未漂移时不得冗余写回 scrollTop 打断平滑滚动");
      // 节点脱离 DOM（如外层工作分组收起）期间流式更新不得清零保存的 lastTop，重新挂载后应精确恢复阅读位置
      outTop = 300;
      fakeContainer.emit("scroll", { target: fakeOutput });
      outConnected = false;
      outTop = 0;
      outClientHeight = 0;
      streamCommandChunk(() => {
        outHeight = 1180;
      });
      outConnected = true;
      outClientHeight = 600;
      toolOutputMod.restoreOutputScrollPosition(fakeOutput, { streaming: true });
      assert.equal(outTop, 300, "非跟随态脱离 DOM 后重新挂载必须恢复用户原阅读位置，不得卡顶");
      // 滚轮向下滚回真实底部（<= 8px）后恢复跟随
      outTop = 576; // 距离 580 仅 4px
      fakeContainer.emit("scroll", { target: fakeOutput });
      streamCommandChunk(() => {
        outHeight = 1200;
      });
      assert.equal(outTop, 600, "滚回底部后应恢复流式贴底跟随");
      // 贴底态脱离 DOM（浏览器清零 scrollTop），在仍未挂载时调用 restoreOutputScrollPosition 登记 needsRestore，
      // 挂载复显后通过面板级 restoreTrackedScrollersIn 立即恢复贴底
      outConnected = false;
      outTop = 0;
      outClientHeight = 0;
      streamCommandChunk(() => {
        outHeight = 1260;
      });
      toolOutputMod.restoreOutputScrollPosition(fakeOutput, { streaming: true });
      outConnected = true;
      outClientHeight = 600;
      assert.equal(scrollFollowMod.restoreTrackedScrollersIn(fakeContainer, ".tool-output, .turn-plan"), 1);
      assert.equal(outTop, 660, "贴底态离屏后由面板级 restoreTrackedScrollersIn 立即恢复底部跟随");
      // 流式期内容高度收缩引发浏览器同步 clamp 时，异步 scroll 不得误判为 scrollingUp 关闭跟随
      streamCommandChunk(() => {
        outHeight = 1160;
        outTop = 560; // 模拟浏览器同步 clamp 到新 maxTop=560
      });
      fakeContainer.emit("scroll", { target: fakeOutput });
      streamCommandChunk(() => {
        outHeight = 1240;
      });
      assert.equal(outTop, 640, "流式收缩 clamp 后仍须保持贴底跟随，不得被异步 scroll 误判为上滚");
      // 容器变窄折行导致 scrollHeight 突增 >24px（用户未上滚）时，流式更新仍须保持贴底跟随不卡死
      outHeight = 1320; // 模拟窗口变窄换行 +80px，outTop 仍在 640（距底 80 > 24）
      streamCommandChunk(() => {
        outHeight = 1360;
      });
      assert.equal(outTop, 760, "宽度变窄折行增高 >24px 后仍须保持流式贴底跟随");
      delegated.dispose();
    },
  );
}

async function verifyPaneVisibilityAndComposerScroll() {
  // 3) 通用自动跟底滚动原语（ui/scroll-follow.js）与架构收敛行为（pane-registry 可见性广播 + WeakMap 子滚动委托）
  await withHarnessMocks(mockModules(["diagnostics"]), async loader => {
    const paneRegistry = await loader.importModule("core/pane-registry.js");
    const visibilityEvents = [];
    const mockMain = {
      id: "main-vis",
      disposed: false,
      setWorkspaceVisible: v => visibilityEvents.push(["main", v]),
    };
    const mockSide = {
      id: "side-vis",
      disposed: false,
      setWorkspaceVisible: v => visibilityEvents.push(["side", v]),
    };
    paneRegistry.registerMainConversationPane(mockMain);
    paneRegistry.registerConversationPane(mockSide);
    try {
      assert.equal(paneRegistry.isWorkspaceVisible(), true);
      paneRegistry.notifyAllPanesWorkspaceVisibility(false);
      assert.equal(paneRegistry.isWorkspaceVisible(), false);
      paneRegistry.notifyAllPanesWorkspaceVisibility(true);
      assert.equal(paneRegistry.isWorkspaceVisible(), true);
      assert.deepEqual(visibilityEvents, [
        ["main", false],
        ["side", false],
        ["main", true],
        ["side", true],
      ]);
    } finally {
      paneRegistry.unregisterMainConversationPane(mockMain);
      paneRegistry.unregisterConversationPane(mockSide);
    }
  });
  // 普通正文区域点击不得误判为滚动条拖动。
  const scrollFollowDirect = await import("../../assets/harness/ui/scroll-follow.js");
  const prevGetComputed = globalThis.getComputedStyle;
  try {
    globalThis.getComputedStyle = el => el._style || { direction: "ltr", overflowY: "auto", overscrollBehaviorY: "auto" };
    const contentArea = { clientWidth: 300, scrollHeight: 800, clientHeight: 400, _style: { direction: "ltr" } };
    assert.equal(
      scrollFollowDirect.isVerticalScrollbarPointerDown(contentArea, { target: contentArea, offsetX: 50, offsetY: 100 }),
      false,
      "普通内容区点击不得误判为滚动条拖动",
    );
  } finally {
    globalThis.getComputedStyle = prevGetComputed;
  }

  // composer.js mountComposerScroll：externalGestureDriver 开启时不向 messages 重复注册 wheel/touch 监听，
  // 且 expand({ recheckFollow: false }) 不误触发主面板 recheckFollowAtBottom
  let recheckCalls = 0;
  const msgListenerTypes = [];
  const formEl = makeMiniEl("form");
  const inputEl = makeMiniEl("div");
  const msgEl = makeMiniEl("div");
  msgEl.addEventListener = type => {
    msgListenerTypes.push(type);
  };
  await withHarnessMocks(
    mockModules([], {
      dom: miniDomOverrides({ $: (sel, root) => (sel === ".composer-input" && root === formEl ? inputEl : null) }),
    }),
    async loader => {
      const paneReg = await loader.importModule("core/pane-registry.js");
      const fakeMain = {
        id: "main-scroll-check",
        mode: "main",
        disposed: false,
        recheckFollowAtBottom: () => {
          recheckCalls += 1;
        },
      };
      paneReg.registerMainConversationPane(fakeMain);
      try {
        const compMod = await loader.importModule("features/composer/composer.js");
        const handle = compMod.mountComposerScroll({
          form: formEl,
          messages: msgEl,
          prompt: makeMiniEl("div"),
          externalGestureDriver: true,
        });
        assert.equal(msgListenerTypes.includes("wheel"), false, "externalGestureDriver 开启时不得向 messages 注册重复 wheel 监听");
        handle.expand({ recheckFollow: false });
        assert.equal(recheckCalls, 0, "expand({ recheckFollow: false }) 切会话展开不得误触发 recheckFollowAtBottom");
        handle.dispose?.();
      } finally {
        paneReg.unregisterMainConversationPane(fakeMain);
      }
    },
    {
      globals: {
        ...localPage({ innerWidth: 1280, innerHeight: 800 }),
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
      },
    },
  );
}

test("流式输出期间手动鼠标滚轮滚动不与自动贴底冲突：上滚立退、无冗余 scrollTop 写回、内层滚动不误退与底边重吸附", async () => {
  await withMarkdownScrollGlobals(async () => {
    const { noteScrollShrinkBaseline, settleScrollAfterContentChange } = await import("../../assets/harness/markdown.js");

    // 1) 同行流式吐字（内容高度未变、无缓冲变化）时，settleScrollAfterContentChange 不重复写入 scrollTop，
    //    避免 60fps 主线程写回打断浏览器合成器线程刚启动的鼠标滚轮平滑滚动动画
    let scrollTopWrites = 0;
    let top = 400;
    const steadyScroller = {
      isConnected: true,
      clientHeight: 600,
      scrollHeight: 1000,
      classList: { contains: () => false },
      style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" },
      get scrollTop() {
        return top;
      },
      set scrollTop(value) {
        scrollTopWrites += 1;
        top = Math.max(0, Math.min(400, value));
      },
    };
    const steadyBase = noteScrollShrinkBaseline(steadyScroller);
    const steadyMutated = settleScrollAfterContentChange(steadyScroller, steadyBase, {
      follow: true,
      allowAbsorb: true,
    });
    assert.equal(steadyMutated, false);
    assert.equal(scrollTopWrites, 0, "同行流式吐字已处于底部且高度未变时不得重复写 scrollTop");

    await verifyToolOutputDelegatedWheelScroll();
    await verifyPaneVisibilityAndComposerScroll();
  });
});

test("OPT-023：问答弹窗三段布局、题干和选项间距", async () => {
  const sheet = loadHarnessCss();
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .approval-card.question-card", "display", "flex"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .approval-card.question-card", "flex-direction", "column"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .approval-card.question-card", "overflow", "hidden"), true);
  assert.equal(sheet.hasDeclaration(".approval-deck-progress.is-single-seg", "max-width", "56px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .question-card .question-field-head", "display", "block", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .question-card .question-field-head", "max-height", "118px", { media: null }), true);
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage .question-card .question-field-head .question-field-title", "display", "inline", { media: null }),
    true,
  );
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .question-card .question-field-scroll", "padding", "2px 9px 8px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .question-options--list", "gap", "2px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .question-option", "padding", "5px 6px 5px 2px", { media: null }), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage .question-option", "border-radius", "8px", { media: null }), true);
  assert.equal(sheet.findRules(/\.async-question-/).length, 0, "问答弹窗已收口为单一组件实现，CSS 中不得残留 .async-question-* 双轨规则");
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage .question-card .question-field", "margin", "0", { media: null }),
    true,
    "统一问答卡片题目容器外边距须归零",
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage .question-card .question-options.question-options--inline-pair>.question-option", "flex", "1 1 0", {
      media: null,
    }),
    true,
    "AGY boolean 双选项横排不得被 flex-shrink:0 挤出边界",
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage .question-card>small.muted", "padding", "0 12px 10px", { media: null }),
    true,
    "只读无权限提示在 padding:0 问答卡内须保留左右与底部留白",
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage .question-actions.question-actions--wrap", "flex-wrap", "wrap", { media: null }),
    true,
    "Codex 异步 unknown 4 按钮态须允许按钮组自动折行防手机端溢出",
  );
  assert.equal(
    sheet.hasDeclaration(".question-other-trigger:disabled", "cursor", "not-allowed", { media: null }),
    true,
    "离线或提交中时折叠自由回答触发行须呈现禁用态",
  );
});
async function mountQuestionDeck(t) {
  const makeNode = (tag, className = "", text = "") =>
    makeBubbleApprovalNode(tag, className, text, {
      scrollTop: 0,
      scrollHeight: 280,
      clientHeight: 160,
      focus() {},
      scrollIntoView() {},
    });

  let nextTimerId = 1;
  const timers = new Map();
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, delay: Number(delay) || 0 });
    return id;
  };
  globalThis.clearTimeout = id => timers.delete(id);
  globalThis.window = {
    innerWidth: 390,
    innerHeight: 730,
    location: { href: "http://127.0.0.1:45223/", origin: "http://127.0.0.1:45223", pathname: "/", search: "" },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  globalThis.document = {
    activeElement: null,
    createElement: tag => makeNode(tag),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    head: makeNode("head"),
    documentElement: makeNode("html"),
    body: makeNode("body"),
  };

  let unmount;
  t.after(() => {
    try {
      unmount?.();
    } finally {
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  });
  const deckModule = await import(new URL("../../assets/harness/features/approval-deck.js", import.meta.url));
  await deckModule.preloadApprovalDeckRenderer();
  const elicitationModule = await import(new URL("../../assets/harness/features/elicitation-form.js", import.meta.url));
  const root = makeNode("div", "approval-area");
  root.setConnected(true);
  unmount = () => deckModule.resetApprovalPanelState(root, { dispose: true });
  return { makeNode, timers, deckModule, elicitationModule, root };
}
test("OPT-023：单题进度不可点击，自由回答可展开并清空", async t => {
  const { makeNode, deckModule, elicitationModule, root } = await mountQuestionDeck(t);
  const singleCard = makeNode("section", "approval-card question-card");
  singleCard.remoteRequestKey = '["t-opt023","single","s1"]';
  singleCard.remoteRequestSignature = "opt023-single";
  const sf1 = makeNode("div", "question-label question-field");
  sf1.append(elicitationModule.createQuestionFieldHead({ text: "单题验证" }));
  const sfOther = elicitationModule.createCollapsibleOtherInput({
    value: "",
    triggerLabel: "输入其他回答…",
    onInput: () => {},
  });
  sf1.append(sfOther.container);
  singleCard.append(sf1);
  deckModule.applyCompactApprovalDeck(root, [singleCard], [{ id: "s1", method: "item/tool/requestUserInput", params: {} }]);
  const singleTrack = singleCard.querySelector(".approval-deck-progress.is-single-seg");
  assert.ok(singleTrack, "单题也必须保留 1 段进度条");
  const singleSegs = singleTrack.querySelectorAll(".approval-deck-progress-seg");
  assert.equal(singleSegs.length, 1);
  assert.equal(singleSegs[0].disabled, true);
  assert.ok(singleCard.querySelector(".approval-deck-top-bar .approval-deck-collapse-btn"), "收起按钮须与单段进度条同行");
  assert.equal(sfOther.container.classList.contains("is-collapsed"), true, "带选项且为空时自由回答默认折叠");
  sfOther.trigger.click();
  assert.equal(sfOther.container.classList.contains("is-collapsed"), false, "点击触发行展开自由回答输入框");
  sfOther.input.value = "手写内容";
  sfOther.input.oninput();
  sfOther.clearBtn.click();
  assert.equal(sfOther.input.value, "", "点击 × 按钮应清空内容");
  assert.equal(sfOther.container.classList.contains("is-collapsed"), true, "点击 × 按钮后应重新收合");
});

test("OPT-023：多题滑动和分段跳转、漏答提示与提交锁", async t => {
  const { makeNode, timers, deckModule, elicitationModule, root } = await mountQuestionDeck(t);
  const multiCard = makeNode("section", "approval-card question-card");
  multiCard.remoteRequestKey = '["t-opt023","multi","m1"]';
  multiCard.remoteRequestSignature = "opt023-multi";
  const makeField = (idx, title) => {
    const f = makeNode("div", "question-label question-field");
    f.append(elicitationModule.createQuestionFieldHead({ tag: "交互方案", text: title }));
    const opts = makeNode("div", "question-options question-options--list");
    let picked = false;
    const opt = elicitationModule.createQuestionOptionRow({
      index: 0,
      label: `选项 ${idx + 1}`,
      onClick: () => {
        picked = !picked;
        elicitationModule.syncQuestionOptionState(opt, picked);
      },
    });
    opts.append(opt);
    f.append(opts);
    return { f, opt };
  };
  const m1 = makeField(0, "第一题超长题干");
  const m2 = makeField(1, "第二题超长题干");
  const m3 = makeField(2, "第三题末题");
  const mFooter = makeNode("div", "question-footer");
  const mStatus = makeNode("p", "question-status muted");
  const mActions = makeNode("div", "approval-actions question-actions");
  const mCancel = makeNode("button", "ui-button ui-button--secondary ui-button--sm", "取消问答");
  const mDecline = makeNode("button", "ui-button ui-button--secondary ui-button--sm", "拒绝回答");
  const mSubmit = makeNode("button", "ui-button ui-button--primary primary ui-button--sm", "提交回答");
  mActions.append(mCancel, mDecline, mSubmit);
  mFooter.append(mStatus, mActions);
  multiCard.append(m1.f, m2.f, m3.f, mFooter);

  const mReq = { id: "m1", method: "item/tool/requestUserInput", params: {} };
  deckModule.applyCompactApprovalDeck(root, [multiCard], [mReq]);
  const segs = multiCard.querySelectorAll(".approval-deck-progress-seg");
  assert.equal(segs.length, 3, "3 题应渲染 3 段可点击进度条");
  assert.equal(multiCard.querySelector(".v2-pause-auto"), null, "底部不得渲染暂停按钮");

  // 勾选第 1 题 -> 启动 3s 倒计时进度条 + 第 1 段即时变绿；滚动选项区立即取消自动跳题并点亮头部阴影
  m1.opt.click();
  assert.equal(timers.size, 1);
  assert.ok(multiCard.querySelector(".approval-step-next-btn.is-auto-advancing .approval-step-auto-bar"), "自动跳题期间下一题按钮底边应显示 3 秒倒计时条");
  assert.equal(segs[0].classList.contains("is-answered"), true, "勾选选项后对应进度条分段应即时标记已作答");
  const scroll1 = m1.f.querySelector(".question-field-scroll");
  assert.ok(scroll1, "选项区须被包裹在独立滚动容器 .question-field-scroll 中");
  scroll1.scrollTop = 24;
  scroll1.dispatchEvent({ type: "scroll", target: scroll1, bubbles: false });
  assert.equal(timers.size, 0, "滚动中间选项区须立即取消 3 秒自动跳题计时");
  assert.equal(m1.f.querySelector(".question-field-head").classList.contains("has-scroll-top"), true, "向下滚动后题干区应浮现顶部边界阴影");
  assert.equal(mFooter.classList.contains("has-scroll-bottom"), true, "未滚到底部时底栏应浮现底部边界阴影");

  // 手势防护：PC 鼠标拖拽、右键与不同 pointerId 不得触发滑屏切题；仅触屏主指针左滑切至第 2 题，且切题后短时拦截合成 click 防误选
  scroll1.dispatchEvent({ type: "pointerdown", target: scroll1, pointerType: "mouse", button: 0, pointerId: 1, clientX: 260, clientY: 100 });
  scroll1.dispatchEvent({ type: "pointerup", target: scroll1, pointerType: "mouse", button: 0, pointerId: 1, clientX: 140, clientY: 100 });
  assert.equal(m1.f.hidden, false, "桌面鼠标横向拖拽不得误触发滑屏切题");
  scroll1.dispatchEvent({ type: "pointerdown", target: scroll1, pointerType: "touch", button: 0, pointerId: 2, clientX: 260, clientY: 100 });
  scroll1.dispatchEvent({ type: "pointerup", target: scroll1, pointerType: "touch", button: 0, pointerId: 3, clientX: 140, clientY: 100 });
  assert.equal(m1.f.hidden, false, "多指触控不同 pointerId 不得误配对触发切题");
  scroll1.dispatchEvent({ type: "pointerup", target: scroll1, pointerType: "touch", button: 0, pointerId: 2, clientX: 160, clientY: 108 });
  assert.equal(m2.f.hidden, false, "选项区触屏向左轻滑 >=56px 应切至第 2 题");
  let syntheticClickPrevented = false;
  scroll1.dispatchEvent({
    type: "click",
    target: m1.opt,
    preventDefault() {
      syntheticClickPrevented = true;
    },
    stopImmediatePropagation() {},
    stopPropagation() {},
  });
  assert.equal(syntheticClickPrevented, true, "滑屏切题后紧随的合成 click 须被拦截，防止误选选项");

  // 收起后重新展开为 card 时须刷新当前滚动区阴影
  const scroll2 = m2.f.querySelector(".question-field-scroll");
  scroll2.scrollTop = 18;
  deckModule.setApprovalPanelMode(root, "manual-collapse");
  m2.f.querySelector(".question-field-head").classList.remove("has-scroll-top");
  deckModule.setApprovalPanelMode(root, "card");
  assert.equal(m2.f.querySelector(".question-field-head").classList.contains("has-scroll-top"), true, "从收起态重新展开须立即刷新滚动边界阴影");

  // 直接点击顶部分段第 3 段跳到末题（此时第 2 题未答 -> 底部左侧显示纯文本「第 2 题未作答」，无跳转按钮）
  multiCard.querySelectorAll(".approval-deck-progress-seg")[2].click();
  assert.equal(m3.f.hidden, false, "点击顶部分段进度条应直接跳转至第 3 题");
  assert.equal(mStatus.textContent, "第 2 题未作答", "末题存在未答前置题时底部左侧应展示精简纯文本提示");
  assert.equal(mStatus.classList.contains("is-warn"), true);
  assert.equal(mFooter.querySelectorAll("button").length, 3, "AGY 3 按钮底栏不得夹杂「去第 X 题」或「暂停」额外按钮");

  // 外部业务状态写入后，清理漏答提示不得误清空业务状态文案
  mStatus.textContent = "正在确认回答结果。";
  multiCard.querySelectorAll(".approval-deck-progress-seg")[0].click();
  assert.equal(mStatus.textContent, "正在确认回答结果。", "切换题目清理漏答标记时不得误删外部业务状态文案");
  assert.equal(mStatus.classList.contains("is-warn"), false);

  // 提交锁定（updateBlockingApprovalControls）只锁表单控件与操作按钮，绝不锁死顶部进度条、多请求切换与收起弹窗按钮
  const stateModule = await import(new URL("../../assets/harness/features/approval-state.js", import.meta.url));
  const replyKey = "opt023-lock-test";
  stateModule.approvalReplies.set(replyKey, { state: "submitting", startedAt: Date.now() });
  try {
    stateModule.updateBlockingApprovalControls(multiCard, replyKey, {});
    assert.equal(m1.opt.disabled, true, "提交锁定期间题目选项须禁用");
    assert.equal(mSubmit.disabled, true, "提交锁定期间提交按钮须禁用");
    assert.equal(multiCard.querySelector(".approval-deck-collapse-btn").disabled, false, "提交锁定期间收起弹窗按钮不得被锁死");
    assert.equal(multiCard.querySelectorAll(".approval-deck-progress-seg")[1].disabled, false, "提交锁定期间顶部进度条切题浏览不得被锁死");
  } finally {
    stateModule.approvalReplies.delete(replyKey);
    stateModule.updateBlockingApprovalControls(multiCard, replyKey, {});
  }
  assert.equal(m1.opt.disabled, false, "解除提交锁定后选项应恢复可用");
});

test("OPT-023：七题使用连续进度条", async t => {
  const { makeNode, deckModule, elicitationModule, root } = await mountQuestionDeck(t);
  const sevenCard = makeNode("section", "approval-card question-card");
  sevenCard.remoteRequestKey = '["t-opt023","seven","s7"]';
  sevenCard.remoteRequestSignature = "opt023-seven";
  for (let i = 0; i < 7; i++) {
    const f = makeNode("div", "question-label question-field");
    f.append(elicitationModule.createQuestionFieldHead({ text: `第 ${i + 1} 题` }));
    sevenCard.append(f);
  }
  deckModule.applyCompactApprovalDeck(root, [sevenCard], [{ id: "s7", method: "item/tool/requestUserInput", params: {} }]);
  assert.ok(sevenCard.querySelector(".approval-deck-progress-continuous .approval-deck-progress-fill"), "超过 6 题时顶部进度条须降级为连续进度轨道");
  assert.equal(sevenCard.querySelectorAll(".approval-deck-progress-seg").length, 0);
});

test("OPT-023：Antigravity 表单的必填、多选和自由回答", async t => {
  const { makeNode, deckModule, elicitationModule, root } = await mountQuestionDeck(t);
  const agyCard = makeNode("section", "approval-card question-card");
  agyCard.remoteRequestKey = '["t-opt023","agy","a1"]';
  agyCard.remoteRequestSignature = "opt023-agy";
  const agyActions = makeNode("div", "approval-actions question-actions");
  const agyDraft = new Map();
  elicitationModule.renderElicitationForm(
    agyCard,
    agyActions,
    {
      id: "a1",
      method: "item/tool/requestUserInput",
      params: {
        nativeForm: true,
        questions: [
          {
            id: "q1",
            kind: "multiSelect",
            required: true,
            question: "需要同步纳入哪些范围？",
            options: [
              { value: "pc", label: "(Recommended) PC 桌面端" },
              { value: "mobile", label: "手机端 390px" },
            ],
          },
          { id: "q1_other", kind: "string", required: false, question: "Other" },
          {
            id: "q2",
            kind: "boolean",
            required: false,
            question: "是否保留旧版兼容？",
            options: [
              { value: "true", label: "是" },
              { value: "false", label: "否" },
            ],
          },
          { id: "q3", kind: "string", required: false, question: "补充备注" },
        ],
      },
    },
    agyDraft,
    () => {},
  );
  const agyFooter = makeNode("div", "question-footer");
  agyFooter.append(makeNode("p", "question-status muted"), agyActions);
  agyCard.append(agyFooter);
  deckModule.applyCompactApprovalDeck(root, [agyCard], [{ id: "a1", method: "item/tool/requestUserInput", params: { nativeForm: true } }]);
  const agyFields = agyCard.querySelectorAll(".question-field");
  assert.equal(agyFields.length, 3, "AGY q1 + q1_other 配对后总题数应为 3 题");
  const visibleAgyBtns = agyActions.querySelectorAll("button").filter(btn => !btn.hidden);
  assert.deepEqual(
    visibleAgyBtns.map(btn => btn.textContent.trim()),
    ["取消问答", "拒绝回答", "下一题"],
    "AGY 表单非末题底部可见按钮应为取消问答/拒绝回答/下一题 3 按钮",
  );
  assert.ok(agyFields[0].querySelector(".question-tag--multi"), "AGY 多选题应展示蓝底多选标签");
  assert.ok(agyFields[0].querySelector(".question-tag--required"), "AGY 必填题应展示琥珀底必填标签");
  assert.equal(agyFields[0].querySelector(".question-other-collapsible.is-collapsed") !== null, true, "AGY 配对 *_other 默认折叠为触发行");
  assert.ok(agyFields[1].querySelector(".question-options--inline-pair"), "AGY boolean 题保持横排容器类名");
  assert.equal(agyFields[2].querySelector(".question-other-collapsible"), null, "AGY 纯文本题直接展示输入框，不套折叠触发行");
});

test("OPT-023：预设选项和自由回答互斥", async t => {
  const { makeNode, elicitationModule } = await mountQuestionDeck(t);
  const unifiedCard = makeNode("section", "approval-card question-card");
  unifiedCard.remoteRequestKey = '["t-opt023","unified","u1"]';
  unifiedCard.remoteRequestSignature = "opt023-unified";
  let pickedValue = "opt-a";
  let freeVal = "";
  let changeCount = 0;
  const { status: uStatus, renderedFields: uFields } = elicitationModule.renderQuestionCard(unifiedCard, {
    title: "Codex 需要你回答",
    count: 1,
    fields: [
      {
        title: "统一组件单轨验证",
        options: [
          { value: "opt-a", label: "选项 A", description: "首项默认选中" },
          { value: "opt-b", label: "选项 B" },
        ],
        isSelected: val => !freeVal && pickedValue === val,
        onSelectOption: (val, { clearInput }) => {
          freeVal = "";
          clearInput();
          pickedValue = val;
        },
        inputMode: "collapsible-other",
        inputValue: freeVal,
        onInput: raw => {
          freeVal = raw;
          pickedValue = raw;
        },
        onChange: () => {
          changeCount++;
        },
      },
    ],
    statusText: "",
    wrapActions: true,
  });
  assert.equal(unifiedCard.querySelector("form"), null, "统一问答组件不得再嵌套旧 <form class=async-question-form>");
  assert.equal(unifiedCard.querySelectorAll("input[type=radio]").length, 0, "统一问答组件全部使用 button.question-option，不得残留 radio 双轨");
  assert.ok(uStatus.classList.contains("question-status"));
  assert.equal(unifiedCard.querySelector(".question-actions").classList.contains("question-actions--wrap"), true);
  const uOpts = unifiedCard.querySelectorAll("button.question-option");
  assert.equal(uOpts.length, 2);
  assert.equal(uOpts[0].classList.contains("is-checked"), true);
  uFields[0].otherControl.trigger.click();
  uFields[0].input.value = "自定义说明";
  uFields[0].input.oninput();
  assert.equal(uOpts[0].classList.contains("is-checked"), false, "输入自由回答应自动取消单选高亮");
  uOpts[1].click();
  assert.equal(uOpts[1].classList.contains("is-checked"), true, "点选预设选项应高亮新项并清空收起自由输入");
  assert.equal(uFields[0].input.value, "");
  assert.equal(uFields[0].otherControl.container.classList.contains("is-collapsed"), true);
  assert.equal(changeCount, 2, "选项与自由输入变更应统一触发 onChange 回调");
});

test("ARCH-R38：审批与问答渲染器按需加载、空态零加载、重置取消与失败中文重试", async () => {
  const notices = [];
  const loadCalls = [];
  const renderedCalls = [];
  let pendingLoad = null;
  const loader = loadFixture(["overlayCoordinator"], {
    dom: { element: (tag, cls = "", text = "") => new MiniDomNode(tag, cls, text) },
    button: { createButton: ({ label, onClick }) => Object.assign(new MiniDomNode("button", "", label), { onclick: onClick }) },
    notice: { notice: (msg, isError) => notices.push({ msg, isError }) },
    lazyPage: {
      loadDeferredModule: (cacheKey, _loadModule, opts) => {
        loadCalls.push({ cacheKey, preloadDeps: opts?.preloadDeps });
        pendingLoad = deferred();
        return pendingLoad.promise;
      },
    },
  });
  const deckModule = await loader.importModule("features/approval-deck.js");
  const root = new MiniDomNode("div", "approval-area");
  root._paneApprovalSignature = "sig-r38-stable";
  const card = new MiniDomNode("section", "approval-card");
  card.remoteRequestKey = '["t-r38","cmd","r1"]';
  card.remoteRequestSignature = "sig-r38-1";
  const req = { id: "r1", method: "item/commandExecution/requestApproval" };

  // 1) 首屏空态同步清理，绝不触发延迟模块下载
  deckModule.applyCompactApprovalDeck(root, [], []);
  assert.equal(loadCalls.length, 0, "无待处理审批/问答请求时不得加载 approval-deck-render.js");
  assert.equal(deckModule.hasActiveApprovalRequests(root), false);

  // 2) 非空请求加载中不提前置位 hadRequests（不误压紧输入框），若期间会话重置则迟到失败不弹陈旧提示
  let activatedCount = 0;
  let fitCount = 0;
  const applyDeckWithCallbacks = () =>
    deckModule.applyCompactApprovalDeck(root, [card], [req], {
      onCardActivated: () => {
        activatedCount += 1;
      },
      onFit: () => {
        fitCount += 1;
      },
    });
  applyDeckWithCallbacks();
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0].cacheKey, "approval-deck-render");
  assert.deepEqual(loadCalls[0].preloadDeps, ["/features/approval-deck-render.js"]);
  assert.equal(deckModule.hasActiveApprovalRequests(root), false, "渲染器尚未挂载前不得提前置位 hadRequests 误压紧输入框");
  deckModule.resetApprovalPanelState(root);
  pendingLoad.reject(new Error("raw english abort error"));
  await flushMicrotasks();
  assert.equal(notices.length, 0, "重置面板后迟到的加载失败不得弹出陈旧提示");

  // 3) 首次加载失败不清空 _paneApprovalSignature、不置位 hadRequests，错误态点输入框后点「重试」仍以展开 card 呈现
  applyDeckWithCallbacks();
  assert.equal(loadCalls.length, 2);
  pendingLoad.reject(new Error("Failed to fetch approval-deck-render.js"));
  await flushMicrotasks();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].msg, "审批与问答卡片加载失败，请重试。");
  assert.equal(notices[0].isError, true);
  assert.equal(root._paneApprovalSignature, "sig-r38-stable", "加载失败不得清空 _paneApprovalSignature 防止输入刷新循环弹错");
  assert.equal(deckModule.hasActiveApprovalRequests(root), false, "加载失败态不得保持 hadRequests=true 导致压紧输入框与踢焦");
  assert.equal(deckModule.expandComposerForApprovalEditing(root), false, "错误态点输入框不得把面板切入 composer-focus");
  assert.equal(deckModule.getApprovalPanelMode(root), "card");
  const errorCard = root.querySelector(".approval-deck-load-error");
  assert.ok(errorCard, "加载失败应在审批槽渲染可重试占位卡");
  const retryBtn = errorCard.querySelector("button");
  assert.equal(retryBtn?.textContent, "重试");
  assert.equal(fitCount, 1);

  // 3b) 耗尽 3 次重试时展示「刷新页面」按钮，不残留无按钮死态
  retryBtn.onclick();
  assert.equal(loadCalls.length, 3);
  const exhaustedErr = new Error("页面模块多次加载失败，请刷新页面后重试。");
  exhaustedErr.code = "DEFERRED_MODULE_RETRY_EXHAUSTED";
  pendingLoad.reject(exhaustedErr);
  await flushMicrotasks();
  assert.equal(notices.length, 2);
  assert.equal(notices[1].msg, "页面模块多次加载失败，请刷新页面后重试。");
  assert.equal(deckModule.hasActiveApprovalRequests(root), false);
  const reloadBtn = root.querySelector(".approval-deck-load-error button");
  assert.equal(reloadBtn?.textContent, "刷新页面", "重试耗尽态须提供「刷新页面」兜底按钮");

  // 4) 重新触发并成功加载后，以 newlyAppeared=true 展开态渲染并回调 onCardActivated/onFit
  applyDeckWithCallbacks();
  assert.equal(loadCalls.length, 4);
  pendingLoad.resolve({
    renderCompactApprovalDeck: (_r, _state, cards, reqs, opts) => {
      renderedCalls.push({ count: cards.length, reqId: reqs[0]?.id, newlyAppeared: opts?.newlyAppeared });
    },
    updateQuestionScrollShadows: noop,
  });
  await flushMicrotasks();
  assert.equal(renderedCalls.length, 1);
  assert.equal(renderedCalls[0].count, 1);
  assert.equal(renderedCalls[0].reqId, "r1");
  assert.equal(renderedCalls[0].newlyAppeared, true, "重试成功后首次挂载须以 newlyAppeared=true 展开呈现");
  assert.equal(deckModule.hasActiveApprovalRequests(root), true);
  assert.equal(deckModule.getApprovalPanelMode(root), "card");
  assert.equal(activatedCount, 1, "首次按需加载完成后须触发 onCardActivated");
  assert.equal(fitCount, 3, "加载失败、耗尽与成功后均须触发 onFit");

  // 5) 加载缓存就绪后后续调用走同步路径，不再触发 loadDeferredModule
  deckModule.applyCompactApprovalDeck(root, [card], [req]);
  assert.equal(loadCalls.length, 4);
  assert.equal(renderedCalls.length, 2);
  deckModule.resetApprovalPanelState(root, { dispose: true });
});
