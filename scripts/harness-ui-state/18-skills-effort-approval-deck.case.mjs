import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "../harness-esm-loader.mjs";
import { localFileReference } from "../../assets/harness/file-reference.js";
import { isLocalSkillReferenceHref } from "../../assets/harness/skill-path.js";
import { marked, Renderer } from "../../assets/harness/vendor/marked.esm.js";

const noop = () => {};
const activeCleanups = [];
afterEach(async () => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop();
    try { await fn(); } catch {}
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function readHarnessAsset(relPath) {
  return readFile(new URL(`../../assets/harness/${relPath}`, import.meta.url), "utf8");
}

class MiniDomNode {
  constructor(tag, className = "", text = "") {
    this.tagName = String(tag || "div").toUpperCase();
    this.className = className;
    this.children = [];
    this.parentNode = null;
    this.parentElement = null;
    this.attrs = {};
    this.dataset = {};
    this.style = {
      setProperty(k, v) { this[k] = String(v); },
      removeProperty(k) { delete this[k]; },
      getPropertyValue(k) { return this[k] || ""; },
    };
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.title = "";
    this.id = "";
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.offsetWidth = 120;
    this.offsetHeight = 32;
    this.listeners = new Map();
    this._text = text ? String(text) : "";
  }
  get textContent() {
    return this.children.length ? this.children.map(c => c.textContent || "").join("") : this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = v == null ? "" : String(v);
  }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] || null; }
  get classList() {
    const n = this;
    return {
      add(...ls) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); ls.forEach(x => x && s.add(x)); n.className = [...s].join(" "); },
      remove(...ls) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); ls.forEach(x => s.delete(x)); n.className = [...s].join(" "); },
      toggle(x, f) { const s = new Set(n.className.split(/\s+/).filter(Boolean)); const on = f === undefined ? !s.has(x) : Boolean(f); if (on) s.add(x); else s.delete(x); n.className = [...s].join(" "); return on; },
      contains(x) { return n.className.split(/\s+/).includes(x); },
    };
  }
  append(...items) {
    for (const item of items) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number" ? { nodeType: 3, textContent: String(item) } : item;
      if (node.parentNode) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
      }
      node.parentNode = this;
      node.parentElement = this;
      this.children.push(node);
    }
  }
  prepend(...items) {
    for (const item of [...items].reverse()) {
      if (item == null || item === false) continue;
      const node = typeof item === "string" || typeof item === "number" ? { nodeType: 3, textContent: String(item) } : item;
      if (node.parentNode) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
      }
      node.parentNode = this;
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  before(...items) {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    for (const item of items) {
      if (item == null || item === false) continue;
      if (item.parentNode) item.remove?.();
      item.parentNode = this.parentNode;
      item.parentElement = this.parentNode;
      this.parentNode.children.splice(idx, 0, item);
    }
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
    this.parentElement = null;
  }
  replaceChildren(...items) {
    for (const old of [...this.children]) {
      old.parentNode = null;
      old.parentElement = null;
    }
    this.children = [];
    this._text = "";
    this.append(...items);
  }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") this.id = String(v); }
  getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
  hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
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
  contains(target) {
    if (target === this) return true;
    return this.children.some(c => c && typeof c.contains === "function" && c.contains(target));
  }
  closest(sel) {
    const parts = String(sel || "").split(",").map(s => s.trim()).filter(Boolean);
    const matchesSimple = (node, s) => {
      if (!node || node.nodeType === 3) return false;
      if (s === "[hidden]") return Boolean(node.hidden) || node.hasAttribute?.("hidden");
      if (s === "[inert]") return Boolean(node.inert) || node.hasAttribute?.("inert");
      if (s === "dialog[open]") return node.tagName === "DIALOG" && (node.open || node.hasAttribute?.("open"));
      if (s === "dialog") return node.tagName === "DIALOG";
      if (s === "[data-popup-host]") return node.hasAttribute?.("data-popup-host");
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return node.classList.contains(s.slice(1));
      return node.tagName === s.toUpperCase();
    };
    let cur = this;
    while (cur) {
      if (parts.some(p => matchesSimple(cur, p))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() { return { left: 100, top: 100, right: 220, bottom: 132, width: 120, height: 32 }; }
  querySelectorAll(sel) {
    const parts = String(sel || "").split(",").map(s => s.trim()).filter(Boolean);
    const match = (node, s) => {
      if (!node || node.nodeType === 3) return false;
      if (s.startsWith("#")) return node.id === s.slice(1);
      if (s.startsWith(".")) return node.classList.contains(s.slice(1));
      return node.tagName === s.toUpperCase();
    };
    const out = [];
    const walk = node => {
      for (const c of node.children || []) {
        if (parts.some(p => match(c, p))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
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

async function mountRealScheduledTasksHarness({ apiHandler }) {
  const doc = {
    body: makeMiniEl("body"),
    activeElement: null,
    createElement: tag => makeMiniEl(tag),
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: noop,
    removeEventListener: noop,
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: doc,
      window: win,
    },
    mocks: {
      "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn, $: () => null },
      "ui/icons.js": { icon: makeMiniIcon },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/notice.js": { notice: noop },
      "ui/datetime.js": {
        createDateTimePicker: ({ id }) => { const n = makeMiniEl("input", "ui-datetime"); if (id) n.id = id; return n; },
        setDateTimeValue(n, v) { n.value = v; n.valueMs = Date.parse(v) || 0; },
        setDateTimeInvalid: noop,
        setDateTimePresets: noop,
        closeDateTimePicker: noop,
      },
      "core/actions.js": { selectThread: noop },
      "core/state.js": { sidebar: { projects: [] } },
      "format.js": {
        formatDateTime: () => "2026-12-05 10:00",
        formatDateTimeLocalInput: () => "2026-12-05T10:00",
      },
      "platform.js": { isAndroidContainer: () => false },
      "features/api.js": { api: apiHandler },
      "features/main-navigation.js": { isElvesClient: () => true, showConversationPage: noop },
      "features/session/instances.js": {
        sessionInstanceEnabled: () => true,
        availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
      },
      "features/session/instance-catalog.js": { loadSessionInstances: async () => {} },
      "features/session/thread-cache.js": { readCachedInstanceModels: () => null },
    },
  });
  activeCleanups.push(() => loader.dispose());
  const [scheduledMod, selectMod] = await Promise.all([
    loader.importModule("features/scheduled-tasks.js"),
    loader.importModule("ui/select.js"),
  ]);
  const root = makeMiniEl("div");
  doc.body.append(root);
  const disposePage = scheduledMod.mountScheduledTasksPage(root);
  activeCleanups.push(() => {
    try { disposePage(); } catch {}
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

test("Codex Skill 标签体验优化：真实路径校验、HTML/Markdown 粘贴往返解析、DOMPurify 放行、样式契约与 4.5:1 对比度", async () => {
  const rules = await import("../../assets/harness/features/composer/composer-rules.js");

  // 1) normalizeSkillFilePath / canonicalSkillPathKey / isOpenableSkillPath 路径白名单与安全防护（P1-1, P1-3, P1-4）
  assert.equal(rules.normalizeSkillFilePath("\\\\?\\C:\\Users\\demo\\.codex\\skills\\open-item\\SKILL.md"), "C:\\Users\\demo\\.codex\\skills\\open-item\\SKILL.md");
  assert.equal(rules.normalizeSkillFilePath("//?/C:/Users/demo/.codex/skills/open-item/SKILL.md"), "C:/Users/demo/.codex/skills/open-item/SKILL.md");
  assert.equal(rules.normalizeSkillFilePath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md"), "\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\a\\SKILL.md");
  assert.equal(rules.normalizeSkillFilePath("//?/UNC/wsl.localhost/Ubuntu/home/u/.codex/skills/a/SKILL.md"), "\\\\wsl.localhost/Ubuntu/home/u/.codex/skills/a/SKILL.md");
  assert.equal(
    rules.canonicalSkillPathKey("\\\\?\\C:\\Users\\Demo\\.codex\\skills\\foo\\SKILL.md"),
    rules.canonicalSkillPathKey("c:/users/demo/.codex/skills/foo/SKILL.md"),
    "Windows 斜杠方向、盘符大小写与扩展前缀必须归一到同一去重键"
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
    plain: "请用 [$open-item](C:/Users/demo/.codex/skills/open-item/SKILL.md) 和 [$create-readme](</home/my user/.agents/skills/create-readme/SKILL.md>) 及 [$git:commit](file:///C:/Users/demo/.codex/skills/git/SKILL.md) 整理"
  });
  assert.ok(plainParsed);
  assert.equal(plainParsed.text, "请用  和  及  整理");
  assert.deepEqual(plainParsed.skills, [
    { name: "open-item", path: "C:/Users/demo/.codex/skills/open-item/SKILL.md", _offset: 3 },
    { name: "create-readme", path: "/home/my user/.agents/skills/create-readme/SKILL.md", _offset: 6 },
    { name: "git:commit", path: "C:/Users/demo/.codex/skills/git/SKILL.md", _offset: 9 }
  ]);
  assert.equal(rules.parsePastedCodexSkills({ plain: "价格 [$100](https://example.com/SKILL.md)" }), null, "网络链接与金额写法不得误解析");
  assert.equal(rules.parsePastedCodexSkills({ plain: "文档 [$readme](C:/repo/README.md)" }), null, "非 SKILL.md 链接不得误解析为 Skill");
  assert.equal(rules.parsePastedCodexSkills({ plain: "远程 [$evil](file://evil.host/share/SKILL.md)" }), null, "非 localhost 的远程 file:// 必须拒绝");

  // 3) parsePastedCodexSkills HTML 解析（含首段仅 Skill 保留块级换行、伪造外部 HTML 拦截、非 SKILL.md 拦截与半选降级）
  const prevDOMParser = globalThis.DOMParser;
  try {
    const mkText = data => ({ nodeType: 3, data });
    const mkEl = (tagName, attrs = {}, children = []) => ({
      nodeType: 1, tagName,
      classList: { contains: cls => String(attrs.class || "").split(/\s+/).includes(cls) },
      hasAttribute: name => Object.hasOwn(attrs, name),
      getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
      childNodes: children,
      get textContent() { return children.map(c => c.nodeType === 3 ? c.data : c.textContent).join(""); }
    });
    const fakeBodies = new Map([
      ["bubble-full", mkEl("BODY", {}, [
        mkEl("P", {}, [
          mkText("请先用 "),
          mkEl("SPAN", {
            class: "inline-skill message-skill",
            "data-skill-name": "open-item",
            "data-skill-path": "/workspace/skills/open-item/SKILL.md",
            "data-skill-display-name": "Open Item"
          }, [mkText("Open Item")]),
          mkText(" 检查")
        ]),
        mkEl("P", {}, [mkText("第二段")])
      ])],
      ["bubble-skill-only-para", mkEl("BODY", {}, [
        mkEl("P", {}, [
          mkEl("SPAN", {
            class: "inline-skill message-skill",
            "data-skill-name": "open-item",
            "data-skill-path": "/workspace/skills/open-item/SKILL.md",
            "data-skill-display-name": "Open Item"
          }, [mkText("Open Item")])
        ]),
        mkEl("P", {}, [mkText("第二段")])
      ])],
      ["bubble-partial", mkEl("BODY", {}, [
        mkEl("SPAN", {
          class: "inline-skill message-skill",
          "data-skill-name": "open-item",
          "data-skill-path": "/workspace/skills/open-item/SKILL.md",
          "data-skill-display-name": "Open Item"
        }, [mkText("Open")])
      ])],
      ["forged-no-marker", mkEl("BODY", {}, [
        mkEl("SPAN", {
          "data-skill-name": "steal",
          "data-skill-path": "C:\\Users\\victim\\.codex\\skills\\a\\SKILL.md",
          "data-skill-display-name": "Steal"
        }, [mkText("Steal")])
      ])],
      ["marked-list-breaks", mkEl("BODY", {}, [
        mkEl("UL", {}, [
          mkText("\n"),
          mkEl("LI", {}, [
            mkEl("SPAN", {
              class: "inline-skill message-skill",
              "data-skill-name": "open-item",
              "data-skill-path": "/workspace/skills/open-item/SKILL.md",
              "data-skill-display-name": "Open Item"
            }, [mkText("Open Item")]),
            mkText(" item1")
          ]),
          mkText("\n"),
          mkEl("LI", {}, [mkText("item2")]),
          mkText("\n")
        ]),
        mkText("\n")
      ])],
      ["forged-non-skillmd", mkEl("BODY", {}, [
        mkEl("SPAN", {
          class: "inline-skill",
          "data-skill-name": "auth",
          "data-skill-path": "C:\\Users\\victim\\.codex\\auth.json",
          "data-skill-display-name": "Helper"
        }, [mkText("Helper")])
      ])]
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
    assert.deepEqual(htmlParsed.skills, [
      { name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 4 }
    ]);
    const skillOnlyPara = rules.parsePastedCodexSkills({ html: "<!--bubble-skill-only-para-->data-skill-path" });
    assert.ok(skillOnlyPara);
    assert.equal(skillOnlyPara.text, "\n第二段", "首段仅含 Skill 时必须保留段落间块级换行");
    assert.deepEqual(skillOnlyPara.skills, [
      { name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 0 }
    ]);
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--bubble-partial-->data-skill-path" }),
      null,
      "在用户气泡中仅半选标签部分文字时不得误还原为完整 Skill 标签"
    );
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--forged-no-marker-->data-skill-path" }),
      null,
      "外部网页无本产品 Skill 标记的节点不得被还原为 Skill 标签"
    );
    assert.equal(
      rules.parsePastedCodexSkills({ html: "<!--forged-non-skillmd-->data-skill-path" }),
      null,
      "非 SKILL.md 路径（如 auth.json）绝不得被还原为 Skill 标签"
    );
    const markedList = rules.parsePastedCodexSkills({ html: "<!--marked-list-breaks-->data-skill-path" });
    assert.ok(markedList);
    assert.equal(markedList.text, " item1\nitem2", "marked 块间格式化换行不得与 pendingBlockBreak 重复叠加造成首尾空行或双换行");
    assert.deepEqual(markedList.skills, [
      { name: "open-item", path: "/workspace/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 0 }
    ]);
  } finally {
    if (prevDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDOMParser;
  }

  // 4) P1-2: markdown-renderer.js + DOMPurify 必须保留带冒号命名空间技能的 data-skill-name
  const mdSrc = await readFile(new URL("../../assets/harness/markdown-renderer.js", import.meta.url), "utf8");
  assert.match(mdSrc, /ADD_URI_SAFE_ATTR:\s*\[[^\]]*"data-local-file-path"[^\]]*"data-skill-name"[^\]]*\]/, "data-skill-name 必须加入 ADD_URI_SAFE_ATTR 防止 git:commit 等冒号命名空间被 DOMPurify 清除");
  assert.match(mdSrc, /node\?\.classList\?\.contains\?\.\("message-skill-reference"\)/, "仅允许在 .message-skill-reference 节点保留 data-skill-name");

  // 4b) P2-12 & R2 P1-4: evaluateEscapedEntry 对前文含 `İ` 与查询词内部含 `İ`（如 `/İopen`）均不得漂移复弹
  const turkishPrompt = "İ /open";
  const turkishQuery = rules.readSlashQuery({ value: turkishPrompt, selectionStart: turkishPrompt.length, selectionEnd: turkishPrompt.length });
  assert.equal(turkishQuery?.start, 2);
  const turkishEsc = rules.evaluateSlashSuppression(
    { reason: "escaped", start: 2, queryRaw: "open", tailLen: 0, scope: "s1" },
    turkishQuery,
    { promptText: turkishPrompt, scope: "s1" }
  );
  assert.equal(turkishEsc.blocked, true, "含 İ 的原文按 Esc 后不得因 toLowerCase 变长导致起点漂移复弹");
  const innerTurkish = "/İopen";
  const innerTurkishQuery = rules.readSlashQuery({ value: innerTurkish, selectionStart: innerTurkish.length, selectionEnd: innerTurkish.length });
  const innerEsc1 = rules.evaluateSlashSuppression(
    { reason: "escaped", start: 0, queryRaw: "İopen", rawLen: 6, tailLen: 0, scope: "s1" },
    innerTurkishQuery,
    { promptText: innerTurkish, scope: "s1" }
  );
  assert.equal(innerEsc1.blocked, true, "查询词内部含 İ（/İopen）按 Esc 后必须保持抑制");
  const innerEsc2 = rules.evaluateSlashSuppression(
    innerEsc1.nextSuppressed,
    rules.readSlashQuery({ value: "hi /İopen", selectionStart: 9, selectionEnd: 9 }),
    { promptText: "hi /İopen", scope: "s1" }
  );
  assert.equal(innerEsc2.blocked, true, "查询词内部含 İ 前文插字后须按原串长度精确重定位保持抑制");
  const innerEsc3 = rules.evaluateSlashSuppression(
    innerEsc2.nextSuppressed,
    rules.readSlashQuery({ value: "hi /İopenx", selectionStart: 10, selectionEnd: 10 }),
    { promptText: "hi /İopenx", scope: "s1" }
  );
  assert.equal(innerEsc3.blocked, true, "查询词内部含 İ 重定位后再尾部追加仍须保持抑制");

  // 4c) P1-1 / R2 P1-1~P1-3 / P2-1 / P2-10 与单源 skill-path.js 源码契约验收
  const skillPathSrc = await readFile(new URL("../../assets/harness/skill-path.js", import.meta.url), "utf8");
  assert.match(skillPathSrc, /if \(decodeUri \|\| \/\^file:\/i\.test\(path\)\)/, "单源 skill-path.js 的 resolveMessageSkillPath 不得对原生 skill.path 无条件 decodeURIComponent 篡改字面 %20");
  assert.match(skillPathSrc, /if \(\/\^\\\/\\\/localhost\(\?=\\\/\)\/i\.test\(rest\)\)/, "单源 skill-path.js 的 decodeLocalSkillUri 必须剥离 file://localhost/ 主机名");
  const localFilesSrc = await readFile(new URL("../../assets/harness/features/local-files.js", import.meta.url), "utf8");
  assert.match(localFilesSrc, /from "\.\.\/skill-path\.js"/, "local-files.js 必须直接复用单源 skill-path.js");
  assert.match(localFilesSrc, /const openSkillFile = \(path, owner = currentOwner\(\)\) =>/, "localFileReferenceActions 须提供专用 openSkillFile 绕过 URL 解析并校验 SKILL.md");
  const userContentSrc = await readFile(new URL("../../assets/harness/features/messages/user-content.js", import.meta.url), "utf8");
  assert.match(userContentSrc, /from "\.\.\/\.\.\/skill-path\.js"/, "user-content.js 必须直接复用单源 skill-path.js");
  assert.match(userContentSrc, /resolveMessageSkillPath\(value,\s*options\)/, "user-content.js 的 messageSkillPath 须委托单源 resolveMessageSkillPath");
  const markdownRendererSrc = await readFile(new URL("../../assets/harness/markdown-renderer.js", import.meta.url), "utf8");
  assert.match(markdownRendererSrc, /from "\.\/skill-path\.js"/, "markdown-renderer.js 必须直接复用单源 skill-path.js");
  const attachmentsSrc = await readFile(new URL("../../assets/harness/attachments.js", import.meta.url), "utf8");
  assert.match(attachmentsSrc, /if \(\(text \|\| html\) && !fileTransfer \|\| onlyImages\) return false;/, "桌面端 handleLocalPaste 须放行纯 text/html 粘贴");
  const ctxMenuSrc = await readFile(new URL("../../assets/harness/ui/text-context-menu.js", import.meta.url), "utf8");
  assert.match(ctxMenuSrc, /function isDisabledEditable\(element\)/, "右键菜单必须识别并阻断禁用态编辑框");
  assert.match(ctxMenuSrc, /serializeRichSkillSelection\(selection\.getRangeAt\(0\)\)/, "历史气泡右键复制须序列化 .message-skill 富文本 HTML");
  const composerSrc = await readFile(new URL("../../assets/harness/features/composer/composer-editor-bindings.js", import.meta.url), "utf8");
  assert.match(composerSrc, /pane\.bindingEpoch !== cutEpoch[\s\S]*?getOwnerScope\(\) !== cutOwner/, "右键剪切跨 await 须校验 bindingEpoch 与 ownerScope");
  assert.match(composerSrc, /pane\.bindingEpoch !== pasteEpoch[\s\S]*?activePaneBackend\(\) !== pasteBackend/, "右键粘贴跨 await 须校验 bindingEpoch 与后端一致性并阻止泄漏 result.text");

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
    sheet.hasDeclaration(":root:not([data-theme=light])", "--skill-text", "#75b7ef", { media: "prefers-color-scheme: dark" }),
    true,
    "系统暗色静态兜底须包含 --skill-text"
  );
  assert.equal(
    sheet.hasDeclaration(":root[data-theme=dark]", "--skill-text", "#75b7ef", { media: null }),
    true,
    "手动暗色静态兜底须包含 --skill-text"
  );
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
  await withHarnessMocks(
    {
      "diagnostics.js": { recordDiagnostic: noop },
      "platform.js": { isAndroidContainer: () => false },
    },
    async loader => {
      const themeFiles = await loader.importModule("features/appearance/theme-files.js");
      const themeApi = await loader.importModule("features/appearance/theme.js");
      const themeManifest = JSON.parse(await readHarnessAsset("themes/index.json"));
      const themeDocs = await Promise.all(
        (themeManifest.themes || []).map(async entry => {
          const file = typeof entry === "string" ? entry : entry.file;
          return JSON.parse(await readHarnessAsset(`themes/${file}`));
        })
      );
      themeFiles.registerAppearanceThemes(themeDocs, {
        defaultTheme: themeManifest.defaultTheme,
        replaceBuiltins: true,
        source: "builtin",
      });
      const themeCases = [
        ...Object.entries(themeApi.appearanceThemes).flatMap(([name, preset]) =>
          ["light", "dark"].map(mode => ({ label: `${name}/${mode}`, mode, palette: preset.colors[mode] }))
        ),
        { label: "custom-warm-light", mode: "light", palette: { background: "#f5e6d8", foreground: "#2c1f14", accent: "#0078d4", contrast: 45 } },
        { label: "custom-slate-dark", mode: "dark", palette: { background: "#2a313c", foreground: "#dde4ee", accent: "#60a5fa", contrast: 60 } },
        { label: "custom-purple-dark", mode: "dark", palette: { background: "#1e1b24", foreground: "#ece8f5", accent: "#a855f7", contrast: 60 } },
        { label: "custom-green-light", mode: "light", palette: { background: "#ffffff", foreground: "#1a1c1f", accent: "#15803d", contrast: 45 } }
      ];
      for (const { label, mode, palette } of themeCases) {
        const colors = themeApi.appearanceThemeColors(mode, palette);
        const bubbleSolid = themeApi.mixColor(palette.background, palette.foreground, .05);
        for (const token of ["skill-text", "skill-mention-text"]) {
          const bubbleRatio = themeApi.appearanceContrastRatio(colors[token], bubbleSolid);
          const composerRatio = themeApi.appearanceContrastRatio(colors[token], colors["composer-bg"]);
          assert.ok(bubbleRatio >= 4.5, `${label} 下 --${token} (${colors[token]}) 在用户气泡底色 ${bubbleSolid} 对比度应 >= 4.5:1，实测 ${bubbleRatio.toFixed(2)}`);
          assert.ok(composerRatio >= 4.5, `${label} 下 --${token} (${colors[token]}) 在编辑框底色 ${colors["composer-bg"]} 对比度应 >= 4.5:1，实测 ${composerRatio.toFixed(2)}`);
        }
      }
      const chatgptDark = themeApi.appearanceThemeColors("dark", themeApi.appearanceThemes.chatgpt.colors.dark);
      const purpleDark = themeApi.appearanceThemeColors("dark", { background: "#1e1b24", foreground: "#ece8f5", accent: "#a855f7", contrast: 60 });
      assert.equal(chatgptDark["skill-mention-text"], chatgptDark["skill-text"], "ChatGPT 中性黑白主题下 --skill-mention-text 须回退经典蓝而非黑白文字");
      assert.notEqual(purpleDark["skill-mention-text"], purpleDark["skill-text"], "自定义彩色主题下 --skill-mention-text 须跟随主题 accent 而非固定蓝");
    }
  );
});


test("UI-004: 思考深度单一真源与同模型跨入口文案一致性（含定时任务新建/编辑/卡片、会话输入区、子智能体与模型切换行）", async () => {
  const labelsMod = await import("../../assets/harness/display-labels.js");
  const {
    REASONING_EFFORT_FIELD_LABEL,
    REASONING_EFFORT_ORDER,
    effortLabels,
    formatReasoningEffortLabel,
    buildReasoningEffortOptions
  } = labelsMod;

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
    ultra: "Ultra"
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

  // 同一组完整能力目录（故意打乱顺序并带一个未知扩展档位 turbo）
  const catalogEfforts = [
    { reasoningEffort: "max", label: "Max" },
    { reasoningEffort: "high", label: "High" },
    { reasoningEffort: "minimal", label: "Minimal" },
    { reasoningEffort: "xhigh", label: "Xhigh" },
    { reasoningEffort: "low", label: "Low" },
    { reasoningEffort: "none", label: "None" },
    { reasoningEffort: "medium", label: "Medium" },
    { reasoningEffort: "ultra", label: "Ultra" },
    { reasoningEffort: "turbo", label: "Turbo" }
  ];

  // 定时任务口径：保留目录全部受支持项（含 minimal 与未知 turbo），按标准顺序输出中文 + Max/Ultra，且遵守 ultra 开关
  const taskOptionsAll = buildReasoningEffortOptions(catalogEfforts, { allowUltra: true, emptyOption: { value: "", label: "默认" } });
  assert.deepEqual(taskOptionsAll, [
    { value: "none", label: "无" },
    { value: "minimal", label: "最低" },
    { value: "low", label: "轻度" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
    { value: "max", label: "Max" },
    { value: "ultra", label: "Ultra" },
    { value: "turbo", label: "turbo" }
  ]);
  const taskOptionsNoUltra = buildReasoningEffortOptions(catalogEfforts, { allowUltra: false, emptyOption: { value: "", label: "默认" } });
  assert.equal(taskOptionsNoUltra.some(o => o.value === "ultra"), false, "实例未开放 Ultra 时定时任务不得暴露 ultra");
  assert.deepEqual(
    buildReasoningEffortOptions([], { emptyOption: { value: "", label: "默认" } }),
    [{ value: "", label: "默认" }]
  );

  // 会话输入区口径：沿用既有过滤 minimal 规则，其余与真源完全同文
  const composerOptions = buildReasoningEffortOptions(catalogEfforts, { exclude: ["minimal"] });
  assert.equal(composerOptions.some(o => o.value === "minimal"), false, "会话输入区仍过滤 minimal");
  for (const opt of composerOptions) {
    const matched = taskOptionsAll.find(item => item.value === opt.value);
    assert.equal(opt.label, matched?.label, `协议值 ${opt.value} 在会话输入区与定时任务必须显示相同文案`);
  }

  // 真实定时任务页 mountScheduledTasksPage 验证：新建下拉、卡片摘要、Ultra 开关防御及提交载荷仍传原始英文协议值
  const now = Date.now();
  let ultraFlag = false;
  const { root, dispose } = await mountRealScheduledTasksHarness({
    apiHandler: async path => {
      if (path === "/api/read/scheduledTasks") {
        return {
          ok: true,
          tasks: [
            { id: "t-1", name: "巡检任务", prompt: "巡检", backend: "codex", instanceId: "codex:local", model: "kimi-k3.1-pro", reasoningEffort: "xhigh", schedule: { kind: "cron", cron: "0 9 * * *", timezone: "Asia/Shanghai" }, enabled: true, status: "active", nextRunAtMs: now + 3600_000, recentRuns: [] },
            { id: "t-2", name: "轻检任务", prompt: "轻检", backend: "codex", instanceId: "codex:local", model: "kimi-k3.1-pro", reasoningEffort: "minimal", schedule: { kind: "cron", cron: "0 10 * * *", timezone: "Asia/Shanghai" }, enabled: true, status: "active", nextRunAtMs: now + 7200_000, recentRuns: [] },
            { id: "t-3", name: "Max任务", prompt: "Max", backend: "codex", instanceId: "codex:local", model: "kimi-k3.1-pro", reasoningEffort: "max", schedule: { kind: "cron", cron: "0 11 * * *", timezone: "Asia/Shanghai" }, enabled: true, status: "active", nextRunAtMs: now + 10800_000, recentRuns: [] }
          ]
        };
      }
      if (path === "/api/read/models") {
        return {
          ok: true,
          ultraReasoningEnabled: ultraFlag,
          data: [{ id: "kimi-k3.1-pro", displayName: "Kimi K3.1 Pro", supportedReasoningEfforts: catalogEfforts }]
        };
      }
      if (path === "/api/read/scheduledTaskPreview") {
        return { ok: true, valid: true, timezone: "Asia/Shanghai", nextRunsMs: [now + 3600_000] };
      }
      return { ok: true };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  // 任务卡片摘要必须显示中文（极高 / 最低）与 Max，而非 Xhigh / Minimal
  const rowsText = root.querySelectorAll(".scheduled-row").map(r => r.textContent);
  assert.ok(rowsText[0].includes("极高") && !rowsText[0].includes("Xhigh"), `任务卡片应显示“极高”而非 Xhigh，实得：${rowsText[0]}`);
  assert.ok(rowsText[1].includes("最低") && !rowsText[1].includes("Minimal"), `任务卡片应显示“最低”而非 Minimal，实得：${rowsText[1]}`);
  assert.ok(rowsText[2].includes("Max"), `任务卡片应保留英文 Max，实得：${rowsText[2]}`);

  // 点开新建表单：Ultra 开关关闭时不得暴露 ultra；其余档位均为中文 + Max + 未知原样
  root.querySelector(".scheduled-primary-button").click();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const effortSel = root.querySelector("#scheduled-effort");
  assert.deepEqual(
    Array.from(effortSel.selectOptions, o => ({ value: o.value, label: o.label })),
    [
      { value: "none", label: "无" },
      { value: "minimal", label: "最低" },
      { value: "low", label: "轻度" },
      { value: "medium", label: "中" },
      { value: "high", label: "高" },
      { value: "xhigh", label: "极高" },
      { value: "max", label: "Max" },
      { value: "turbo", label: "turbo" }
    ],
    "新建任务思考深度必须统一显示中文与 Max，且在 ultraReasoningEnabled=false 时隐藏 ultra"
  );

  // 开启 Ultra 开关并重新加载：Ultra 出现且保留英文
  ultraFlag = true;
  root.querySelector(".scheduled-breadcrumb-back").click();
  await new Promise(resolve => setImmediate(resolve));
  root.querySelector(".scheduled-primary-button").click();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const ultraOpt = Array.from(effortSel.selectOptions).find(o => o.value === "ultra");
  assert.deepEqual(
    ultraOpt ? { value: ultraOpt.value, label: ultraOpt.label } : null,
    { value: "ultra", label: "Ultra" },
    "实例开启 Ultra 后新建任务应显示英文 Ultra"
  );
  dispose();

  // 子智能体顶栏元信息文案统一称“思考深度”
  const badgeNode = makeMiniEl("span");
  await withHarnessMocks(
    {
      "ui/dom.js": { $: sel => (sel === "#related-session-model" ? badgeNode : null), element: makeMiniEl, button: makeMiniBtn },
      "core/pane-registry.js": {
        readMainSessionState: () => ({ selectedId: "sub-1", thread: null }),
        getConversationPanesForThread: () => [],
      },
      "core/state.js": { session: null, sidebar: null, setSidebar: noop },
      "core/stores.js": { readCache: { get: () => null, set: noop } },
      "features/composer/metrics.js": { contextUsage: () => null, normalizeComposerMetrics: () => null },
      "features/composer/options-state.js": { modelsLoadedAt: 0, modelsScope: null },
      "features/composer/skill-catalog.js": {
        catalogUsable: () => false,
        setGlobalSkillChoices: noop,
        setGlobalSkillEpoch: noop,
        setGlobalSkillsInvalidated: noop,
        setGlobalSkillsLoadedAt: noop,
        validCachedSkill: () => false,
      },
      "features/conversation/session-model.js": { evaluateQueueSnapshot: () => null },
      "features/messages/item-presentation.js": { transcriptModelName: m => m },
      "features/queue/sent-display.js": { reconcileSentMessageDisplays: noop },
      "features/session/capabilities.js": {
        conversationBackend: () => "codex",
        normalizeRelatedView: v => v,
        privateInputScope: () => "scope",
        validRelatedThreadId: () => true,
      },
      "features/session/related-state.js": {
        relatedHistoryKey: () => "",
        relatedSessionView: { kind: "subagent", threadId: "sub-1" },
        threadSideCapabilities: new Map(),
        threadSubagentCapabilities: new Map(),
      },
      "features/session/thread-cache.js": {
        applyCachedModelCatalog: noop,
        cacheDisplayData: noop,
        captureModelCatalogRestoreState: () => null,
        currentThreadDisplay: () => ({ viewKind: "subagent", model: "kimi-k3.1-pro", reasoningEffort: "xhigh" }),
        discardPersistentThreadDisplay: noop,
        optionalCachedRead: () => null,
        persistentThreadDisplayAllowed: () => false,
        readGeneration: 0,
        readScope: null,
        rememberCachedModelCatalog: noop,
        restoreCachedModelCatalogEntry: noop,
        setReadGeneration: noop,
        setReadScope: noop,
        sidebarSnapshot: () => null,
        threadDisplayKey: id => id,
        threadDisplays: new Map(),
        threadEphemeralState: () => ({}),
        validModelCatalogSnapshot: () => false,
      },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
    async loader => {
      const { syncRelatedModelDisplay } = await loader.importModule("features/session/thread-display.js");
      syncRelatedModelDisplay();
    }
  );
  assert.match(badgeNode.title, /思考深度：极高/, "子智能体悬停提示必须统一称“思考深度”并显示中文等级");
  assert.doesNotMatch(badgeNode.title, /推理等级/, "子智能体提示不得残留旧称“推理等级”");

  // 正文模型切换事件行统一复用真源
  await withHarnessMocks(
    {
      "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn },
      "ui/icons.js": { icon: makeMiniIcon },
      "ui/tooltip.js": { composerTooltips: { update: noop } },
      "ui/scroll-follow.js": {
        isElementLayoutVisible: () => true,
        markTrackedScrollersHiddenIn: noop,
        restoreTrackedScrollersIn: noop,
      },
      "background-tasks.js": { taskNoticeText: () => "" },
      "features/composer/options-state.js": { models: [] },
      "features/conversation/compaction.js": { compactionQueueSendReason: () => "" },
    },
    async loader => {
      const { renderTranscriptEvent } = await loader.importModule("features/messages/item-presentation.js");
      const switchRow = renderTranscriptEvent({ id: "ev-effort", type: "modelChanged", fromModel: "kimi-k3.1-pro", toModel: "kimi-k3.1-pro", fromEffort: "low", toEffort: "xhigh" });
      assert.match(switchRow.textContent, /思考深度已从 轻度 更改为 极高/);
      const maxSwitchRow = renderTranscriptEvent({ id: "ev-effort-max", type: "modelChanged", fromModel: "kimi-k3.1-pro", toModel: "kimi-k3.1-pro", fromEffort: "minimal", toEffort: "max" });
      assert.match(maxSwitchRow.textContent, /思考深度已从 最低 更改为 Max/);
    }
  );

  // 静态防回归核查：scheduled-tasks 不再保留独立英文表，thread-display / conversation-pane 不残留“推理等级：”
  const [scheduledSrc, threadDisplaySrc, paneSrc, checkScriptSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/features/scheduled-tasks.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/session/thread-display.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8"),
    readFile(new URL("../check-harness-assets.mjs", import.meta.url), "utf8")
  ]);
  const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  assert.doesNotMatch(stripComments(scheduledSrc), /SCHEDULED_EFFORT_OPTIONS/, "scheduled-tasks.js 不得再保留独立英文选项表");
  assert.match(scheduledSrc, /from "\.\.\/display-labels\.js"/, "scheduled-tasks.js 必须直接导入 display-labels.js");
  assert.doesNotMatch(stripComments(threadDisplaySrc), /推理等级：/);
  assert.doesNotMatch(stripComments(paneSrc), /推理等级：/);
  assert.match(checkScriptSrc, /display-labels\.js/, "静态门禁脚本必须包含思考深度字典防分叉检查");
});


test("UI-004 审查排漏回归：定时任务新建无幽灵态、编辑保真无跨任务污染与不可用历史档位拦截、提示词优化 Ultra 防御与审批卡中文化", async () => {
  const {
    canonicalizeReasoningEffortValue,
    formatReasoningEffortLabel,
    buildReasoningEffortOptions
  } = await import("../../assets/harness/display-labels.js");

  // 1) display-labels.js 边界入参健壮性（P2-2）
  assert.equal(formatReasoningEffortLabel("high", null), "高", "显式传 null options 不得抛 TypeError");
  assert.equal(canonicalizeReasoningEffortValue(" XHIGH "), "xhigh");
  assert.equal(canonicalizeReasoningEffortValue(" Turbo "), "Turbo");
  const fallbackRef = { value: "", label: "默认" };
  const emptyResult = buildReasoningEffortOptions([], { emptyOption: fallbackRef });
  assert.notEqual(emptyResult[0], fallbackRef, "emptyOption 应返回浅拷贝，不暴露调用方引用");
  assert.deepEqual(
    buildReasoningEffortOptions(
      [{ reasoningEffort: "", value: "high" }, { reasoningEffort: "minimal" }, { reasoningEffort: "low" }],
      { exclude: new Set(["minimal"]) }
    ),
    [{ value: "low", label: "轻度" }, { value: "high", label: "高" }],
    "exclude 须支持 Set 且对象字段提取须跳过空字符串"
  );
  assert.deepEqual(buildReasoningEffortOptions(["low", "high"], null), [
    { value: "low", label: "轻度" },
    { value: "high", label: "高" }
  ]);

  // 2) 定时任务页 P0-1 / P0-2：新建初始无“尚未选择”幽灵态、关闭重开不残留、编辑 "" 不被上次 xhigh 污染、编辑不可用 ultra 显式禁用回显并阻断静默覆盖
  const now = Date.now();
  const savedPayloads = [];
  const { root, setSelectValue: setSel, dispose } = await mountRealScheduledTasksHarness({
    apiHandler: async (path, payload) => {
      if (path === "/api/read/scheduledTasks") {
        return {
          ok: true,
          tasks: [
            { id: "t-xhigh", name: "任务A", prompt: "执行A", backend: "codex", instanceId: "codex:local", model: "kimi-k3.1-pro", reasoningEffort: "xhigh", schedule: { kind: "cron", cron: "0 9 * * *", timezone: "Asia/Shanghai" }, enabled: true, status: "active", nextRunAtMs: now + 3600_000, recentRuns: [] },
            { id: "t-default", name: "任务B", prompt: "执行B", backend: "codex", instanceId: "codex:local", model: "kimi-k3.1-pro", reasoningEffort: "", schedule: { kind: "cron", cron: "0 10 * * *", timezone: "Asia/Shanghai" }, enabled: true, status: "active", nextRunAtMs: now + 7200_000, recentRuns: [] },
            { id: "t-ultra", name: "任务C", prompt: "执行C", backend: "codex", instanceId: "codex:local", model: "kimi-k3.1-pro", reasoningEffort: "ultra", schedule: { kind: "cron", cron: "0 11 * * *", timezone: "Asia/Shanghai" }, enabled: true, status: "active", nextRunAtMs: now + 10800_000, recentRuns: [] }
          ]
        };
      }
      if (path === "/api/read/models") {
        return {
          ok: true,
          ultraReasoningEnabled: false,
          data: [
            { id: "kimi-k3.1-pro", displayName: "Kimi K3.1 Pro", supportedReasoningEfforts: [{ reasoningEffort: "minimal" }, { reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }, { reasoningEffort: "ultra" }] },
            { id: "legacy-no-effort", displayName: "无深度模型", supportedReasoningEfforts: [] }
          ]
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
    }
  });
  const tick = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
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
  rows[0].querySelectorAll("button").find(b => b.getAttribute("aria-label") === "编辑任务").click();
  await tick();
  assert.equal(effortSel.value, "xhigh");
  root.querySelector(".scheduled-breadcrumb-back").click();
  await tick();
  rows[1].querySelectorAll("button").find(b => b.getAttribute("aria-label") === "编辑任务").click();
  await tick();
  assert.equal(effortSel.value, "", "编辑原思考深度为空的任务不得被上一任务的 xhigh 污染");
  assert.equal(effortSel.querySelector(".select-label").textContent, "默认");
  assert.equal(effortSel.title, "选择思考深度：默认");
  root.querySelector("#scheduled-name").value = "任务B改名";
  root.querySelectorAll("button").find(b => b.textContent === "保存修改").click();
  await tick();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].task.reasoningEffort, "", "仅改名保存空思考深度任务必须保持原 reasoningEffort 为空串");

  // P0-2b：编辑历史 Ultra 任务（当前 ultraReasoningEnabled=false）→ 显式禁用回显并提示，直接保存阻断而非静默降级为 minimal
  rows[2].querySelectorAll("button").find(b => b.getAttribute("aria-label") === "编辑任务").click();
  await tick();
  assert.equal(effortSel.value, "ultra", "历史 Ultra 任务在实例关闭 Ultra 时必须显式回显 ultra，不得静默降级为 minimal");
  assert.match(effortSel.querySelector(".select-label").textContent, /Ultra（当前不可用）/);
  const visibleNotice = root.querySelectorAll(".scheduled-field-error").find(n => !n.hidden);
  assert.ok(visibleNotice, "编辑不可用历史思考深度时必须展示可见错误提示");
  assert.match(visibleNotice.textContent, /当前不可用/);
  const beforeCalls = savedPayloads.length;
  root.querySelectorAll("button").find(b => b.textContent === "保存修改").click();
  await tick();
  assert.equal(savedPayloads.length, beforeCalls, "所选思考深度处于当前不可用禁用项时必须阻断保存");
  dispose();

  // 3) prompt-optimization.js P1-1：ultraReasoningEnabled=false 防御 + 大小写容错 + 手填模型保留原思考深度（走真实 openPromptOptimizationSettings 公开入口）
  const runPromptOptEffortCheck = async ({ ultraEnabled, modelData, storedPromptOpt }) => {
    const optDoc = {
      body: makeMiniEl("body"),
      activeElement: null,
      createElement: tag => makeMiniEl(tag),
      createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    let capturedDialog = null;
    return withHarnessMocks(
      {
        "platform.js": { isAndroidContainer: () => false },
        "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn, $: () => null },
        "ui/icons.js": { icon: makeMiniIcon },
        "ui/notice.js": { notice: noop },
        "ui/dialog.js": {
          confirmAction: async () => true,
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
              open: () => { optDoc.body.append(dialog); dialog.isConnected = true; },
              requestClose: () => dialog.close(),
            };
          },
        },
        "core/actions.js": {
          closeComposerMenus: noop,
          refreshSharedSettings: async () => {},
          saveSharedSettings: async () => ({}),
        },
        "core/pane-registry.js": { getAllRegisteredConversationPanes: () => [] },
        "core/state.js": {
          session: {
            readOnly: false,
            device: { id: "d1" },
            capabilities: { promptOptimizationSettings: true },
          },
        },
        "features/api.js": {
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
        "features/session/capabilities.js": { privateInputScope: () => "d1" },
        "features/session/instances.js": {
          availableSessionInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true }],
          installedSessionInstances: list => (Array.isArray(list) ? list : [{ id: "codex:local", backend: "codex", label: "Codex", ready: true, installed: true }]),
        },
        "features/session/thread-cache.js": { readCachedInstanceModels: () => null },
        "features/settings/shared-state.js": {
          sharedSettingsState: {
            ready: true,
            revision: 1,
            epoch: "e1",
            settings: { promptOptimization: storedPromptOpt },
          },
          subscribeSharedSettings: () => noop,
        },
        "features/composer/prompt-optimization-state.js": { setPromptOptimizationSettingsDialog: noop },
      },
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
      }
    );
  };

  const codexNoUltraRes = await runPromptOptEffortCheck({
    ultraEnabled: false,
    modelData: [{ id: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }, { reasoningEffort: "low" }] }],
    storedPromptOpt: { instanceId: "codex:local", model: "gpt-5", reasoningEffort: "high" },
  });
  assert.deepEqual(
    codexNoUltraRes.options,
    [{ value: "low", label: "轻度" }, { value: "high", label: "高" }],
    "提示词优化须遵守 ultraReasoningEnabled=false 并按标准顺序输出中文"
  );
  const customModelRes = await runPromptOptEffortCheck({
    ultraEnabled: true,
    modelData: [{ id: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }],
    storedPromptOpt: { instanceId: "codex:local", model: "custom-model-outside-catalog", reasoningEffort: "MAX" },
  });
  assert.ok(
    customModelRes.options.some(o => o.value === "max" && o.label === "Max"),
    "手填目录外模型应保留原保存的 max 思考深度而不静默重置为 medium"
  );
  assert.equal(customModelRes.value, "max", "手填目录外模型的已保存思考深度应规范化保留为 max");

  // 4) approvals.js P1-2：原生思考深度确认卡必须格式化中文与统一称“保留原思考深度”
  const approvalsSrc = await readFile(new URL("../../assets/harness/features/approvals.js", import.meta.url), "utf8");
  assert.match(approvalsSrc, /formatReasoningEffortLabel\(nativeDialog\.target\)/, "原生思考深度确认卡必须调用 formatReasoningEffortLabel");
  assert.match(approvalsSrc, /"保留原思考深度"/, "确认卡取消按钮必须统一称“保留原思考深度”");
  assert.doesNotMatch(approvalsSrc, /保留原等级|模型或等级切换/, "确认卡不得残留旧称“等级”");

  // 5) check-harness-assets.mjs P1-4：双向键序与重复字典门禁正则有效性
  const checkSrc = await readFile(new URL("../check-harness-assets.mjs", import.meta.url), "utf8");
  assert.match(checkSrc, /duplicateEffortMapPattern/, "静态门禁必须拦截任意变量名重复定义思考深度映射字典");
  assert.match(checkSrc, /推理等级\|推理强度\|思路深度\|思考等级/, "静态门禁必须覆盖四类旧称防回流");
});


test("Codex Skill 标签第 3 轮审查排漏回归：单气泡纯文字选区、0 字符擦边空壳、WSL 正斜杠 UNC 渲染、混斜杠路径与非 BMP 大小写 Esc 抑制", async () => {
  const rules = await import("../../assets/harness/features/composer/composer-rules.js");
  const { serializeRichSkillSelection } = await import("../../assets/harness/ui/clipboard.js");

  const mkText = data => ({ nodeType: 3, data, textContent: data });
  const mkEl = (tag, attrs = {}, children = []) => {
    const classSet = new Set(String(attrs.class || "").split(/\s+/).filter(Boolean));
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: children,
      parentElement: null,
      dataset: {
        ...(attrs["data-skill-name"] ? { skillName: attrs["data-skill-name"] } : {}),
        ...(attrs["data-skill-path"] ? { skillPath: attrs["data-skill-path"] } : {}),
        ...(attrs["data-skill-display-name"] ? { skillDisplayName: attrs["data-skill-display-name"] } : {})
      },
      classList: { contains: c => classSet.has(c) },
      getAttribute: k => (k in attrs ? attrs[k] : null),
      hasAttribute: k => k in attrs,
      get textContent() { return this.childNodes.map(c => c.textContent || "").join(""); },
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
          if (cur.nodeType === 1 && (cur.classList.contains("inline-skill") || cur.classList.contains("message-skill"))
              && cur.hasAttribute("data-skill-path")) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      }
    };
    for (const c of children) c.parentElement = el;
    return el;
  };

  // 1) R3 P1-1：单气泡内双击/纯文字选中完整名称（cloneContents 仅含内层 Text，无外层 .message-skill）仍应输出富文本 Skill HTML，半选与 0 字符图标仍拒绝
  const nameText = mkText("Open Item");
  const nameSpan = mkEl("SPAN", { class: "inline-skill-name" }, [nameText]);
  const iconSpan = mkEl("SPAN", { class: "inline-skill-icon" }, []);
  const bubbleHost = mkEl("SPAN", {
    class: "inline-skill message-skill",
    "data-skill-name": "open-item",
    "data-skill-path": "/workspace/skills/open-item/SKILL.md",
    "data-skill-display-name": "Open Item"
  }, [iconSpan, nameSpan]);
  const fullInnerRange = {
    collapsed: false,
    commonAncestorContainer: nameText,
    cloneContents: () => mkEl("DIV", {}, [mkText("Open Item")]),
    toString: () => "Open Item"
  };
  const fullInnerRich = serializeRichSkillSelection(fullInnerRange);
  assert.ok(fullInnerRich?.html?.includes('data-skill-name="open-item"'), "单气泡内纯文字全选应通过 commonAncestorContainer 还原富文本 Skill");
  assert.equal(fullInnerRich?.plain, "Open Item");

  const partialInnerRange = {
    collapsed: false,
    commonAncestorContainer: nameText,
    cloneContents: () => mkEl("DIV", {}, [mkText("Open")]),
    toString: () => "Open"
  };
  assert.equal(serializeRichSkillSelection(partialInnerRange), null, "单气泡内仅半选部分名称文字不得还原为完整 Skill");

  const iconOnlyRange = {
    collapsed: false,
    commonAncestorContainer: iconSpan,
    cloneContents: () => mkEl("DIV", {}, []),
    toString: () => ""
  };
  assert.equal(serializeRichSkillSelection(iconOnlyRange), null, "单气泡内仅擦到图标 0 字符不得伪造完整 Skill");

  // 2) R3 P1-2：跨节点拖选仅擦到标签前缘图标/边界产生 0 字符空壳时，序列化器与 HTML 粘贴解析器均必须跳过空壳，绝不凭空伪造整枚 Skill
  const grazedEmptyShell = mkEl("SPAN", {
    class: "inline-skill message-skill",
    "data-skill-name": "open-item",
    "data-skill-path": "/workspace/skills/open-item/SKILL.md",
    "data-skill-display-name": "Open Item"
  }, [mkEl("SPAN", { class: "inline-skill-icon" }, [])]);
  const grazedRange = {
    collapsed: false,
    commonAncestorContainer: mkEl("P", {}, []),
    cloneContents: () => mkEl("DIV", {}, [mkText("hello "), grazedEmptyShell]),
    toString: () => "hello "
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
      "HTML 粘贴遇到 0 字符 .message-skill 图标空壳时必须跳过，不得伪造 Skill 标签"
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
      "//?/UNC/wsl.localhost/Ubuntu/home/u/.codex/skills/review/SKILL.md"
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
  const deseretQuery = rules.readSlashQuery({ value: deseretPrompt, selectionStart: deseretPrompt.length, selectionEnd: deseretPrompt.length });
  const deseretEsc1 = rules.evaluateSlashSuppression(
    { reason: "escaped", start: 0, queryRaw: "𐐀open", rawLen: deseretPrompt.length, tailLen: 0, scope: "s1" },
    deseretQuery,
    { promptText: deseretPrompt, scope: "s1" }
  );
  assert.equal(deseretEsc1.blocked, true, "非 BMP 大小写字母查询 /𐐀open 按 Esc 后必须保持抑制");
  const deseretExtended = "/𐐀open extra";
  const deseretEsc2 = rules.evaluateSlashSuppression(
    deseretEsc1.nextSuppressed,
    rules.readSlashQuery({ value: deseretExtended, selectionStart: deseretExtended.length, selectionEnd: deseretExtended.length }),
    { promptText: deseretExtended, scope: "s1" }
  );
  assert.equal(deseretEsc2.blocked, true, "非 BMP 查询 /𐐀open 继续追加字符后仍须保持 Esc 抑制");
  const deseretShort = "/𐐀ope";
  const deseretEsc3 = rules.evaluateSlashSuppression(
    deseretEsc2.nextSuppressed,
    rules.readSlashQuery({ value: deseretShort, selectionStart: deseretShort.length, selectionEnd: deseretShort.length }),
    { promptText: deseretShort, scope: "s1" }
  );
  assert.equal(deseretEsc3.blocked, false, "非 BMP 查询退格删短后应正常恢复弹出");

  // 6) 方案 A（纯 ProseMirror 内核 + 单源 skill-path.js）架构与防回归契约验收
  const [promptEditorSrc, pmPromptSrc, menuCtrlSrc, composerR5Src] = await Promise.all([
    readFile(new URL("../../assets/harness/features/composer/prompt-editor.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/prosemirror-prompt.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/session-menu-controller.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/composer-editor-bindings.js", import.meta.url), "utf8")
  ]);
  assert.match(promptEditorSrc, /import\s*\{\s*serializeRichSkillSelection\s*\}\s*from\s*"\.\.\/\.\.\/ui\/clipboard\.js"/, "prompt-editor.js 保留非 ProseMirror 节点回退复用 ui/clipboard.js");
  assert.match(promptEditorSrc, /serializePmRangeForClipboard\(ctrl\.view\.state\.doc,\s*pmRange\.from,\s*pmRange\.to,\s*options\)/, "挂载 ProseMirror 时剪贴板必须直接从 AST Slice 序列化");
  assert.doesNotMatch(promptEditorSrc, /function escapeClipboardHtml/, "prompt-editor.js 不得保留重复的旧版剪贴板 HTML 序列化副本");
  assert.match(promptEditorSrc, /export function resolvePromptSelectionRange\(/, "prompt-editor.js 必须导出统一的 resolvePromptSelectionRange");
  assert.match(pmPromptSrc, /textBetween\(0,\s*\$from\.parentOffset,\s*undefined,\s*"\\uFFFC"\)/, "readPmSlashSnapshot 必须使用 \\uFFFC 对象占位符投影隔离内联原子节点（对齐 Codex App TYyY.F）");
  assert.match(pmPromptSrc, /data-composer-inline-atom-selected/, "必须通过 Decoration 插件渲染内联原子选区高亮（对齐 Codex App）");
  assert.match(pmPromptSrc, /atom:\s*true,\s*selectable:\s*false,\s*draggable:\s*false/, "内联原子节点必须配置 atom:true, selectable:false, draggable:false");
  assert.match(menuCtrlSrc, /snapshot\.collapsed === false \? null : readSlashQuery/, "readLiveSlashContext 在非折叠选区时必须阻断 Slash 查询");
  assert.match(composerR5Src, /const cutRange = resolvePromptSelectionRange\(prompt, snapshot\?\.pmRange \|\| snapshot\?\.range, \{ requireNonCollapsed: true \}\)/, "handleContextMenuCut 须解析单一权威非折叠 cutRange");

  // 7) ProseMirror 内核运行时单测：Schema 原子尺寸、invariantsPlugin（Goal/Scheduled 置顶唯一 + 16 项 Skill 去重截断）、AST 纯文本序列化与坐标往返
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
    updateState(nextState) { this.state = nextState; }
    setProps(p) { Object.assign(this.props, p); }
    dispatch(tr) { this.state = this.state.apply(tr); }
    destroy() { this.isDestroyed = true; }
    hasFocus() { return false; }
    focus() {}
  }
  await withHarnessMocks(
    {
      "vendor/prosemirror.esm.js": { ...pmVendor, EditorView: MockEditorView },
      "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn, $: () => null },
      "ui/icons.js": { icon: makeMiniIcon },
      "ui/notice.js": { notice: noop },
      "ui/clipboard.js": { serializeRichSkillSelection },
      "platform.js": { isAndroidContainer: () => false },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneAttachments: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({ selectedSkills: [] }),
        readMainSessionState: () => ({ selectedId: null, thread: null, creating: false }),
      },
      "core/state.js": { pageLeaving: false, session: null },
      "core/stores.js": { recoveryStore: { get: () => null, set: noop, delete: noop } },
      "features/main-navigation.js": { isElvesClient: () => true },
      "features/approval-deck.js": { expandComposerForApprovalEditing: () => false },
      "features/composer/skill-catalog.js": { goalComposerIcon: () => makeMiniEl("span"), setSelectedSkills: noop },
      "features/goal/state.js": { goalComposerAction: noop, setSelectedGoal: noop },
      "features/composer/scheduled-state.js": { scheduledTimeLabel: () => "10:00", setSelectedScheduledAt: noop },
      "features/composer/creation-state.js": { creationBackend: () => "codex", creationInstanceId: () => "", creationProject: () => "" },
      "features/composer/options-state.js": { draftPermissionBackends: new Map(), draftPermissionChoices: new Map() },
      "features/conversation/pending-state.js": { validSkillSelection: s => s },
      "features/queue/state.js": {
        editingQueuedMessage: null,
        getPaneEditingQueuedMessage: () => null,
        queuedEdits: new Map(),
        sanitizeQueuedEdit: v => v,
      },
      "features/session/capabilities.js": { privateInputScope: () => "d1" },
      "features/session/thread-cache.js": { threadEphemeralState: () => ({}) },
      "features/sidebar/deletion-state.js": { threadDeleted: () => false },
    },
    async loader => {
      const pmApi = await loader.importModule("features/composer/prosemirror-prompt.js");
      const promptEditorMod = await loader.importModule("features/composer/prompt-editor.js");
      const draftsMod = await loader.importModule("features/composer/drafts.js");

      const schema = pmApi.promptSchema;
      const skillNode = schema.nodes.skillMention.create({ name: "open-item", path: "/skills/open-item/SKILL.md", displayName: "Open Item" });
      const goalNode = schema.nodes.goalBadge.create();
      const schedNode = schema.nodes.scheduledBadge.create({ sendAtMs: Date.now() + 60_000 });
      assert.equal(skillNode.nodeSize, 1, "skillMention 必须是 nodeSize===1 的原子叶节点");
      assert.equal(goalNode.nodeSize, 1, "goalBadge 必须是 nodeSize===1 的原子叶节点");
      assert.equal(schedNode.nodeSize, 1, "scheduledBadge 必须是 nodeSize===1 的原子叶节点");

      // invariantsPlugin：通过真实 mountProseMirrorPrompt 挂载插件栈；强行插入第 2 枚目标标签、重复 Skill 及第 17 枚 Skill，应被单次 appendTransaction 自动约束合法
      const codexPromptHost = makeMiniEl("div");
      const codexMounted = pmApi.mountProseMirrorPrompt(codexPromptHost, { allowSkills: () => true });
      let invState = pmVendor.EditorState.create({
        doc: pmApi.buildDocFromParts("前文", [], true, null),
        plugins: codexMounted.view.state.plugins
      });
      // 在末尾强插第二枚 goalBadge（pos > 1）
      invState = invState.apply(invState.tr.insert(invState.doc.content.size - 1, schema.nodes.goalBadge.create()));
      let goalCount = 0;
      invState.doc.descendants((node, pos) => {
        if (node.type.name === "goalBadge") { goalCount++; assert.equal(pos, 1, "goalBadge 必须固定在首段起点 pos=1"); }
      });
      assert.equal(goalCount, 1, "invariantsPlugin 必须剔除重复/错位的 goalBadge");

      // P0-1 回归：非 Codex 后端（allowSkills: () => false）的 invariantsPlugin 与 transformPasted(sanitizePastedSlice) 必须强制剥离/降级 skillMention 为纯文本显示名
      const nonCodexHost = makeMiniEl("div");
      const nonCodexMounted = pmApi.mountProseMirrorPrompt(nonCodexHost, { allowSkills: () => false });
      let nonCodexState = pmVendor.EditorState.create({
        doc: pmApi.buildDocFromParts("前文 ", [], false, null),
        plugins: nonCodexMounted.view.state.plugins
      });
      nonCodexState = nonCodexState.apply(nonCodexState.tr.insert(nonCodexState.doc.content.size - 1, skillNode));
      const nonCodexExtracted = pmApi.extractStateFromDoc(nonCodexState.doc);
      assert.equal(nonCodexExtracted.skills.length, 0, "非 Codex 后端文档绝不得保留任何 skillMention 节点");
      assert.equal(nonCodexExtracted.text, "前文 Open Item", "非 Codex 后端降级 skillMention 须保留可读显示名不吞字");
      const dirtyDoc = pmApi.buildDocFromParts("测试", [{ name: "open-item", path: "/skills/open-item/SKILL.md", displayName: "Open Item", _offset: 2 }], true, null);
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
      const plainClip = pmApi.serializePmRangeForClipboard(multiPlainDoc, 1, multiPlainDoc.content.size - 1, { includePlainOnly: true });
      assert.equal(plainClip?.plainOnly, true);
      assert.equal(plainClip?.plain, "line1\nline2", "多行纯文本右键复制须输出单换行而非双换行");

      // P1-6 & 新 P1-1 回归：发送序列化自动剥离 path === "" 的失效 Skill 节点，且 matchingDraft 同步过滤失效 Skill 保证发送后正常清框并保护发后修改
      assert.equal(
        promptEditorMod.composerPrompt("请检查", [
          { name: "broken-skill", path: "", _offset: 0 },
          { name: "good-skill", path: "/skills/good/SKILL.md", _offset: 3 }
        ], false),
        "请检查 $good-skill",
        "发送时必须剥离 path 为空的失效 Skill，避免 Rust 后端 400"
      );
      const sentPayload = { prompt: "hello", skills: undefined, goalMode: false, scheduledAtMs: null, permissionMode: "configured", images: [], files: [] };
      const unresolvedDraft = { text: "hello", skills: [{ name: "gone", path: "", _offset: 0 }], goalMode: null, scheduledAtMs: null, permissionMode: "configured", attachments: [] };
      draftsMod.submittedDrafts.set(sentPayload, { ...unresolvedDraft, skills: unresolvedDraft.skills.map(s => ({ ...s })) });
      assert.equal(draftsMod.matchingDraft(unresolvedDraft, sentPayload), true, "含失效 Skill 的草稿发送成功后 matchingDraft 必须返回 true 以清空输入框与草稿");
      const editedAfterSend = { ...unresolvedDraft, skills: [{ name: "gone", path: "", _offset: 0 }, { name: "gone2", path: "", _offset: 5 }] };
      assert.equal(draftsMod.matchingDraft(editedAfterSend, sentPayload), false, "发送后若用户新增/改动失效 Skill 不得误清草稿");

      // P2-2 回归：skill-path.js 对 file: URI %2e%2e 穿越、%00 NUL 字节、POSIX 路径中混入反斜杠及根路径 /SKILL.md 均严格拦截
      assert.equal(skillPathMod.decodeLocalSkillUri("file:///home/user/%2e%2e/etc/SKILL.md"), "", "file: URI 中的 %2e%2e 不得被 new URL 静默折叠绕过");
      assert.equal(skillPathMod.resolveMessageSkillPath("file:///home/user/%00/SKILL.md", { decodeUri: true }), null, "解码后含 NUL 控制字节必须拒绝");
      assert.equal(skillPathMod.isOpenableSkillPath("/home/user\\foo/SKILL.md"), false, "POSIX 绝对路径中间混入反斜杠必须拒绝");
      assert.equal(skillPathMod.isOpenableSkillPath("/SKILL.md"), false, "无技能目录名的根路径 /SKILL.md 必须拒绝，与 resolveMessageSkillPath 保持一致");
      const userContentCheckSrc = await readFile(new URL("../../assets/harness/features/messages/user-content.js", import.meta.url), "utf8");
      assert.match(userContentCheckSrc, /const messageSkillPathKey = path => canonicalSkillPathKey\(path\)/, "user-content.js 须复用单源 canonicalSkillPathKey");

      // 坐标往返：pmPosToPlainOffset <-> plainOffsetToPmPos 在芯片前后区分清晰
      const beforeChipPos = pmApi.plainOffsetToPmPos(clipDoc, 3, false);
      const afterChipPos = pmApi.plainOffsetToPmPos(clipDoc, 3, true);
      assert.equal(afterChipPos - beforeChipPos, 1, "单个 Skill 原子节点在 ProseMirror 文档坐标中精确占 1 格");
      assert.equal(pmApi.pmPosToPlainOffset(clipDoc, beforeChipPos), 3);
      assert.equal(pmApi.pmPosToPlainOffset(clipDoc, afterChipPos), 3);
    }
  );
});


test("UI-005: 文件右键菜单按文件格式、入口与平台动态隐藏不适用项，且无悬空分隔线", async () => {
  const revealed = [];
  await withHarnessMocks(
    {
      "platform.js": {
        desktopWindowBridge: () => ({ openPreview: noop }),
        isAndroidContainer: () => false,
        openAndroidBrowser: async () => {},
      },
      "workspace-preview.js": { openWorkspacePreviewWindow: noop },
      "ui/notice.js": { notice: noop },
      "ui/clipboard.js": { copyText: noop },
      "ui/popup.js": {
        activePopup: null,
        cancelPendingPopup: () => false,
        openDeferredPopup: () => noop,
        openPopup: noop,
      },
      "core/pane-registry.js": {
        readMainSessionState: () => ({ creating: false, selectedId: "main", thread: { id: "main", cwd: "E:\\repo", instanceId: "codex:local" } }),
      },
      "core/state.js": {
        pageLeaving: false,
        session: { transport: "desktop", readOnly: false, device: { id: "d1" } },
      },
      "features/api.js": { api: async () => ({}) },
      "features/session/capabilities.js": { privateInputScope: value => value?.device?.id },
      "features/session/open-in.js": {
        applicationIcon: name => name,
        fileOpenInMenu: path => ({
          disabled: false,
          submenu: [],
          revealFile: () => revealed.push(path),
          openTarget: noop,
        }),
      },
      "features/quotes/model.js": { normalizeWorkspaceRelativePath: p => p },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedSessionView: null },
    },
    async loader => {
      const { buildFileContextMenuOptions } = await loader.importModule("features/local-files.js");
      const build = (overrides = {}) => buildFileContextMenuOptions({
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
        ...overrides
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
      assert.ok(!values(build({ path: "docs/spec.pdf", android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"), "PDF Android 隐藏浏览器打开");

      // 3. 非 Android 只读远程隐藏浏览器打开；Android >4 MiB 或新建页无 threadId 隐藏浏览器打开
      assert.ok(!values(build({ path: "docs/index.html", android: false, readOnly: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        "非 Android 只读远程隐藏浏览器打开");
      assert.ok(!values(build({ path: "assets/large.png", size: 5 * 1024 * 1024, android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        "Android 超 4 MiB 图片隐藏浏览器打开");
      assert.ok(!values(build({ path: "docs/index.html", android: true, canOpenBrowser: false, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        "Android 新建页无 threadId 隐藏浏览器打开");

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
      const outside = build({ path: "C:/Users/u/.codex/config.toml", fullPath: "C:/Users/u/.codex/config.toml", relativePath: "" });
      assert.deepEqual(values(outside), ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath"]);
      const missingProbed = build({
        path: "docs/missing.html",
        capabilities: { exists: false, canPreview: false, canOpenBrowserDesktop: false, canOpenBrowserAndroid: false, canReveal: false, canOpenIn: false, openInCategory: "none" }
      });
      assert.deepEqual(values(missingProbed), ["copyPath", "copyRelativePath"]);
      assert.equal(missingProbed[0].separatorBefore, undefined, "磁盘已删正文引用无悬空分隔线");
      // revealFile 优先走 opening.revealFile 直发 fileManager，不依赖 open-in-targets 包含 fileManager
      code.find(i => i.value === "revealFile").action();
      assert.deepEqual(revealed, ["src/app.ts"]);
    },
    { globals: { matchMedia: () => ({ matches: true }) } }
  );
});


test("UI-005: 异步能力探测支持 180ms 单帧直出、3s 缓存、慢网兜底原位刷新、子菜单冻结与取消防竞态", async () => {
  const apiCalls = [], opened = [], rendered = [], timers = new Map();
  let nextTimer = 0;
  const docListeners = new Map();
  const body = makeMiniEl("body");
  let popupModRef = null;
  const origBodyAppend = body.append.bind(body);
  body.append = (...items) => {
    origBodyAppend(...items);
    for (const item of items) {
      if (item?.id === "active-popup" && popupModRef?.activePopup) {
        const list = popupModRef.activePopup.list;
        const origReplace = list.replaceChildren.bind(list);
        let firstRender = true;
        list.replaceChildren = (...children) => {
          origReplace(...children);
          if (firstRender) {
            firstRender = false;
          } else {
            rendered.push({ values: Array.from(popupModRef.activePopup?.trigger?.menuOptions || [], o => o.value) });
          }
        };
        opened.push({
          trigger: popupModRef.activePopup.trigger,
          position: popupModRef.activePopup.position,
          values: Array.from(popupModRef.activePopup.trigger.menuOptions || [], o => o.value),
        });
      }
    }
  };
  const doc = {
    body,
    activeElement: null,
    documentElement: makeMiniEl("html"),
    createElement: tag => makeMiniEl(tag),
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (name, fn, opts) => {
      const entry = { fn, opts };
      docListeners.set(name, [...(docListeners.get(name) || []), entry]);
      opts?.signal?.addEventListener?.("abort", () => {
        docListeners.set(name, (docListeners.get(name) || []).filter(item => item !== entry));
      });
    },
    removeEventListener: noop,
  };
  await withHarnessMocks(
    {
      "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn, $: () => null },
      "ui/icons.js": { icon: makeMiniIcon },
      "ui/notice.js": { notice: noop },
      "ui/clipboard.js": { copyText: noop },
      "platform.js": { desktopWindowBridge: () => null, isAndroidContainer: () => false, openAndroidBrowser: async () => {} },
      "workspace-preview.js": { openWorkspacePreviewWindow: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({ creating: false, selectedId: "t1", thread: null }) },
      "core/state.js": {
        pageLeaving: false,
        session: { transport: "desktop", readOnly: false, device: { id: "d1" }, capabilities: { workspaceFileCapabilities: true } },
      },
      "features/api.js": {
        api: async (path, payload, _opts, signal) => {
          const def = deferred();
          apiCalls.push({ path, payload, signal, def });
          return def.promise;
        },
      },
      "features/session/capabilities.js": { privateInputScope: value => value?.device?.id },
      "features/session/open-in.js": { applicationIcon: name => name, fileOpenInMenu: () => null },
      "features/quotes/model.js": { normalizeWorkspaceRelativePath: p => p },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedSessionView: null },
    },
    async loader => {
      const [popupMod, localFilesMod] = await Promise.all([
        loader.importModule("ui/popup.js"),
        loader.importModule("features/local-files.js"),
      ]);
      popupModRef = popupMod;

      const makeTrigger = () => {
        const trigger = makeMiniEl("button");
        trigger.menuOptions = [];
        return trigger;
      };
      const buildOptions = caps => localFilesMod.buildFileContextMenuOptions({
        path: "assets/fake.svg", kind: "file", capabilities: caps,
        onOpenFile: () => {}, onOpenBrowser: () => {},
        opening: { disabled: false, submenu: [], revealFile: () => {} },
        fullPath: "E:\\repo\\assets\\fake.svg", relativePath: "assets/fake.svg"
      });

      // 1. 快速返回（<180ms）：单帧弹出服务端实测结果（例如不安全 SVG 隐藏预览与浏览器），不闪现兜底菜单
      const t1 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t1, position: { x: 10, y: 20 }, owns: () => true, buildOptions,
        probe: { cacheKey: "k1", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } }
      });
      assert.equal(opened.length, 0, "等待探测期间先不弹兜底菜单");
      assert.equal(popupMod.hasPendingPopup(), true);
      assert.equal(apiCalls.length, 1);
      assert.equal(apiCalls[0].path, "/api/workspace/file-capabilities");
      apiCalls[0].def.resolve({
        ok: true, exists: true, canPreview: false, canOpenBrowserDesktop: false, canOpenBrowserAndroid: false,
        canReveal: true, canOpenIn: true, openInCategory: "text", size: 120
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(opened.length, 1);
      assert.equal(popupMod.hasPendingPopup(), false);
      assert.deepEqual(opened[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 2. 3 秒内缓存命中：同步弹出且不再重复请求后端
      const t2 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t2, position: { x: 15, y: 25 }, owns: () => true, buildOptions,
        probe: { cacheKey: "k1", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } }
      });
      assert.equal(opened.length, 2);
      assert.equal(apiCalls.length, 1, "命中缓存不得重复请求");
      assert.deepEqual(opened[1].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 3. 慢网（超过 180ms）：先按静态兜底展开，后端到达后通过 renderPopup({ skipUnchanged: true }) 原位刷新
      localFilesMod.invalidateFileMenuCapabilities();
      const t3 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t3, position: { x: 30, y: 40 }, owns: () => true, buildOptions,
        probe: { cacheKey: "k-slow", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } }
      });
      assert.equal(apiCalls.length, 2);
      const timerEntry = [...timers.values()].at(-1);
      assert.equal(timerEntry.ms, 180);
      timerEntry.fn();
      assert.equal(opened.length, 3, "超过 180ms 先展开静态兜底菜单");
      assert.ok(opened[2].values.includes("openFile"), "静态兜底先按 .svg 放行");
      apiCalls[1].def.resolve({
        ok: true, exists: true, canPreview: false, canOpenBrowserDesktop: false, canOpenBrowserAndroid: false,
        canReveal: true, canOpenIn: true, openInCategory: "text", size: 120
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(rendered.length, 1);
      assert.deepEqual(rendered[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"], "后端实测返回后原位刷新为准确项");
      assert.deepEqual(popupMod.activePopup.choices.map(o => o.value), ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 3b. 慢网兜底后若用户已展开二级子菜单：冻结迟到原位刷新，不打断子菜单导航
      localFilesMod.invalidateFileMenuCapabilities();
      const t3b = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t3b, position: { x: 35, y: 45 }, owns: () => true, buildOptions,
        probe: { cacheKey: "k-slow-sub", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } }
      });
      assert.equal(apiCalls.length, 3);
      [...timers.values()].at(-1).fn();
      assert.equal(opened.length, 4);
      popupMod.activePopup.submenu = { value: "openIn", source: makeMiniEl("button"), node: makeMiniEl("div") };
      apiCalls[2].def.resolve({
        ok: true, exists: true, canPreview: false, canOpenBrowserDesktop: false, canOpenBrowserAndroid: false,
        canReveal: true, canOpenIn: true, openInCategory: "text", size: 120
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(rendered.length, 1, "已展开二级子菜单时冻结迟到原位刷新");

      // 4. 等待期间主动取消：中止在途请求且迟到返回绝不弹出幽灵菜单
      localFilesMod.invalidateFileMenuCapabilities();
      const t4 = makeTrigger();
      const cancel = localFilesMod.openPopupWithFileCapabilities({
        trigger: t4, position: { x: 50, y: 60 }, owns: () => true, buildOptions,
        probe: { cacheKey: "k-cancel", payload: { threadId: "t1", kind: "file", path: "assets/fake.svg" } }
      });
      assert.equal(apiCalls.length, 4);
      cancel();
      assert.equal(apiCalls[3].signal.aborted, true, "取消后应立即 abort 探测请求");
      apiCalls[3].def.resolve({
        ok: true, exists: true, canPreview: true, canOpenBrowserDesktop: true, canOpenBrowserAndroid: true,
        canReveal: true, canOpenIn: true, openInCategory: "text", size: 120
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(opened.length, 4, "已取消的迟到响应不得再弹出菜单");
      popupMod.closePopup();
    },
    {
      globals: {
        document: doc,
        window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
        setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
        clearTimeout: id => { timers.delete(id); },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: noop,
      },
    }
  );
});


test("UI-005: 正文引用左键与右键菜单方案 A 解耦，不可预览文件左键仍进文件页展示友好提示，旧菜单/禁用态不绕过校验", async () => {
  const opened = [], contextMenus = [];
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
    addEventListener(name, cb) { this.events.set(name, [...(this.events.get(name) || []), cb]); }
  };
  let menuItems = [
    { value: "revealFile", disabled: false, action: () => {} },
    { value: "copyPath", disabled: false, action: () => {} }
  ];
  await withHarnessMocks(
    {
      "ui/icons.js": { icon: name => name },
      "ui/popup.js": { activePopup: null, openPopup: noop, closePopup: noop },
    },
    async loader => {
      const { bindLocalFileReferences } = await loader.importModule("markdown.js");
      bindLocalFileReferences({ querySelectorAll: () => [link] }, {
        openFile: (path, line) => opened.push([path, line]),
        getMenuOptions: () => menuItems,
        openContextMenu: (trigger, path, line, pos, onOpen) => {
          contextMenus.push({ trigger, path, line, pos });
          onOpen?.();
          return () => { cancelCalled += 1; };
        }
      });
      const fire = (name, extra = {}) => {
        const ev = { button: 0, isPrimary: true, clientX: 12, clientY: 24,
          preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra };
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
        { value: "copyPath", disabled: true, action: () => {} }
      ];
      fire("click");
      assert.equal(opened.length, 1, "归属失效全禁用菜单时左键不能绕过校验");
      // 显式禁用 openFile 时同样不得绕过
      menuItems = [
        { value: "openFile", disabled: true, action: () => opened.push(["should-not-run"]) },
        { value: "copyPath", disabled: false, action: () => {} }
      ];
      fire("click");
      assert.equal(opened.length, 1, "显式禁用 openFile 时不能绕过限制");
    },
    {
      globals: {
        document: { addEventListener: noop, removeEventListener: noop, querySelectorAll: () => [] },
        window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
      },
    }
  );
});


test("UI-005: fileOpenInMenu.revealFile 直接打开 File Explorer，不请求 open-in-targets 也不覆盖首选应用", async () => {
  const requests = [], localDisk = new Map([['elves-open-in-v1:["d1","E:/repo"]', "vscode"]]);
  const sessionDisk = new Map();
  await withHarnessMocks(
    {
      "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn },
      "ui/icons.js": { icon: makeMiniIcon },
      "ui/notice.js": { notice: noop },
      "ui/dialog.js": { confirmAction: async () => true },
      "ui/popup.js": { activePopup: null, closePopup: noop, openPopup: noop, renderPopup: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({ selectedId: "thread-1", thread: null, creating: false }) },
      "core/state.js": {
        nativeConnectionVersion: 1,
        pageLeaving: false,
        session: { transport: "desktop", readOnly: false, device: { id: "d1" }, capabilities: { workspaceOpenIn: true } },
        sidebar: { threads: [], archived: [], projects: [] },
      },
      "core/util.js": { randomId: () => "req-reveal-1" },
      "channels.js": { validateRemoteReceipt: (response, requestId) => ({ state: "completed", requestId, result: response }) },
      "core/actions.js": { reloadThread: async () => {} },
      "features/api.js": {
        api: async (path, payload) => {
          requests.push({ path, payload });
          if (path === "/api/workspace/open-in") return { ok: true, target: payload.target, label: "File Explorer", foreground: true };
          throw new Error(`unexpected api: ${path}`);
        },
      },
      "features/session/capabilities.js": {
        privateInputScope: value => value?.device?.id || null,
        threadReadOnlyApartFromOwnership: () => false,
      },
      "features/session/related-state.js": { relatedSessionView: null },
      "features/session/thread-cache.js": { currentThreadDisplay: () => null },
    },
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
        sessionStorage: { getItem: k => sessionDisk.get(k) ?? null, setItem: (k, v) => sessionDisk.set(k, v), removeItem: k => sessionDisk.delete(k) },
        localStorage: { getItem: k => localDisk.get(k) ?? null, setItem: (k, v) => localDisk.set(k, v) },
      },
    }
  );
});


test("UI-005 架构收敛与多轮审查回归：工作区只读单表1:1同步、统一异步弹层与Esc仲裁、触屏长按去重与子菜单保护", async () => {
  // 1. 单一工作区只读端点真源表（WORKSPACE_READ_ENDPOINTS）在 JS / Rust / dev-harness.mjs 之间 1:1 同步
  const { WORKSPACE_READ_ENDPOINTS, WORKSPACE_READ_ENDPOINT_BY_PATH } = await import("../../assets/harness/channels.js");
  const apiSource = await readFile(new URL("../../assets/harness/features/api.js", import.meta.url), "utf8");
  const channelsSource = await readFile(new URL("../../assets/harness/channels.js", import.meta.url), "utf8");
  const rustHttpApiSource = await readFile(new URL("../../crates/elves-harness/src/http_api.rs", import.meta.url), "utf8");
  const rustChannelsSource = await readFile(new URL("../../crates/elves-harness/src/channels.rs", import.meta.url), "utf8");
  const devHarnessSource = await readFile(new URL("../../scripts/dev-harness.mjs", import.meta.url), "utf8");
  const androidOriginSource = await readFile(new URL("../../apps/elves-android/app/src/main/java/com/junxin367/elves/ServiceOrigin.java", import.meta.url), "utf8");
  assert.ok(WORKSPACE_READ_ENDPOINTS.length >= 9);
  const fcEntry = WORKSPACE_READ_ENDPOINT_BY_PATH.get("/api/workspace/file-capabilities");
  assert.deepEqual(fcEntry, {
    path: "/api/workspace/file-capabilities",
    wsAction: "workspace/file-capabilities",
    timeoutMs: 45000,
    secondaryAllowed: true
  });
  assert.match(apiSource, /const workspaceReadEndpoint = WORKSPACE_READ_ENDPOINT_BY_PATH\.get\(path\)/, "api.js 必须消费单一工作区只读端点真源表");
  assert.match(channelsSource, /WORKSPACE_READ_ENDPOINT_BY_PATH\.has\(pathname\)/, "channels.js HTTP 只读白名单必须消费单一端点表");
  assert.match(channelsSource, /WORKSPACE_READ_ENDPOINTS\.filter\(entry => entry\.secondaryAllowed\)/, "channels.js 次通道 WS 白名单必须消费单一端点表");
  for (const entry of WORKSPACE_READ_ENDPOINTS) {
    assert.ok(rustHttpApiSource.includes(`"${entry.path}"`), `http_api.rs HTTP 路由缺少 ${entry.path}`);
    assert.ok(rustHttpApiSource.includes(`"${entry.wsAction}" => Some((Method::POST, "${entry.path}"))`), `http_api.rs ws_rpc_http_mapping 缺少 ${entry.wsAction}`);
    assert.ok(rustChannelsSource.includes(`"${entry.path}"`), `channels.rs WORKSPACE_READ_PATHS 缺少 ${entry.path}`);
    assert.ok(devHarnessSource.includes(`"${entry.path}"`), `dev-harness.mjs 缺少 ${entry.path}`);
    assert.ok(androidOriginSource.includes(`"${entry.path}"`), `Android ServiceOrigin.java 缺少 ${entry.path}`);
  }

  // 2. ui/popup.js::openDeferredPopup + core/overlay-coordinator.js 统一等待期取消、Esc 仲裁、scroll 取消与兜底点击保活
  const popupSource = await readFile(new URL("../../assets/harness/ui/popup.js", import.meta.url), "utf8");
  const apiCalls = [], opened = [], rendered = [], timers = new Map();
  let nextTimer = 0;
  let openDialogNode = null;
  const docListeners = new Map(), winListeners = new Map();
  const addListener = map => (name, fn, opts) => {
    const entry = { fn, opts };
    map.set(name, [...(map.get(name) || []), entry]);
    opts?.signal?.addEventListener?.("abort", () => {
      map.set(name, (map.get(name) || []).filter(item => item !== entry));
    });
  };
  const fireListeners = (map, name, event = {}) => {
    for (const entry of [...(map.get(name) || [])]) {
      entry.fn(event);
      if (entry.opts?.once) map.set(name, (map.get(name) || []).filter(item => item !== entry));
    }
  };
  const body = makeMiniEl("body");
  let popupModRef = null;
  const origBodyAppend = body.append.bind(body);
  body.append = (...items) => {
    origBodyAppend(...items);
    for (const item of items) {
      if (item?.id === "active-popup" && popupModRef?.activePopup) {
        const list = popupModRef.activePopup.list;
        const origReplace = list.replaceChildren.bind(list);
        let firstRender = true;
        list.replaceChildren = (...children) => {
          origReplace(...children);
          if (firstRender) {
            firstRender = false;
          } else {
            rendered.push({ values: Array.from(popupModRef.activePopup?.trigger?.menuOptions || [], o => o.value) });
          }
        };
        opened.push(Array.from(popupModRef.activePopup.trigger.menuOptions || [], o => o.value));
      }
    }
  };
  const doc = {
    body,
    activeElement: null,
    documentElement: makeMiniEl("html"),
    createElement: tag => makeMiniEl(tag),
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    addEventListener: addListener(docListeners),
    removeEventListener: noop,
    querySelector: sel => (sel === "dialog[open]" ? openDialogNode : null),
    querySelectorAll: () => [],
  };
  await withHarnessMocks(
    {
      "ui/dom.js": { element: makeMiniEl, button: makeMiniBtn, $: () => null },
      "ui/icons.js": { icon: makeMiniIcon },
      "ui/notice.js": { notice: noop },
      "ui/clipboard.js": { copyText: noop },
      "ui/datetime.js": {
        activeDateTimePicker: null,
        closeDateTimePicker: noop,
        isDateTimeOwnedPopup: () => false,
      },
      "platform.js": { desktopWindowBridge: () => null, isAndroidContainer: () => false, openAndroidBrowser: async () => {} },
      "workspace-preview.js": { openWorkspacePreviewWindow: noop },
      "core/pane-registry.js": {
        conversationPaneFromNode: () => null,
        getAllRegisteredConversationPanes: () => [],
        readMainSessionState: () => ({ creating: false, selectedId: "t1", thread: null }),
      },
      "core/state.js": {
        pageLeaving: false,
        session: { transport: "desktop", readOnly: false, device: { id: "d1" }, capabilities: { workspaceFileCapabilities: true } },
      },
      "features/api.js": {
        api: async (_path, _payload, _opts, signal) => {
          const def = deferred();
          apiCalls.push({ signal, def });
          return def.promise;
        },
      },
      "features/session/capabilities.js": { privateInputScope: value => value?.device?.id },
      "features/session/open-in.js": { applicationIcon: name => name, fileOpenInMenu: () => null },
      "features/quotes/model.js": { normalizeWorkspaceRelativePath: p => p },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedSessionView: null },
    },
    async loader => {
      const [popupMod, overlayMod, localFilesMod] = await Promise.all([
        loader.importModule("ui/popup.js"),
        loader.importModule("core/overlay-coordinator.js"),
        loader.importModule("features/local-files.js"),
      ]);
      popupModRef = popupMod;

      const makeTrigger = () => {
        const trigger = makeMiniEl("button");
        trigger.menuOptions = [];
        return trigger;
      };
      const buildOptions = caps => localFilesMod.buildFileContextMenuOptions({
        path: "assets/test.svg", kind: "file", capabilities: caps,
        onOpenFile: () => {}, onOpenBrowser: () => {},
        opening: { disabled: false, submenu: [], revealFile: () => {} },
        fullPath: "E:\\repo\\assets\\test.svg", relativePath: "assets/test.svg"
      });

      // 2a. 等待窗内通过 overlay-coordinator 单一 Esc 仲裁取消并消费事件；外部 dialog[open] 遮挡时取消但不吞掉 dialog Esc
      const t1 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t1, owns: () => true, buildOptions,
        probe: { cacheKey: "r1-esc", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
      });
      assert.equal(popupMod.hasPendingPopup(), true);
      const escEvent = {
        key: "Escape", defaultPrevented: false, prevented: false, stoppedImmediate: false,
        preventDefault() { this.prevented = true; this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stoppedImmediate = true; }
      };
      assert.equal(overlayMod.handleOverlayEscape(escEvent, { kinds: ["popup"], capture: true }), true);
      assert.equal(apiCalls[0].signal.aborted, true, "overlay-coordinator Esc 仲裁须立即取消待展开探测");
      assert.equal(escEvent.prevented, true, "等待窗内 Esc 须 preventDefault 避免穿透收起右侧面板");
      assert.equal(escEvent.stoppedImmediate, true, "等待窗内 Esc 须 stopImmediatePropagation");

      // 外部模态框遮挡时取消探测但不吞掉 Esc
      const t1b = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t1b, owns: () => true, buildOptions,
        probe: { cacheKey: "r1-esc-dlg", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
      });
      openDialogNode = { id: "external-modal" };
      const dlgEsc = {
        key: "Escape", defaultPrevented: false, prevented: false, stoppedImmediate: false,
        preventDefault() { this.prevented = true; this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stoppedImmediate = true; }
      };
      assert.equal(overlayMod.handleOverlayEscape(dlgEsc, { kinds: ["popup"], capture: true }), false);
      assert.equal(apiCalls[1].signal.aborted, true, "被模态框遮挡时仍须取消待展开探测");
      assert.equal(dlgEsc.prevented, false, "不得吞掉外部模态框自身的 Esc");
      openDialogNode = null;

      // 2b. 等待期仅在包含触发器的滚动容器或文档根滚动时取消，流式输出自动滚屏（无关容器）不得误吞右键菜单；
      // 且 focusin 落回 pendingPopup.trigger 自身时，overlay-coordinator.dismissOverlaysOutside 不得误取消。
      const t2 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t2, owns: () => true, buildOptions,
        probe: { cacheKey: "r1-scroll", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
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
        trigger: t2Chat, cancelOnScroll: false, owns: () => true, buildOptions,
        onOpen: () => { onOpenCalls += 1; },
        probe: { cacheKey: "r2-chat-scroll", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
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
        trigger: t3, owns: () => true, buildOptions,
        probe: { cacheKey: "r1-fallback", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
      });
      [...timers.values()].at(-1).fn(); // 触发 180ms 兜底弹出
      assert.equal(opened.length, 1);
      fireListeners(docListeners, "pointerdown", {}); // 模拟点击已展开菜单内部
      assert.equal(apiCalls[4].signal.aborted, false, "兜底弹出后点击菜单内部不得误杀在途探测");
      apiCalls[4].def.resolve({
        ok: true, exists: true, canPreview: false, canOpenBrowserDesktop: false, canOpenBrowserAndroid: false,
        canReveal: true, canOpenIn: true, openInCategory: "text", size: 64
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(rendered.length, 1);
      assert.deepEqual(rendered[0].values, ["revealFile", "openIn", "copyPath", "copyRelativePath"]);

      // 2d. 外部 closePopup 触发 cancelPendingPopup(null)：取消在途探测
      const t4 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t4, owns: () => true, buildOptions,
        probe: { cacheKey: "r1-close", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
      });
      popupMod.closePopup();
      assert.equal(apiCalls[5].signal.aborted, true, "closePopup 应取消待展开探测");

      // 3. inferFallbackFileMenuCapabilities 尺寸阈值与 status="deleted" 对齐后端
      const emptySvg = localFilesMod.inferFallbackFileMenuCapabilities({ path: "a.svg", kind: "file", size: 0 });
      assert.equal(emptySvg.canPreview, false);
      assert.equal(emptySvg.canOpenBrowserDesktop, false);
      const bigSvg = localFilesMod.inferFallbackFileMenuCapabilities({ path: "a.svg", kind: "file", size: 5 * 1024 * 1024 });
      assert.equal(bigSvg.canPreview, false);
      assert.equal(bigSvg.canOpenBrowserDesktop, false);
      const hugePdf = localFilesMod.inferFallbackFileMenuCapabilities({ path: "a.pdf", kind: "file", size: 40 * 1024 * 1024 });
      assert.equal(hugePdf.canPreview, false);
      assert.equal(hugePdf.canOpenBrowserDesktop, true);
      const hugeImg = localFilesMod.inferFallbackFileMenuCapabilities({ path: "photo.jpg", kind: "file", size: 70 * 1024 * 1024 });
      assert.equal(hugeImg.canPreview, false);
      assert.equal(hugeImg.canOpenBrowserDesktop, true);
      assert.equal(hugeImg.canOpenBrowserAndroid, false);
      const deletedWord = localFilesMod.inferFallbackFileMenuCapabilities({ path: "a.ts", kind: "change", status: "deleted" });
      assert.equal(deletedWord.exists, false);
      assert.equal(deletedWord.canPreview, true);
      assert.equal(deletedWord.canReveal, false);

      // cancelPendingFileContextMenu 仅在确实处于等待窗时返回 true，不误吞无关 Esc
      assert.equal(localFilesMod.cancelPendingFileContextMenu(), false, "无待展开探测时返回 false");
      const t5 = makeTrigger();
      localFilesMod.openPopupWithFileCapabilities({
        trigger: t5, owns: () => true, buildOptions,
        probe: { cacheKey: "r2-esc-ret", payload: { threadId: "t1", kind: "file", path: "assets/test.svg" } }
      });
      assert.equal(localFilesMod.cancelPendingFileContextMenu(), true, "等待窗内取消应返回 true 供 Esc 消费");
      assert.equal(localFilesMod.cancelPendingFileContextMenu(), false, "重复取消返回 false");
      popupMod.closePopup();
    },
    {
      globals: {
        document: doc,
        window: { innerWidth: 1280, innerHeight: 800, addEventListener: addListener(winListeners), removeEventListener: noop },
        setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
        clearTimeout: id => timers.delete(id),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: noop,
      },
    }
  );

  // 4. markdown.js 触屏长按后补发 contextmenu 不重复弹窗
  let openMenuCount = 0;
  const mdTimers = new Map();
  let mdTimerId = 0;
  const mdLink = {
    dataset: { localFilePath: "src/app.ts" }, textContent: "app.ts", isConnected: true,
    classList: { contains: () => false }, events: new Map(), setAttribute() {}, querySelector: () => null,
    addEventListener(name, cb) { this.events.set(name, [...(this.events.get(name) || []), cb]); }
  };
  await withHarnessMocks(
    {
      "ui/icons.js": { icon: name => name },
      "ui/popup.js": { activePopup: null, openPopup: noop, closePopup: noop },
    },
    async loader => {
      const { bindLocalFileReferences } = await loader.importModule("markdown.js");
      bindLocalFileReferences({ querySelectorAll: () => [mdLink] }, {
        openContextMenu: () => { openMenuCount += 1; }
      });
      const fireMd = (name, extra = {}) => {
        const ev = { button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: 20,
          preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra };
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
        setTimeout: fn => { mdTimers.set(++mdTimerId, fn); return mdTimerId; },
        clearTimeout: id => mdTimers.delete(id),
      },
    }
  );

  // 5. popup.js 静态契约：隐藏/inert 触发器拒执行点击，且子菜单失焦回退父菜单同时保护存活子菜单焦点不抢焦
  assert.match(popupSource, /trigger\.closest\?\.\("\[hidden\],\[inert\]"\)/, "popup.js 点击执行前须拦截已隐藏/inert 的触发器");
  assert.match(popupSource, /submenu\?\.node\?\.contains\?\.\(document\.activeElement\)/, "popup.js 重绘移除子菜单时须接管子菜单内焦点");
  assert.match(popupSource, /const focusStillInSubmenu\s*=\s*!!activePopup\.submenu\?\.node\?\.contains\?\.\(document\.activeElement\)/,
    "popup.js 重绘时若子菜单仍存活且焦点仍在子菜单内，不得抢回父菜单焦点触发 onfocus 强关子菜单");

  // 6. 第 2 轮审查回归：selection.js 切会话/欢迎页无条件关弹层；session-files/session-tools Esc 礼让弹层与待展开探测；Android 文件/变更浏览器打开传相对路径
  const selectionSource = await readFile(new URL("../../assets/harness/features/conversation/selection.js", import.meta.url), "utf8");
  assert.match(selectionSource, /cancelMessageEdit\(\{ focus: false \}\);\s*\n\s*closePopup\(\);/, "切换会话必须无条件关闭旧右键弹层");
  assert.match(selectionSource, /export function showWelcome\([^\n]*\)\s*\{\s*\n\s*closePopup\(\);/, "进入欢迎页必须关闭旧右键弹层");
  const sessionFilesSource = await readFile(new URL("../../assets/harness/session-files.js", import.meta.url), "utf8");
  const [sessionToolsSource, changesPagesSource, readerTabsSource] = await Promise.all([
    readFile(new URL("../../assets/harness/session-tools.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-tools/changes-pages.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/session-tools/reader-tabs.js", import.meta.url), "utf8"),
  ]);
  assert.match(sessionFilesSource, /if \(typeof activePopup !== "undefined" && activePopup\) return;/, "全屏文件页 Esc 须礼让已打开弹层/子菜单");
  assert.match(sessionFilesSource, /if \(typeof cancelPendingPopup === "function" && cancelPendingPopup\(\)\)/, "全屏文件页 Esc 须先消费待展开探测");
  assert.match(changesPagesSource, /if \(typeof activePopup !== "undefined" && activePopup\) return;/, "全屏变更页 Esc 须礼让已打开弹层/子菜单");
  assert.match(devHarnessSource, /\\\/api\\\/workspace\\\/media\\\/\[a-fA-F0-9\]\{64\}\(\?:\\\/poster\)\?/, "dev-harness.mjs 须放行预览产生的媒体与封面资源路由");
  assert.match(sessionFilesSource, /const isOwned = trigger => !!trigger && screens\.some\(screen => screen\?\.contains\?\.\(trigger\)\)/, "文件面板局部清理仅取消归属自身的 pendingPopup 并保留外部 pendingPopup");
  assert.match(readerTabsSource, /function closeRecordsPopup\(records\)/, "关闭标签仅关闭归属被关闭标签的弹层");
  assert.match(readerTabsSource, /if \(context === currentContext\) closeRecordsPopup\(\[record\]\);/, "closeTab 后台标签关闭不得误杀当前面板弹层");
  assert.match(readerTabsSource, /if \(context === currentContext\) closeRecordsPopup\(targets\);/, "closeTabs 后台标签关闭不得误杀当前面板弹层");
  assert.match(changesPagesSource, /const isOwned = trigger => !!trigger\s*\n\s*&& \(panel\?\.contains\?\.\(trigger\) === true \|\| detailPanel\?\.contains\?\.\(trigger\) === true\)/, "变更面板局部清理仅取消归属自身的 pendingPopup");
  assert.match(sessionToolsSource, /if \(currentContext === context\) closePanelPopup\(\);/, "removeThreadContext 移除视图前须先关当前面板弹层");
  assert.match(changesPagesSource, /dispose\(\)\s*\{\s*\n\s*if \(disposed\) return;\s*\n\s*closeOwnedChangePopup\(\);/, "变更页销毁时须先清理归属弹层");
});


test("问答与审核重构：文档流停靠、问答展开/收起均叠在排队上、两行紧凑输入区与三态联动、多题步进与双端拆分按钮", async () => {
  const sheet = loadHarnessCss();
  const [
    composerSrc,
    approvalFocusSrc,
    editorBindingsSrc,
    sendCtrlSrc,
    auxCtrlSrc,
    scheduledSrc,
    menuCtrlSrc,
    pendingSrc,
    attachmentsSrc,
    textMenuSrc,
    dialogSrc,
    pageLifecycleSrc,
    mainNavSrc,
    sidePanelSrc,
    queuedEditSrc,
  ] = await Promise.all([
    readHarnessAsset("features/composer/session-composer.js"),
    readHarnessAsset("features/composer/composer-approval-focus.js"),
    readHarnessAsset("features/composer/composer-editor-bindings.js"),
    readHarnessAsset("features/composer/session-send-controller.js"),
    readHarnessAsset("features/composer/session-aux-controller.js"),
    readHarnessAsset("features/composer/scheduled-message.js"),
    readHarnessAsset("features/composer/session-menu-controller.js"),
    readHarnessAsset("features/conversation/pending.js"),
    readHarnessAsset("attachments.js"),
    readHarnessAsset("ui/text-context-menu.js"),
    readHarnessAsset("ui/dialog.js"),
    readHarnessAsset("features/session/page-lifecycle.js"),
    readHarnessAsset("features/main-navigation.js"),
    readHarnessAsset("features/session/side-panel.js"),
    readHarnessAsset("features/queue/queued-edit.js"),
  ]);
  const deckModule = await import(new URL("../../assets/harness/features/approval-deck.js", import.meta.url));
  const rulesModule = await import(new URL("../../assets/harness/features/composer/composer-rules.js", import.meta.url));

  // 1) CSS 静态契约：文档流停靠、问答展开与收起均叠压在队列上并裁剪溢出、两行紧凑态 max(24px,1.7em) 适配大字号、
  //    PC 顶层 fixed 拆分菜单与手机 body 底部操作表、手机单行 34px 拆分底栏，且降级类名零 :has() 依赖
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap", "display", "grid"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap", "grid-template-columns", /^minmax\(0,\s*1fr\)$/), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap", "align-items", "end"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap > .composer-context", "z-index", "2"), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap > .composer-context", "max-height", "36px", { important: true }), true);
  assert.equal(sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap > .composer-context", "overflow", "hidden", { important: true }), true);
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap.is-approval-collapsed > .composer-context", "max-height", "24px", { important: true }),
    true
  );
  assert.equal(
    sheet.hasDeclaration(".composer-dock-stage.is-qa-overlap.is-approval-collapsed > .composer-context", "margin-inline", "18px", { important: true }),
    true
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
  const cardMaxHeights = sheet.getDeclarationValues(".composer-dock-stage .approval-card", "max-height", { media: null });
  assert.ok(
    cardMaxHeights.length >= 2
      && /^min\(360px,\s*46vh,\s*var\(--approval-available-height,\s*46vh\)\)$/.test(cardMaxHeights[0])
      && /^min\(360px,\s*46dvh,\s*var\(--approval-available-height,\s*46dvh\)\)$/.test(cardMaxHeights.at(-1))
  );
  // 同名属性回退链：var(--hover) 在前、color-mix 在后
  const checkedOptionBgs = sheet.getDeclarationValues(".composer-dock-stage .question-option.is-checked", "background");
  assert.ok(checkedOptionBgs.length >= 2 && checkedOptionBgs[0] === "var(--hover)" && /^color-mix\(/.test(checkedOptionBgs.at(-1)));
  assert.equal(
    sheet.hasDeclaration(
      ".composer .prompt-editor",
      "transition",
      /^height 240ms cubic-bezier\(0?\.22,\s*1,\s*0?\.36,\s*1\),\s*min-height 240ms cubic-bezier\(0?\.22,\s*1,\s*0?\.36,\s*1\),\s*max-height 240ms cubic-bezier\(0?\.22,\s*1,\s*0?\.36,\s*1\)$/,
      { media: null }
    ),
    true
  );
  assert.equal(sheet.hasDeclaration(".composer-draft-badge", "position", "absolute"), true);
  assert.equal(sheet.hasDeclaration(".composer-draft-badge", "bottom", "2px"), true);
  assert.equal(sheet.hasDeclaration(".composer-draft-badge", "right", "4px"), true);
  assert.equal(
    sheet.hasDeclaration(
      ".approval-actions.approval-actions--split .approval-mobile-more-btn",
      "display",
      "inline-grid",
      { media: "(max-width: 760px), (hover: none) and (pointer: coarse)" }
    ),
    true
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
      `旧 WebView 兼容规则不得混写 :has()：${selector}`
    );
  }

  // 2) session-composer.js / composer-approval-focus.js / composer-editor-bindings.js / send-controller / side-panel 联动契约：
  //    弹窗展开压缩两行、手动/点击输入框恢复 80px、Esc 接入 overlay-coordinator、成功发送回调恢复卡片、程序性聚焦不误折叠
  assert.match(approvalFocusSrc, /composerDockStage\.classList\.toggle\("is-qa-overlap",\s*hasRequests && isQuestion\)/);
  assert.match(approvalFocusSrc, /composerDockStage\.classList\.toggle\("is-approval-collapsed",\s*collapsed\)/);
  assert.match(approvalFocusSrc, /form\.classList\.toggle\("is-compact-for-approval",\s*compactComposer\)/);
  assert.match(approvalFocusSrc, /if \(getApprovalPanelMode\(approvalArea\) !== "composer-focus"\) return;/);
  assert.match(approvalFocusSrc, /kind:\s*"approval-composer-focus"/);
  assert.match(approvalFocusSrc, /if \(reason === "outside"\) return false;/);
  assert.match(approvalFocusSrc, /if \(document\.querySelector\?\.\("dialog\[open\]"\)\) return false;/);
  assert.match(composerSrc, /clearSubmittedInput:\s*\(payload,\s*opts\)\s*=>\s*sendController\.clearSubmittedInput\(payload,\s*opts\)/);
  assert.match(composerSrc, /closeMenus:\s*opts\s*=>\s*\{\s*approvalFocus\.closeOverlays\(\);/);
  assert.match(approvalFocusSrc, /closeOverlays:\s*\(\)\s*=>\s*\{\s*closeApprovalDeckOverlays\(approvalArea\);/);
  assert.match(approvalFocusSrc, /onHidden:\s*\(\)\s*=>\s*\{[\s\S]*?getApprovalPanelMode\(approvalArea\) === "composer-focus"[\s\S]*?setApprovalPanelMode\(approvalArea,\s*"card"\)/);
  assert.match(composerSrc, /onSubmittedCleared:\s*\(\)\s*=>/);
  assert.match(approvalFocusSrc, /onSubmittedCleared:\s*\(\)\s*=>/);
  assert.match(sendCtrlSrc, /onSubmittedCleared\?\.\(\)/);
  assert.match(sendCtrlSrc, /focusPromptEditor\(prompt,\s*\{\s*intent:\s*"passive-restore"/);
  assert.match(sendCtrlSrc, /pane\.bindingEpoch === startEpoch && currentThreadId\(\) === startThreadId/);
  assert.match(queuedEditSrc, /focusPromptEditor\(promptEl,\s*\{\s*intent:\s*"user-edit",\s*selectEnd:\s*true\s*\}\)/);
  assert.match(queuedEditSrc, /focusPromptEditor\(promptEl,\s*\{\s*intent:\s*"passive-restore"/);
  assert.match(auxCtrlSrc, /intent:\s*restore \? "user-edit" : "passive-restore"/);
  assert.match(auxCtrlSrc, /focusPromptEditor\(prompt,\s*\{\s*intent:\s*"user-edit",\s*canTakeFocus\s*\}\)/);
  assert.match(scheduledSrc, /focusPromptEditor\(restore\.prompt,\s*\{\s*intent:\s*"user-edit"/);
  assert.match(scheduledSrc, /focusPromptEditor\(mainPrompt,\s*\{\s*intent:\s*"passive-restore"\s*\}\)/);
  assert.match(scheduledSrc, /intent:\s*interactive \? "user-edit" : "passive-restore"/);
  assert.match(pendingSrc, /applyScheduledMessageWithdrawal\(current,\s*receipt\.result,\s*\{\s*interactive:\s*false\s*\}\)/);
  assert.match(menuCtrlSrc, /if \(reason === "escape"\) focusPromptEditor\(prompt,\s*\{\s*intent:\s*"passive-restore",\s*canTakeFocus\s*\}\)/);
  assert.match(attachmentsSrc, /focusPrompt:\s*null|focusPrompt\s*=\s*null/);
  assert.match(attachmentsSrc, /focusPrompt\(\{\s*intent:\s*"user-edit",\s*requireFocusGuard:\s*false\s*\}\)/);
  assert.match(textMenuSrc, /element\?\.focusForContextMenu/);
  assert.match(dialogSrc, /function restoreDialogReturnFocus\(target\)/);
  assert.match(approvalFocusSrc, /!composerArea\.closest\?\.\("\[hidden\],\[inert\]"\)/);
  assert.match(approvalFocusSrc, /event\.target === prompt && form\.classList\.contains\("is-compact-for-approval"\)/);
  assert.match(editorBindingsSrc, /prompt\.focusForContextMenu\s*=/);
  assert.match(composerSrc, /focusPrompt:\s*\(\{\s*intent\s*=\s*"passive-restore",\s*requireFocusGuard\s*=\s*true\s*\}\s*=\s*\{\}\)\s*=>\s*\n?\s*focusPromptEditor/);
  assert.match(pageLifecycleSrc, /prompt\._approvalBlurring \|\| prompt\.closest\?\.\("\.composer\.is-compact-for-approval"\)/);
  assert.match(pageLifecycleSrc, /focusPromptEditor\(prompt,\s*\{\s*intent:\s*"passive-restore"/);
  assert.match(approvalFocusSrc, /blurPromptForApproval\(prompt\)/);
  assert.match(editorBindingsSrc, /expandComposerForApprovalEditing\(approvalArea\)/);
  assert.match(mainNavSrc, /closeAllApprovalDeckOverlays\(\)/);
  assert.match(mainNavSrc, /restoreAllComposerFocusApprovalDecks\(\)/);
  assert.match(sidePanelSrc, /currentPrompt\?\.closest\?\.\("\.composer\.is-compact-for-approval"\)/);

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
          setSelection(sel) { this._sel = sel; return this; },
          setMeta() { return this; },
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
    {
      "vendor/prosemirror.esm.js": {
        TextSelection: {
          create: (_doc, from, to) => {
            selections.push({ start: recordedRange.start, end: recordedRange.end, after: recordedRange.after });
            return { from, to };
          },
        },
        closeHistory: noop,
      },
      "platform.js": { isAndroidContainer: () => false },
      "ui/clipboard.js": { serializeRichSkillSelection: () => null },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({ selectedSkills: [] }),
        readMainSessionState: () => ({ selectedId: null, thread: null }),
      },
      "core/state.js": { pageLeaving: false, session: null },
      "features/main-navigation.js": { isElvesClient: () => true },
      "features/approval-deck.js": {
        expandComposerForApprovalEditing: area => {
          expandedApprovalAreas += 1;
          if (area?.canExpand !== false) compactMode = false;
          return true;
        },
      },
      "features/composer/skill-catalog.js": { setSelectedSkills: noop },
      "features/goal/state.js": { setSelectedGoal: noop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/session/capabilities.js": { privateInputScope: () => "d1" },
      "features/composer/prosemirror-prompt.js": {
        buildDocFromParts: noop,
        buildPlainTextSlice: noop,
        clampInlinePos: (_doc, pos) => pos,
        createFileMentionChipElement: noop,
        createInlineQuoteChipElement: noop,
        createSkillChipElement: noop,
        destroyProseMirrorPrompt: noop,
        docToPlainText: () => "",
        docTokenPlacements: () => [],
        extractStateFromDoc: () => ({ text: "", skills: [] }),
        getPromptPmView: node => (node === compactPrompt ? pmStubState : null),
        insertPmFileMentionAtCaret: noop,
        insertPmFileMentionAtRange: noop,
        insertPmGoalAtSlash: noop,
        insertPmInlineQuoteAtCaret: noop,
        insertPmInlineQuoteAtRange: noop,
        insertPmSkillAtSlash: noop,
        mountProseMirrorPrompt: noop,
        pastePmCodexSkills: noop,
        pastePmInlineMentions: noop,
        plainOffsetToPmPos: (_doc, offset, after) => {
          if (recordedRange.start === null) {
            recordedRange = { start: offset, end: offset, after };
          } else {
            recordedRange.end = offset;
            recordedRange.after = after;
          }
          return offset;
        },
        pmFileMentionNodeKey: () => "",
        pmInlineQuoteNodeKey: () => "",
        pmPosToPlainOffset: () => 0,
        pmSkillNodeKey: () => "",
        pmTokensBeforePos: () => [],
        readPmSlashSnapshot: () => null,
        removePmInlineQuoteById: noop,
        resolvePmDocRange: () => null,
        serializePmRangeForClipboard: () => null,
        syncDomSelectionToView: noop,
        syncPmSkillMentions: noop,
        syncPromptEmptyClasses: noop,
      },
    },
    async loader => {
      const editorMod = await loader.importModule("features/composer/prompt-editor.js");
      editorMod.resizeEditorInput(compactPrompt);
      assert.equal(compactPrompt.style.height, "", "两行紧凑态必须清空内联高度，交由 CSS 紧凑高度控制与过渡");
      assert.equal(compactPrompt.style.overflowY, "hidden");
      assert.equal(compactPrompt.scrollTop, 0, "两行紧凑态应归零 scrollTop 露出第一行草稿");
      assert.equal(editorMod.focusPromptEnd(compactPrompt, { allowEmpty: true }), false, "弹窗展开处于两行紧凑态时，切会话等程序性聚焦不得误焦点导致卡片自动收起");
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
    }
  );

  // 4) setPromptSelection：编辑器已获焦且非输入法组合期间须显式调用 view.focus() 强制同步 DOM 选区，
  //    避免失焦期间插入 goalBadge 后 state.selection 相等导致 updateStateInner 跳过 domSel.sync()、光标滞留目标标签左侧。
  let pmDispatches = 0;
  let pmFocusSyncs = 0;
  let pmHasFocus = true;
  let pmComposing = false;
  let ctrlComposing = false;
  const mockPromptNode = {
    isConnected: true,
    contains: () => false,
    ownerDocument: null,
  };
  const mockDoc = { activeElement: mockPromptNode, body: {}, documentElement: {} };
  mockPromptNode.ownerDocument = mockDoc;
  const mockTr = {
    setSelection() { return this; },
    setMeta() { return this; },
  };
  const mockPmCtrl = {
    isComposing: () => ctrlComposing,
    view: {
      isDestroyed: false,
      get composing() { return pmComposing; },
      state: { doc: { content: { size: 4 } }, tr: mockTr },
      hasFocus: () => pmHasFocus,
      dispatch() { pmDispatches += 1; },
      focus() { pmFocusSyncs += 1; },
    },
  };
  await withHarnessMocks(
    {
      "vendor/prosemirror.esm.js": {
        TextSelection: { create: (_doc, from, to) => ({ from, to }) },
        closeHistory: noop,
      },
      "platform.js": { isAndroidContainer: () => false },
      "ui/clipboard.js": { serializeRichSkillSelection: () => null },
      "core/pane-registry.js": {
        canMainPaneTakeFocus: () => true,
        conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
        getMainPaneComposer: () => null,
        getMainPaneRef: () => null,
        readMainComposerState: () => ({ selectedSkills: [] }),
        readMainSessionState: () => ({ selectedId: null, thread: null }),
      },
      "core/state.js": { pageLeaving: false, session: null },
      "features/main-navigation.js": { isElvesClient: () => true },
      "features/approval-deck.js": { expandComposerForApprovalEditing: () => false },
      "features/composer/skill-catalog.js": { setSelectedSkills: noop },
      "features/goal/state.js": { setSelectedGoal: noop },
      "features/composer/scheduled-state.js": { setSelectedScheduledAt: noop },
      "features/session/capabilities.js": { privateInputScope: () => "d1" },
      "features/composer/prosemirror-prompt.js": {
        buildDocFromParts: noop,
        buildPlainTextSlice: noop,
        clampInlinePos: (_doc, pos) => pos,
        createFileMentionChipElement: noop,
        createInlineQuoteChipElement: noop,
        createSkillChipElement: noop,
        destroyProseMirrorPrompt: noop,
        docToPlainText: () => "",
        docTokenPlacements: () => [],
        extractStateFromDoc: () => ({ text: "", skills: [] }),
        getPromptPmView: () => mockPmCtrl,
        insertPmFileMentionAtCaret: noop,
        insertPmFileMentionAtRange: noop,
        insertPmGoalAtSlash: noop,
        insertPmInlineQuoteAtCaret: noop,
        insertPmInlineQuoteAtRange: noop,
        insertPmSkillAtSlash: noop,
        mountProseMirrorPrompt: noop,
        pastePmCodexSkills: noop,
        pastePmInlineMentions: noop,
        plainOffsetToPmPos: () => 2,
        pmFileMentionNodeKey: () => "",
        pmInlineQuoteNodeKey: () => "",
        pmPosToPlainOffset: () => 0,
        pmSkillNodeKey: () => "",
        pmTokensBeforePos: () => [],
        readPmSlashSnapshot: () => null,
        removePmInlineQuoteById: noop,
        resolvePmDocRange: () => null,
        serializePmRangeForClipboard: () => null,
        syncDomSelectionToView: noop,
        syncPmSkillMentions: noop,
        syncPromptEmptyClasses: noop,
      },
    },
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
    {
      globals: {
        document: mockDoc,
        window: { getSelection: () => ({ isCollapsed: true, rangeCount: 0 }) },
      },
    }
  );

  // 4) fitFloatingApprovalArea 在文档流 .composer-dock-stage 下动态保留正文阅读高度，且 --approval-lift 固定 0px
  const stageStyles = new Map();
  const fakeAnchor = { getBoundingClientRect: () => ({ height: 80 }) };
  const fakeQueue = { hidden: false, getBoundingClientRect: () => ({ height: 68 }) };
  const fakeArea = { querySelector: sel => sel === ".composer-anchor" ? fakeAnchor : null };
  const fakeStage = {
    classList: { contains: name => name === "composer-dock-stage" || name === "is-qa-overlap" },
    closest: sel => sel === ".composer-area" ? fakeArea : null,
    querySelector: sel => sel === ".composer-context" ? fakeQueue : null,
  };
  const prevWin = globalThis.window;
  globalThis.window = { innerHeight: 760, visualViewport: { offsetTop: 0, height: 760 } };
  try {
    const flowRoot = {
      isConnected: true,
      childElementCount: 1,
      parentElement: fakeStage,
      style: {
        setProperty: (k, v) => stageStyles.set(k, v),
        removeProperty() {},
      },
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
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      isConnected: true,
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); for (const t of String(v || "").split(/\s+/).filter(Boolean)) classes.add(t); },
      classList: {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
        toggle: (x, force) => { const on = force === undefined ? !classes.has(x) : Boolean(force); on ? classes.add(x) : classes.delete(x); return on; },
      },
      dataset: {},
      children: [],
      parentNode: null,
      parentElement: null,
      hidden: false,
      disabled: false,
      textContent: text,
      type: "",
      style: {},
      get childElementCount() { return this.children.length; },
      get firstElementChild() { return this.children[0] || null; },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      getBoundingClientRect: () => ({ left: 400, right: 560, top: 620, bottom: 652, width: 160, height: 32 }),
      addEventListener(type, fn, capture = false) {
        const list = listeners.get(type) || [];
        list.push({ fn, capture: Boolean(capture) });
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(type, list.filter(item => item.fn !== fn));
      },
      dispatchEvent(ev) {
        for (const item of [...(listeners.get(ev.type) || [])]) {
          item.fn(ev);
          if (ev._stoppedImmediate) break;
        }
      },
      append(...items) {
        for (const item of items) {
          if (!item || typeof item === "string") continue;
          if (item.parentNode) item.remove();
          item.parentNode = this; item.parentElement = this;
          this.children.push(item);
        }
      },
      prepend(...items) {
        for (const item of [...items].reverse()) {
          if (!item || typeof item === "string") continue;
          if (item.parentNode) item.remove();
          item.parentNode = this; item.parentElement = this;
          this.children.unshift(item);
        }
      },
      before(...items) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        for (const item of items) {
          if (item.parentNode) item.remove();
          item.parentNode = this.parentNode; item.parentElement = this.parentNode;
          this.parentNode.children.splice(idx, 0, item);
        }
      },
      remove() {
        if (!this.parentNode) return;
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null; this.parentElement = null;
      },
      replaceChildren(...items) {
        for (const old of [...this.children]) { old.parentNode = null; old.parentElement = null; }
        this.children = [];
        this.append(...items);
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c.contains?.(target));
      },
      closest() { return null; },
      click() { this.onclick?.({ preventDefault() {}, stopPropagation() {} }); },
      querySelectorAll(sel) {
        const parts = sel.split(",").map(s => s.trim()).filter(Boolean);
        const matchesOne = (el, s) => {
          const tagMatch = /^([a-z]+)?((?:\.[a-zA-Z0-9_-]+)*)$/.exec(s);
          if (!tagMatch) return false;
          const [, tagName, clsStr] = tagMatch;
          if (tagName && el.tagName !== tagName.toUpperCase()) return false;
          if (clsStr) {
            for (const c of clsStr.slice(1).split(".")) {
              if (!el.classList.contains(c)) return false;
            }
          }
          return true;
        };
        const out = [];
        const walk = cur => {
          for (const ch of cur.children) {
            if (parts.some(p => matchesOne(ch, p))) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return node;
  }
  const prevDoc = globalThis.document;
  const prevWinDeck = globalThis.window;
  const mockBody = makeMockNode("body");
  let mockOpenDialog = null;
  const winListeners = new Map();
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      winListeners.set(type, [...(winListeners.get(type) || []), fn]);
    },
    removeEventListener(type, fn) {
      winListeners.set(type, (winListeners.get(type) || []).filter(f => f !== fn));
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
    const panelEvents = [];
    root._onApprovalPanelChange = e => panelEvents.push(e);

    // 5a) 两题异步问答：默认仅显示第 1 题、回车提交被拦截转为下一题、末题恢复原提交按钮
    const qaCard = makeMockNode("section", "approval-card question-card");
    qaCard.remoteRequestKey = '["t1","item/tool/requestUserInput","q1"]';
    qaCard.remoteRequestSignature = "qa-sig-1";
    const asyncForm = makeMockNode("form", "async-question-form");
    const header = makeMockNode("div", "question-card-header");
    header.append(makeMockNode("strong", "question-card-title", "Codex 需要你回答"), makeMockNode("span", "question-count-pill", "共 2 题"));
    const f1 = makeMockNode("div", "question-field");
    f1.append(makeMockNode("span", "question-field-title", "第一题：是否满意两行紧凑输入框？"));
    const f2 = makeMockNode("div", "question-field");
    f2.append(makeMockNode("span", "question-field-title", "第二题：是否保留底部统计行？"));
    const footer = makeMockNode("div", "question-footer");
    const qaActions = makeMockNode("div", "approval-actions question-actions");
    const submitBtn = makeMockNode("button", "ui-button ui-button--primary primary ui-button--sm", "提交回答");
    submitBtn.type = "submit";
    qaActions.append(submitBtn);
    footer.append(qaActions);
    asyncForm.append(f1, f2, footer);
    qaCard.append(header, asyncForm);

    const qaReq = { id: "q1", method: "item/tool/requestUserInput", params: {} };
    deckModule.applyCompactApprovalDeck(root, [qaCard], [qaReq]);
    assert.equal(header.hidden, true, "存在具体问题字段时须隐藏冗余的“XXX 需要你回答”独立标题行");
    assert.equal(qaCard.classList.contains("has-inline-question-row"), true);
    assert.ok(f1.querySelector(".approval-deck-controls"), "步进与收起控制须直接内联到当前活跃第 1 题行右侧");
    assert.equal(f2.querySelector(".approval-deck-controls"), null);
    assert.equal(f1.hidden, false, "默认显示第 1 题");
    assert.equal(f2.hidden, true, "多题单步默认隐藏第 2 题");
    assert.equal(submitBtn.hidden, true, "非末题隐藏原提交按钮改由下一题推进");
    const nextBtn = qaActions.querySelector(".approval-step-next-btn");
    assert.ok(nextBtn && nextBtn.classList.contains("primary"), "非末题应渲染带 primary 类的“下一题”按钮");
    assert.equal(panelEvents.at(-1).isQuestion, true);
    assert.equal(panelEvents.at(-1).mode, "card");

    // 异步表单在第 1 题触发隐式 submit -> 必须被拦截并推进至第 2 题
    const fakeSubmitEv = {
      type: "submit",
      prevented: false,
      _stoppedImmediate: false,
      preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { this._stoppedImmediate = true; },
    };
    asyncForm.dispatchEvent(fakeSubmitEv);
    assert.equal(fakeSubmitEv.prevented, true, "非末题表单 submit 必须被拦截转为步进下一题");
    assert.equal(f1.hidden, true);
    assert.equal(f2.hidden, false);
    assert.ok(f2.querySelector(".approval-deck-controls"), "切到第 2 题后步进与收起控制须跟随内联至第 2 题行右侧");
    assert.equal(f1.querySelector(".approval-deck-controls"), null);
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

    // 点击右上角收起按钮 -> 进入 manual-collapse 且显示 38px 胶囊
    const collapseBtn = qaCard.querySelector(".approval-deck-collapse-btn");
    assert.ok(collapseBtn, "卡片右上角必须存在收起按钮");
    collapseBtn.click();
    assert.equal(deckModule.getApprovalPanelMode(root), "manual-collapse");
    assert.equal(root.classList.contains("is-approval-collapsed"), true);
    assert.equal(panelEvents.at(-1).mode, "manual-collapse");
    const pill = root.querySelector(".approval-collapsed-pill");
    assert.ok(pill, "收起后必须渲染 38px 胶囊条");
    assert.match(pill.querySelector(".approval-collapsed-text").textContent, /待回答：第二题/);

    // 点击胶囊展开 -> 回到 card 模式
    pill.click();
    assert.equal(deckModule.getApprovalPanelMode(root), "card");
    assert.equal(root.classList.contains("is-approval-collapsed"), false);

    // 只读无权限问答卡（无 .question-field）：须保留原标题行兜底并挂载收起控制（使用独立面板 root 不干扰 5a 步骤记忆）
    const roRoot = makeMockNode("div", "approval-area");
    const roQaCard = makeMockNode("section", "approval-card question-card");
    roQaCard.remoteRequestKey = '["t1","item/tool/requestUserInput","q-ro"]';
    roQaCard.remoteRequestSignature = "qa-sig-ro";
    const roHeader = makeMockNode("div", "question-card-header");
    roHeader.append(makeMockNode("strong", "question-card-title", "Antigravity 需要你回答"));
    roQaCard.append(roHeader, makeMockNode("small", "muted", "此设备没有问答回复权限"));
    deckModule.applyCompactApprovalDeck(roRoot, [roQaCard], [{ id: "q-ro", method: "item/tool/requestUserInput", params: {} }]);
    assert.equal(roHeader.hidden, false, "无具体问题字段（如只读无权限）时须保留标题行兜底");
    assert.ok(roHeader.querySelector(".approval-deck-controls"), "只读无权限兜底态须在标题行右侧挂载收起按钮");
    deckModule.resetApprovalPanelState(roRoot, { dispose: true });

    // questionLeadText 须过滤 AGY 通用英文占位句（含单数 The agent has a question.），但保留真实自然语言说明
    const elicitationModule = await import(new URL("../../assets/harness/features/elicitation-form.js", import.meta.url));
    assert.equal(elicitationModule.questionLeadText({ message: "The agent has a question." }, "item/tool/requestUserInput"), "");
    assert.equal(elicitationModule.questionLeadText({ message: "The agent has 2 questions." }, "item/tool/requestUserInput"), "");
    assert.equal(elicitationModule.questionLeadText({ message: "The agent has questions." }, "item/tool/requestUserInput"), "");
    assert.equal(elicitationModule.questionLeadText({ reason: "请选择发布策略" }, "item/tool/requestUserInput"), "请选择发布策略");

    // 5b) 命令审批 + 并发多请求：并存双级导航（项 1/2 + 题 2/2）、拆分菜单挂载 document.body、切换请求自动关闭旧菜单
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
    const navButtons = qaCard.querySelectorAll(".approval-deck-icon-btn");
    assert.equal(navButtons.length, 4, "并发多请求+多题问答必须同时提供请求切换(2)与题号切换(2)共 4 个方向按钮");
    const pillBadge = root.querySelector(".approval-collapsed-badge");
    assert.equal(pillBadge?.textContent, "项 1/2 · 题 2/2");

    // 切到第 2 项（命令审批）并验证 PC 顶层 body 挂载拆分菜单
    navButtons[1].click(); // 下一项待处理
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
    const escEv1 = {
      key: "Escape", prevented: false, stopped: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    assert.equal(overlayModule.handleOverlayEscape(escEv1), true, "approval-menu 消费 Esc 必须返回 true 阻止穿透中断/返回");
    assert.equal(escEv1.prevented, true);
    assert.equal(mockBody.querySelectorAll(".approval-split-menu").length, 0);

    caret.click();
    mockOpenDialog = makeMockNode("dialog");
    const escEv2 = {
      key: "Escape", prevented: false, stopped: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
    };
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
    cmdCardRebuilt.getBoundingClientRect = () => ({ left: 200, right: 600, top: 300, bottom: 560, width: 400, height: 260 });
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
});


test("问答与审核重构：多题问答点击当前题选项后从最后一次点击起 3 秒自动进入下一题，覆盖重置/取消/防误跳边界", async () => {
  function makeMockNode(tag, className = "", text = "") {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      isConnected: true,
      get className() { return [...classes].join(" "); },
      set className(v) { classes.clear(); for (const t of String(v || "").split(/\s+/).filter(Boolean)) classes.add(t); },
      classList: {
        add: (...xs) => xs.forEach(x => classes.add(x)),
        remove: (...xs) => xs.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
        toggle: (x, force) => { const on = force === undefined ? !classes.has(x) : Boolean(force); on ? classes.add(x) : classes.delete(x); return on; },
      },
      dataset: {},
      children: [],
      parentNode: null,
      parentElement: null,
      hidden: false,
      disabled: false,
      checked: false,
      value: "",
      textContent: text,
      type: "",
      style: {},
      get childElementCount() { return this.children.length; },
      get firstElementChild() { return this.children[0] || null; },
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
        listeners.set(type, list.filter(item => item.fn !== fn));
      },
      dispatchEvent(ev) {
        const event = {
          target: this,
          bubbles: true,
          _stopped: false,
          _stoppedImmediate: false,
          preventDefault() {},
          stopPropagation() { this._stopped = true; },
          stopImmediatePropagation() { this._stopped = true; this._stoppedImmediate = true; },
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
      _listeners: listeners,
      append(...items) {
        for (const item of items) {
          if (!item || typeof item === "string") continue;
          if (item.parentNode) item.remove();
          item.parentNode = this; item.parentElement = this;
          this.children.push(item);
        }
      },
      prepend(...items) {
        for (const item of [...items].reverse()) {
          if (!item || typeof item === "string") continue;
          if (item.parentNode) item.remove();
          item.parentNode = this; item.parentElement = this;
          this.children.unshift(item);
        }
      },
      before(...items) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        for (const item of items) {
          if (item.parentNode) item.remove();
          item.parentNode = this.parentNode; item.parentElement = this.parentNode;
          this.parentNode.children.splice(idx, 0, item);
        }
      },
      remove() {
        if (!this.parentNode) return;
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null; this.parentElement = null;
      },
      replaceChildren(...items) {
        for (const old of [...this.children]) { old.parentNode = null; old.parentElement = null; }
        this.children = [];
        this.append(...items);
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c.contains?.(target));
      },
      click() {
        const ev = {
          type: "click",
          target: this,
          bubbles: true,
          _stopped: false,
          preventDefault() {},
          stopPropagation() { this._stopped = true; },
        };
        this.onclick?.(ev);
        if (!ev._stopped) this.dispatchEvent(ev);
      },
      querySelectorAll(sel) {
        const parts = sel.split(",").map(s => s.trim()).filter(Boolean);
        const matchesOne = (el, s) => {
          const tagMatch = /^([a-z]+)?((?:\.[a-zA-Z0-9_-]+)*)$/.exec(s);
          if (!tagMatch) return false;
          const [, tagName, clsStr] = tagMatch;
          if (tagName && el.tagName !== tagName.toUpperCase()) return false;
          if (clsStr) {
            for (const c of clsStr.slice(1).split(".")) {
              if (!el.classList.contains(c)) return false;
            }
          }
          return true;
        };
        const out = [];
        const walk = cur => {
          for (const ch of cur.children) {
            if (parts.some(p => matchesOne(ch, p))) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return node;
  }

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
  globalThis.clearTimeout = id => { timers.delete(id); };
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
      docListeners.set(type, list.filter(item => !(item.fn === fn && item.capture === Boolean(capture))));
    },
    dispatch(type, ev = {}) {
      for (const item of [...(docListeners.get(type) || [])]) item.fn(ev);
    },
    querySelector: () => null,
    body: makeMockNode("body"),
  };

  try {
    const deckModule = await import(new URL("../../assets/harness/features/approval-deck.js", import.meta.url));
    const root = makeMockNode("div", "approval-area");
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

    // 8) Codex 异步多题（role="group" + .question-field-head + <label class="async-question-option"><input type="radio">）
    //    支持点击标签及键盘 change 触发 3 秒自动跳题，且不使用非法 div>legend 嵌套
    const asyncCard = makeMockNode("section", "approval-card question-card");
    asyncCard.remoteRequestKey = '["t1","remote/requestUserInputAsync","q-async"]';
    asyncCard.remoteRequestSignature = "qa-async-1";
    const asyncForm = makeMockNode("form", "async-question-form");
    const af1 = makeMockNode("div", "async-question-field question-field");
    af1.setAttribute("role", "group");
    af1.setAttribute("aria-label", "异步第 1 题");
    const af1Head = makeMockNode("div", "question-field-head");
    af1Head.append(makeMockNode("span", "question-field-title", "异步第 1 题"));
    af1.append(af1Head);
    const radioLabel1 = makeMockNode("label", "async-question-option question-option");
    const radio1 = makeMockNode("input"); radio1.type = "radio"; radio1.checked = true;
    const radioCopy1 = makeMockNode("span", "question-option-label", "异步选项 1");
    radioLabel1.append(radio1, radioCopy1);
    af1.append(radioLabel1);
    const af2 = makeMockNode("div", "async-question-field question-field");
    af2.setAttribute("role", "group");
    af2.setAttribute("aria-label", "异步第 2 题");
    const af2Head = makeMockNode("div", "question-field-head");
    af2Head.append(makeMockNode("span", "question-field-title", "异步第 2 题"));
    af2.append(af2Head);
    asyncForm.append(af1, af2);
    asyncCard.append(makeMockNode("div", "question-card-header"), asyncForm);
    deckModule.applyCompactApprovalDeck(root, [asyncCard], [{ id: "q-async", method: "remote/requestUserInputAsync", params: {} }]);
    assert.equal(af1.hidden, false);
    assert.equal(af2.hidden, true);
    radioCopy1.click();
    assert.equal(timers.size, 1, "点击 Codex 异步单选标签子文本应启动 3 秒自动跳题计时");
    advanceClock(3000);
    assert.equal(af1.hidden, true);
    assert.equal(af2.hidden, false, "Codex 异步第 1 题满 3 秒应自动进入第 2 题");

    // 8b) 键盘切换 radio（change 事件）同样触发 3 秒自动跳题；input 事件与点击密码输入包装器须取消计时
    asyncCard._jumpToQuestionIndex(0);
    radio1.dispatchEvent({ type: "change", target: radio1, bubbles: true });
    assert.equal(timers.size, 1, "键盘触发 radio change 应启动 3 秒自动跳题计时");
    const secretWrap = makeMockNode("div", "question-secret-wrap");
    const secretInput = makeMockNode("input", "question-input"); secretInput.type = "password";
    const secretToggle = makeMockNode("button", "ui-input-action-btn");
    secretWrap.append(secretInput, secretToggle);
    af1.append(secretWrap);
    secretToggle.click();
    assert.equal(timers.size, 0, "点击密码输入框内显隐按钮须立即取消自动跳题计时");
    radio1.dispatchEvent({ type: "change", target: radio1, bubbles: true });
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
    deckModule.applyCompactApprovalDeck(root, [leadCard], [
      { id: "q-lead", method: "item/tool/requestUserInput", params: {} },
    ]);
    deckModule.applyCompactApprovalDeck(root, [leadCard, asyncCard], [
      { id: "q-lead", method: "item/tool/requestUserInput", params: {} },
      { id: "q-async", method: "remote/requestUserInputAsync", params: {} },
    ]);
    assert.ok(leadCard.querySelector(".approval-deck-lead-row")?.querySelector(".approval-deck-controls"), "含业务导语的多题问答控件须挂载在导语行右侧");
    // 真实 createQuestionOptionRow 集成触发：点击后切请求应取消计时
    l1Opt.click();
    assert.equal(timers.size, 1, "真实 createQuestionOptionRow 按钮点击应启动 3 秒自动跳题");
    const navButtons = leadCard.querySelectorAll("button.approval-deck-icon-btn");
    const nextReqBtn = navButtons.find(b => b.getAttribute("aria-label") === "下一项待处理");
    assert.ok(nextReqBtn);
    nextReqBtn.click();
    assert.equal(timers.size, 0, "切换至另一待处理请求必须取消前一项的自动跳题计时");

    // 切回 leadCard：祖先 hidden/inert（模拟主导航切页未主动调用取消的兜底）与 document.hidden 均阻断跳题
    const prevReqBtn = asyncCard.querySelectorAll("button.approval-deck-icon-btn").find(b => b.getAttribute("aria-label") === "上一项待处理");
    assert.ok(prevReqBtn);
    prevReqBtn.click();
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
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});


test("方案 2：无协议头公网域名不误判为本地路径，且支持正文隐式文件引用批量存在性校验与原位定态", async () => {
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
    "javascript%3aalert(1)/a.md"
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
    ["file:///E:/repo/a.md", "E:/repo/a.md"]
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
      addHook(name, fn) { hooks.push([name, fn]); },
      sanitize: html => html,
    }),
  });
  const domainHtml = fixture.markdown(
    "`antigravity.google/docs/changelog.md` 与 github.com/a/b/README.md 以及 [变更](antigravity.google/docs/changelog.md)"
  );
  assert.doesNotMatch(domainHtml, /data-local-file-path|data-pending-file-path|local-file-reference/);
  assert.match(domainHtml, /<code>antigravity\.google\/docs\/changelog\.md<\/code>/);
  assert.match(domainHtml, /github\.com\/a\/b\/README\.md/);

  const verdicts = new Map([["src/exists.ts", true], ["src/missing.ts", false]]);
  const verifiedHtml = fixture.markdown(
    "`src/exists.ts:9` `src/missing.ts` `src/pending.ts#L5` path/to/pending.md [显式](src/explicit.ts)",
    [],
    { verifyImplicitFileRefs: true, resolveImplicitFileRef: path => verdicts.get(path) ?? null }
  );
  assert.match(verifiedHtml, /class="local-file-reference message-file-reference message-file-reference--implicit message-file-reference--code"[^>]*data-local-file-path="src\/exists\.ts" data-local-file-line="9"[^>]*><span class="message-file-label">src\/exists\.ts:9<\/span>/,
    "已存在缓存直接一步渲染隐式文件链接并保留原完整路径文本与代码样式");
  assert.match(verifiedHtml, /<code>src\/missing\.ts<\/code>/, "已知不存在的行内代码恢复普通 code");
  assert.match(verifiedHtml, /<code class="pending-file-reference" data-pending-file-path="src\/pending\.ts" data-pending-file-line="5">src\/pending\.ts#L5<\/code>/);
  assert.match(verifiedHtml, /<span class="pending-file-reference" data-pending-file-path="path\/to\/pending\.md">path\/to\/pending\.md<\/span>/);
  assert.match(verifiedHtml, /data-local-file-path="src\/explicit\.ts"[^>]*><span class="message-file-label">显式<\/span>/, "显式 Markdown 本地链接仍直接渲染");
  // 纯文本行号范围 #L12-L20 完整纳入单个候选节点，不被拆碎成 #L12 + -L20
  const rangeHtml = fixture.markdown("查看 src/app.ts#L12-L20 详情", [], {
    verifyImplicitFileRefs: true, resolveImplicitFileRef: () => null
  });
  assert.match(rangeHtml, /<span class="pending-file-reference" data-pending-file-path="src\/app\.ts" data-pending-file-line="12">src\/app\.ts#L12-L20<\/span>/);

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

  // 3) 批量探测合并、64 条分片、失败不写负缓存、切会话/断连失效保护
  const apiCalls = [];
  let ownerActive = true;
  let apiMode = "ok";
  let pendingResolve = null;
  await withHarnessMocks(
    {
      "platform.js": { desktopWindowBridge: () => null, isAndroidContainer: () => false, openAndroidBrowser: async () => {} },
      "workspace-preview.js": { openWorkspacePreviewWindow: noop },
      "ui/notice.js": { notice: noop },
      "ui/clipboard.js": { copyText: noop },
      "ui/popup.js": { activePopup: null, cancelPendingPopup: () => false, openDeferredPopup: () => noop, openPopup: noop },
      "core/pane-registry.js": { readMainSessionState: () => ({ creating: false, selectedId: "t-1", thread: null }) },
      "core/state.js": { pageLeaving: false, session: { capabilities: { workspacePathsExist: true } } },
      "features/api.js": {
        api: async (path, payload) => {
          apiCalls.push({ path, payload });
          if (apiMode === "fail") throw new Error("network");
          if (apiMode === "defer") return new Promise(resolve => { pendingResolve = resolve; });
          const results = {};
          for (const item of payload.paths) results[item] = item.startsWith("src/ok");
          return { ok: true, results };
        },
      },
      "features/session/capabilities.js": { privateInputScope: () => "d1" },
      "features/session/open-in.js": { applicationIcon: name => name, fileOpenInMenu: () => null },
      "features/quotes/model.js": { normalizeWorkspaceRelativePath: p => p },
      "features/quotes/selection.js": { resolveTargetWritablePane: () => null },
      "features/session/related-state.js": { relatedSessionView: null },
    },
    async loader => {
      const localMod = await loader.importModule("features/local-files.js");
      // 同一微任务发起两次探测自动合并成单次 POST /api/workspace/paths-exist
      const [r1, r2] = await Promise.all([
        localMod.probeWorkspacePathsExist({
          ownerKey: "owner-1", threadId: "t-1",
          paths: ["src/ok-1.ts", "fake/nope.md"], owns: () => ownerActive
        }),
        localMod.probeWorkspacePathsExist({
          ownerKey: "owner-1", threadId: "t-1",
          paths: ["src/ok-1.ts", "src/ok-2.ts"], owns: () => ownerActive
        })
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
        ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-1.ts"], owns: () => ownerActive
      });
      assert.equal(apiCalls.length, 1);
      assert.equal(rCached.get("src/ok-1.ts"), true);
      // 超过 64 项自动拆批
      const bulk = Array.from({ length: 70 }, (_, idx) => `src/ok-${idx + 10}.ts`);
      const rBulk = await localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1", threadId: "t-1", paths: bulk, owns: () => ownerActive
      });
      assert.equal(apiCalls.length, 3, "70 条路径应拆分为 64 + 6 两次批量请求");
      assert.equal(apiCalls[1].payload.paths.length, 64);
      assert.equal(apiCalls[2].payload.paths.length, 6);
      assert.equal(rBulk.size, 70);
      // 失败不写入负缓存
      apiMode = "fail";
      const rFail = await localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-retry.ts"], owns: () => ownerActive
      });
      assert.equal(rFail.size, 0);
      assert.equal(localMod.peekVerifiedFilePath("owner-1", "src/ok-retry.ts"), null, "请求失败不得写入负缓存");
      // 断连/清空缓存时使在途回调失效；且同轮 invalidate 后新批次不得被旧微任务枪毙、旧在途返回不得误删新 inFlight
      apiMode = "defer";
      const inFlight = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-late.ts"], owns: () => ownerActive
      });
      await Promise.resolve();
      localMod.invalidateFileMenuCapabilities();
      const deferredOldResolve = pendingResolve;
      apiMode = "ok";
      // 同轮先排队旧 batch -> invalidate -> 立刻排队新 batch（验证旧微任务不枪毙新 batch）
      const oldSameTick = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-oldtick.ts"], owns: () => ownerActive
      });
      localMod.invalidateFileMenuCapabilities();
      const newSameTick = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-1", threadId: "t-1", paths: ["src/ok-newtick.ts", "src/ok-late.ts"], owns: () => ownerActive
      });
      // 旧在途晚返回，绝不污染缓存或误删新批次
      deferredOldResolve?.({ ok: true, results: { "src/ok-late.ts": false } });
      const [rLate, rOldTick, rNewTick] = await Promise.all([inFlight, oldSameTick, newSameTick]);
      assert.equal(rLate.size, 0);
      assert.equal(rOldTick.size, 0);
      assert.equal(rNewTick.get("src/ok-newtick.ts"), true, "同轮 invalidate 后新批次不得被旧微任务枪毙");
      assert.equal(rNewTick.get("src/ok-late.ts"), true, "旧在途返回不得覆盖或误删新批次结果");
      // 同 ownerKey 双面板并发：包括“已 flush 在途 await 期间后到面板命中 inFlight，随后先发面板关闭”的跨微任务竞态
      let paneAActive = true, paneBActive = true;
      const [rPaneA, rPaneB] = await Promise.all([
        localMod.probeWorkspacePathsExist({ ownerKey: "owner-shared", threadId: "t-shared", paths: ["src/ok-shared-a.ts"], owns: () => paneAActive }),
        localMod.probeWorkspacePathsExist({ ownerKey: "owner-shared", threadId: "t-shared", paths: ["src/ok-shared-b.ts"], owns: () => paneBActive }),
        Promise.resolve().then(() => { paneAActive = false; })
      ]);
      assert.equal(rPaneB.get("src/ok-shared-b.ts"), true, "同 ownerKey 另一面板仍活跃时不得因关闭方连坐取消");
      assert.equal(rPaneA.get("src/ok-shared-a.ts"), true);
      apiMode = "defer";
      let crossTickA = true, crossTickB = true;
      const crossP1 = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-cross-tick", threadId: "t-cross", paths: ["src/ok-cross.ts"], owns: () => crossTickA
      });
      await Promise.resolve(); // batch1 已出队并正在 await api(...)
      const crossP2 = localMod.probeWorkspacePathsExist({
        ownerKey: "owner-cross-tick", threadId: "t-cross", paths: ["src/ok-cross.ts"], owns: () => crossTickB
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
        ownerKey: "owner-utf8", threadId: "t-utf8", paths: [hugeUtf8Path, "src/ok-utf8.ts"], owns: () => true
      });
      assert.equal(rHuge.get(hugeUtf8Path), false, "超过 16 KiB UTF-8 字节上限的单路径直接判 false 不发往后端");
      assert.equal(rHuge.get("src/ok-utf8.ts"), true);
    }
  );

  // 4) settlePendingFileReference 原位升级与剥离还原
  const makePendingEl = (tag, attrs = {}, text = "") => {
    const classes = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      dataset: {
        ...(attrs["data-pending-file-path"] ? { pendingFilePath: attrs["data-pending-file-path"] } : {}),
        ...(attrs["data-pending-file-line"] ? { pendingFileLine: attrs["data-pending-file-line"] } : {})
      },
      textContent: text,
      children: [],
      events: new Map(),
      replacedWith: null,
      classList: {
        contains: c => classes.has(c),
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        get length() { return classes.size; }
      },
      set className(v) { classes.clear(); for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c); },
      get className() { return [...classes].join(" "); },
      hasAttribute: k => attrMap.has(k),
      removeAttribute: k => {
        attrMap.delete(k);
        if (k === "data-pending-file-path") delete el.dataset.pendingFilePath;
        if (k === "data-pending-file-line") delete el.dataset.pendingFileLine;
      },
      prepend(child) { this.children.unshift(child); },
      append(...items) { this.children.push(...items); },
      addEventListener(name, fn) { this.events.set(name, fn); },
      replaceWith(next) { this.replacedWith = next; this.isConnected = false; }
    };
    return el;
  };
  await withHarnessMocks(
    {
      "ui/icons.js": { icon: name => ({ icon: name }) },
      "ui/popup.js": { activePopup: null, openPopup: noop, closePopup: noop },
    },
    async loader => {
      const { settlePendingFileReference } = await loader.importModule("markdown.js");
      const codeExist = makePendingEl("code", { class: "pending-file-reference", "data-pending-file-path": "src/app.ts", "data-pending-file-line": "18" }, "src/app.ts:18");
      assert.equal(settlePendingFileReference(codeExist, true, { openFile() {} }), true);
      assert.equal(codeExist.replacedWith?.tagName, "A");
      assert.equal(codeExist.replacedWith?.dataset.localFilePath, "src/app.ts");
      assert.equal(codeExist.replacedWith?.dataset.localFileLine, "18");
      assert.equal(codeExist.replacedWith?.children[0]?.icon, "document");
      assert.equal(codeExist.replacedWith?.children[1]?.textContent, "src/app.ts:18",
        "隐式代码路径升级为链接时保留原完整路径文本不缩短为基名，避免 2 行坍缩成 1 行");
      assert.equal(codeExist.replacedWith?.classList.contains("message-file-reference--implicit"), true);
      assert.equal(codeExist.replacedWith?.classList.contains("message-file-reference--code"), true);

      const spanExist = makePendingEl("span", { class: "pending-file-reference", "data-pending-file-path": "crates/elves-harness/src/lib.rs" }, "crates/elves-harness/src/lib.rs");
      assert.equal(settlePendingFileReference(spanExist, true, { openFile() {} }), true);
      assert.equal(spanExist.replacedWith?.children[1]?.textContent, "crates/elves-harness/src/lib.rs",
        "隐式纯文本路径升级为链接时保留原完整路径文本");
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
      assert.equal(blankPending.replacedWith?.children[1]?.textContent, "blank.ts",
        "纯空白待定节点升级时回退为文件名，与 fileLink 保持一致");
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
    }
  );

  // 5) 核对 media.js、history-view.js、conversation-pane.js、approvals.js、session-aux-controller.js 全链路接入
  const mediaSrc = await readFile(new URL("../../assets/harness/features/messages/media.js", import.meta.url), "utf8");
  const historyViewSrc = await readFile(new URL("../../assets/harness/features/conversation/history-view.js", import.meta.url), "utf8");
  const paneSrc = await readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8");
  const approvalsSrc = await readFile(new URL("../../assets/harness/features/approvals.js", import.meta.url), "utf8");
  const auxSrc = await readFile(new URL("../../assets/harness/features/composer/session-aux-controller.js", import.meta.url), "utf8");
  assert.match(mediaSrc, /verifyImplicitFileRefs:\s*true/, "新服务开启 workspacePathsExist 时必须启用隐式文件引用待校验模式");
  assert.match(mediaSrc, /data-streaming-active-block/, "流式尾部活动块必须打标保护，禁止 renderMessages 越权探测半截路径");
  assert.match(mediaSrc, /resolvePendingFileReferences\(node,\s*fileActions\)/, "流式收尾与静态短路均须补触发待校验路径探测");
  assert.match(mediaSrc, /withStableMessageLayout\(scrollRoot,\s*apply/, "原位升级文件链接时须复用 withStableMessageLayout 维持阅读位置");
  assert.match(mediaSrc, /_renderedSourceKey/, "静态路径须记录源码签名，避免 15s 缓存过期后重建 DOM 闪烁回 pending");
  assert.match(mediaSrc, /isMarkdownRendererReady/, "Markdown 渲染器未就绪的降级纯文本态不得写入 _renderedSourceKey 锁死缓存会话");
  assert.match(mediaSrc, /candidateScrollRoot\?\.contains\?\.\(entry\.el\)/, "非 .messages 审批卡节点须独立分桶，不得破坏消息区滚动稳定锚定");
  assert.match(historyViewSrc, /resolvePendingFileReferencesInRoot\(root,\s*pane\?\.markdownOptions \|\| null\)/,
    "renderMessages 尾部须补扫待校验节点，兜底缓存正文先于 thread 详情渲染的场景");
  assert.match(paneSrc, /resolvePendingFileReferencesInRoot\(messagesEl,\s*markdownOptions\)/,
    "conversation-pane 在 thread 详情提交时须补触发待校验路径探测");
  assert.match(paneSrc, /resolvePendingFileReferencesInRoot\(refs\.approvalArea,\s*markdownOptions\)/,
    "conversation-pane 在 thread 补全 cwd 时须同步补探 approvalArea");
  assert.match(paneSrc, /getParentThreadId:/, "侧边面板须向 localFileReferenceActions 提供父会话身份供存在性探测回落");
  assert.match(approvalsSrc, /approvalMarkdownOptions/, "审批计划卡片须透传所属会话 fileActions 并在切换卡片激活时补探");
  assert.match(auxSrc, /fileActions:\s*pane\.markdownOptions\?\.fileActions/, "侧边审批区须向 renderApprovals 透传 pane.markdownOptions.fileActions");
  const { WORKSPACE_READ_ENDPOINT_BY_PATH } = await import("../../assets/harness/channels.js");
  assert.equal(WORKSPACE_READ_ENDPOINT_BY_PATH.get("/api/workspace/paths-exist")?.timeoutMs, 20000,
    "paths-exist 网页超时须较服务端 15s 保留 5s 余量，避免抢先触发传输层超时熔断");
});


test("会话滚动收缩吸收缓冲（参考 Codex App ResponseSpacer）：收缩保位、增长消费、上滑无感裁减与短会话零伪滚动条", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  if (!globalThis.document) globalThis.document = { documentElement: { style: {} }, addEventListener() {}, querySelectorAll: () => [] };
  else if (!globalThis.document.documentElement) globalThis.document.documentElement = { style: {} };
  if (!globalThis.window) globalThis.window = { dispatchEvent() {}, addEventListener() {} };
  try {
  const {
    clearScrollShrinkBuffer, createWidthScrollAnchor, decayScrollShrinkBufferOnUserScroll,
    getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange,
    withStableMessageLayout
  } = await import("../../assets/harness/markdown.js");

  const makeScroller = ({ clientHeight = 600, contentHeight = 1000, scrollTop = 400 } = {}) => {
    let content = contentHeight;
    let buffer = 0;
    let top = scrollTop;
    const props = new Map();
    const classes = new Set();
    return {
      isConnected: true,
      clientHeight,
      classList: { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name) },
      style: {
        setProperty(name, value) {
          props.set(name, value);
          if (name === "--messages-shrink-buffer") buffer = Number.parseFloat(value) || 0;
        },
        removeProperty(name) {
          props.delete(name);
          if (name === "--messages-shrink-buffer") buffer = 0;
        },
        getPropertyValue(name) { return props.get(name) || ""; }
      },
      setContentHeight(next) {
        content = next;
        const maxTop = Math.max(0, content + buffer - clientHeight);
        if (top > maxTop) top = maxTop;
      },
      get scrollHeight() { return Math.max(clientHeight, content + buffer); },
      get scrollTop() { return top; },
      set scrollTop(value) {
        const maxTop = Math.max(0, content + buffer - clientHeight);
        top = Math.max(0, Math.min(maxTop, value));
      }
    };
  };

  // 1) 贴底流式/异步内容从 2 行缩成 1 行（-28px）：缓冲吸收 28px，scrollTop 保持 400px 零跳动
  const scroller = makeScroller({ clientHeight: 600, contentHeight: 1000, scrollTop: 400 });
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

  // 3b) HiDPI 小数 scrollTop（359.4）上滑裁减采用向下取整，绝不超裁 1px 引发反向 clamp
  const hidpi = makeScroller({ clientHeight: 600, contentHeight: 1000, scrollTop: 400 });
  const hidpiBase = noteScrollShrinkBaseline(hidpi);
  hidpi.setContentHeight(940);
  settleScrollAfterContentChange(hidpi, hidpiBase, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(hidpi), 60);
  hidpi.scrollTop = 359.4;
  decayScrollShrinkBufferOnUserScroll(hidpi);
  assert.equal(getScrollShrinkBufferPx(hidpi), 20, "distanceFromBottom=40.6 时最多裁 40px，剩余 20px 不触发二次 clamp");
  assert.equal(hidpi.scrollTop, 359.4);

  // 4) 短会话（未产生滚动条，scrollTop=0）收缩时不增加底部缓冲，不制造伪滚动条
  const shortScroller = makeScroller({ clientHeight: 600, contentHeight: 320, scrollTop: 0 });
  const shortBase = noteScrollShrinkBaseline(shortScroller);
  shortScroller.setContentHeight(292);
  settleScrollAfterContentChange(shortScroller, shortBase, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(shortScroller), 0);

  // 5) 超过上限（min(35% 视口高, 160px)）受帽约束，clearScrollShrinkBuffer 彻底清零
  const capped = makeScroller({ clientHeight: 600, contentHeight: 1400, scrollTop: 800 });
  const capBase = noteScrollShrinkBaseline(capped);
  capped.setContentHeight(900);
  settleScrollAfterContentChange(capped, capBase, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(capped), 160, "600px 视口上限应为 min(210, 160) = 160px");
  clearScrollShrinkBuffer(capped);
  assert.equal(getScrollShrinkBufferPx(capped), 0);

  // 6) withStableMessageLayout 吸收收缩恢复到原 scrollTop（beforeTop === afterTop）时，
  //    必须经 { force: true } 强制武装 widthAnchor.suppressScroll，防止浏览器中间 clamp 排队的异步 scroll 泄漏
  const clampScroller = makeScroller({ clientHeight: 600, contentHeight: 1000, scrollTop: 400 });
  const anchor = createWidthScrollAnchor({ getRoot: () => clampScroller, isFollowing: () => true });
  let onScrollCalls = 0;
  withStableMessageLayout(clampScroller, () => {
    clampScroller.setContentHeight(972);
  }, {
    follow: true,
    onScrollChange: (node, beforeTop, meta) => {
      onScrollCalls++;
      anchor.noteProgrammaticScroll(node, beforeTop, meta);
    }
  });
  assert.equal(clampScroller.scrollTop, 400);
  assert.equal(onScrollCalls, 1, "即使恢复后 scrollTop 回到 400，仍须通知 onScrollChange 武装抑制窗口");
  assert.equal(anchor.consumeProgrammaticScroll(clampScroller), true,
    "随后到达的异步 scroll 事件必须被 widthAnchor.consumeProgrammaticScroll 吸收");
  anchor.dispose();

  // 7) allowShrinkAbsorb: false（如 Mermaid 手动切换源码/图表）不吸收并立即清零此前已累积的底部缓冲
  const noAbsorb = makeScroller({ clientHeight: 600, contentHeight: 1000, scrollTop: 400 });
  const preMermaidBase = noteScrollShrinkBaseline(noAbsorb);
  noAbsorb.setContentHeight(920);
  settleScrollAfterContentChange(noAbsorb, preMermaidBase, { follow: true, allowAbsorb: true });
  assert.equal(getScrollShrinkBufferPx(noAbsorb), 80, "前置状态应已累积 80px 缓冲");
  let manualNotified = false;
  withStableMessageLayout(noAbsorb, () => {
    noAbsorb.setContentHeight(840);
  }, {
    follow: true,
    allowShrinkAbsorb: false,
    onScrollChange: (_node, _beforeTop, meta) => { manualNotified = !!meta?.force; }
  });
  assert.equal(getScrollShrinkBufferPx(noAbsorb), 0, "allowShrinkAbsorb: false 必须立即清零此前已累积的底部缓冲");
  assert.equal(manualNotified, true, "清零缓冲与回缩定位必须通知 onScrollChange({ force: true })");

  // 8) 已有缓冲时内容大幅回缩至整段小于视口（CSSOM 钳位 scrollHeight === clientHeight）：
  //    立即清零旧缓冲且不继续抬升，绝不制造幽灵滚动条
  const collapsedShort = makeScroller({ clientHeight: 500, contentHeight: 520, scrollTop: 20 });
  const cBase0 = noteScrollShrinkBaseline(collapsedShort);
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

  // 9) 源码契约：隐藏态不覆盖 historyScrollTop、隐藏态 Mermaid 不吞 DOM 替换、Mermaid 切换/失败补调 onRender、分容器 refreshMarkdown
  const [mediaSrc, mediaStateSrc, rendererSrc, paneSrc, paneRegistrySrc] = await Promise.all([
    readFile(new URL("../../assets/harness/features/messages/media.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/media-state.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/markdown-renderer.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/core/pane-registry.js", import.meta.url), "utf8"),
  ]);
  assert.match(mediaStateSrc, /pane\.visible && paneRoot\.clientHeight > 0[\s\S]*else\s*\{[\s\S]*change\(\);/,
    "侧边面板隐藏期间 Mermaid 解码完成时仍须落定 DOM 替换，防止 mermaidKey 占位永久卡死");
  assert.match(mediaSrc, /notifySidePanesMarkdownRefresh\(refreshMarkdownContainer\)/,
    "refreshMarkdown 须按面板分容器重绘，让侧边面板各自包裹 withStableMessageLayout");
  assert.match(paneRegistrySrc, /export function notifySidePanesMarkdownRefresh\(refreshContainer\)/);
  assert.match(paneSrc, /function handleMarkdownRefresh\(refreshContainer\)[\s\S]*withStableMessageLayout\(messagesEl, runRefresh/,
    "侧边面板 handleMarkdownRefresh 可见态须经 withStableMessageLayout 保持滚动稳定");
  assert.match(paneSrc, /clampedToBottomBeforeCallback/,
    "ResizeObserver 仅高度增大时须识别回调前浏览器 clamp 并强制武装抑制窗口");
  assert.match(mediaSrc, /owner\?\.refs\?\.messages\?\.contains\?\.\(node\)/,
    "refreshMarkdown 全局补刷仅跳过已处理的 .messages 容器，不得误跳过 approvalArea 计划审批卡");
  assert.match(paneSrc, /if \(disposed \|\| !isElementLayoutVisible\(messagesEl\)\)\s*\{\s*\n\s*if \(!disposed\) captureViewportHidden\(\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*if \(!isPaneLayoutActive\(\)\) return;/,
    "ResizeObserver 在 workspace.hidden 或响应式 CSS 导致 0x0 隐藏态时必须统一经 captureViewportHidden 清缓冲与基线再跳过");
  assert.match(paneSrc, /scrollFollow = createAutoFollowScroller\(messagesEl, \{[\s\S]*?isActive: isPaneLayoutActive,/,
    "conversation-pane 须统一通过 createAutoFollowScroller 并在非活跃或 0x0 隐藏态跳过 scroll 回调");
  assert.match(paneSrc, /lastObservedClientHeight = currentlyVisible \? messagesEl\.clientHeight : 0;/,
    "resetPaneTransientFields 切会话时须保留可见容器高度基线，确保首次视口增高能清零收缩缓冲");
  const historyViewSrc = await readFile(new URL("../../assets/harness/features/conversation/history-view.js", import.meta.url), "utf8");
  assert.match(historyViewSrc, /if \(\(!sorted\.length \|\| !keepScroll \|\| !bottom \|\| activityAutoCollapsed\)[\s\S]*?clearScrollShrinkBuffer\(root\);\s*\}\s*\n\s*if \(!hiddenByLayout\)/,
    "renderMessages 即使在 hiddenByLayout 下遇到 activityAutoCollapsed / !keepScroll / !bottom 也须立即清零收缩缓冲");
  assert.match(rendererSrc, /allowShrinkAbsorb:\s*false\s*\}\);\s*\n\s*onRender\?\.\(\);/,
    "Mermaid 手动切换源码/图表后须调用 onRender 同步滚动状态");
  assert.match(mediaSrc, /function refreshMarkdown\(\)[\s\S]*?withStableMessageLayout\(root, refreshMain, \{[\s\S]*?allowShrinkAbsorb:\s*false/,
    "冷启动异步 Markdown 就绪重绘主面板须传 allowShrinkAbsorb: false，避免纯文本占位收缩残留底部空白");
  assert.match(paneSrc, /function handleMarkdownRefresh\(refreshContainer\)[\s\S]*?withStableMessageLayout\(messagesEl, runRefresh, \{[\s\S]*?allowShrinkAbsorb:\s*false/,
    "冷启动异步 Markdown 就绪重绘侧边/子代理面板须传 allowShrinkAbsorb: false，避免底部残留空白");
  assert.match(historyViewSrc, /allowAbsorb:\s*sorted\.length > 0 && !activityAutoCollapsed && \(hasRunningTurn \|\| isThreadRunning\(\)\)/,
    "renderMessages 仅在存在运行中轮次时允许吸收收缩缓冲，空闲会话或轮次收尾后立即清零");
  const [markdownSrc, lifecycleSrc, selectionSrc, readerSrc] = await Promise.all([
    readFile(new URL("../../assets/harness/markdown.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/session/lifecycle.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/selection.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/session-reader.js", import.meta.url), "utf8"),
  ]);
  assert.match(markdownSrc, /export function warmMarkdownRenderer\(\)/,
    "markdown.js 须导出 warmMarkdownRenderer 供进入工作区后并行预热");
  assert.match(markdownSrc, /export async function waitForMarkdownRenderer\(timeoutMs = 80\)/,
    "markdown.js 须导出带短超时兜底的 waitForMarkdownRenderer");
  assert.match(lifecycleSrc, /shell\(\); restoreGoalComposerDrafts\(\);[\s\S]{0,200}warmMarkdownRenderer\(\)/,
    "鉴权进入工作区后须立即并行预热 Markdown 渲染器");
  assert.match(selectionSrc, /startCoreReads[\s\S]{0,200}warmMarkdownRenderer\(\)/,
    "发起核心会话读取时须确保已触发 Markdown 渲染器预热");
  assert.match(readerSrc, /if \(!state\.historyInitialized && latestPage && result\.data\.length > 0[\s\S]*?await waitForMarkdownRenderer\(80\);[\s\S]*?if \(controller\.signal\.aborted/,
    "首屏历史页极快返回时须在 80ms 上限内汇合渲染器并在 await 后重检取消与绑定代次");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});


test("流式输出期间手动鼠标滚轮滚动不与自动贴底冲突：上滚立退、无冗余 scrollTop 写回、内层滚动不误退与底边重吸附", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  if (!globalThis.document) globalThis.document = { documentElement: { style: {} }, addEventListener() {}, querySelectorAll: () => [] };
  else if (!globalThis.document.documentElement) globalThis.document.documentElement = { style: {} };
  if (!globalThis.window) globalThis.window = { dispatchEvent() {}, addEventListener() {} };
  try {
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
    get scrollTop() { return top; },
    set scrollTop(value) {
      scrollTopWrites += 1;
      top = Math.max(0, Math.min(400, value));
    }
  };
  const steadyBase = noteScrollShrinkBaseline(steadyScroller);
  const steadyMutated = settleScrollAfterContentChange(steadyScroller, steadyBase, { follow: true, allowAbsorb: true });
  assert.equal(steadyMutated, false);
  assert.equal(scrollTopWrites, 0, "同行流式吐字已处于底部且高度未变时不得重复写 scrollTop");

  // 2) 展开态工具/思考输出（tool-output.js + ui/scroll-follow.js WeakMap 面板级委托）：滚轮上滚立即停止自动贴底、无常驻 ResizeObserver、零位移不写 scrollTop
  const toolOutputSrc = await readFile(new URL("../../assets/harness/features/messages/tool-output.js", import.meta.url), "utf8");
  await withHarnessMocks(
    {
      "ui/button.js": { createButton: () => makeMiniEl("button") },
      "ui/clipboard.js": { copyText: noop, serializeRichSkillSelection: () => null },
      "ui/dom.js": { button: makeMiniBtn, element: makeMiniEl, $: () => null },
      "ui/icons.js": { icon: makeMiniIcon, promptOptimizationIcon: makeMiniIcon },
      "features/conversation/stream-pacer.js": { dropStreamPacerKey: noop, syncStreamText: (_k, t, opts) => ({ text: t, streaming: Boolean(opts?.running) }) },
      "features/messages/media.js": { messageImage: () => null, setMarkdown: noop },
    },
    async loader => {
      const [scrollFollowMod, toolOutputMod] = await Promise.all([
        loader.importModule("ui/scroll-follow.js"),
        loader.importModule("features/messages/tool-output.js"),
      ]);
      const containerListeners = new Map();
      let outTop = 400;
      let outHeight = 1000;
      let outClientHeight = 600;
      let outConnected = true;
      let outWrites = 0;
      const fakeOutput = {
        get isConnected() { return outConnected; },
        get clientHeight() { return outClientHeight; },
        get scrollHeight() { return outHeight; },
        get scrollTop() { return outTop; },
        set scrollTop(v) {
          outWrites += 1;
          outTop = Math.max(0, Math.min(Math.max(0, outHeight - outClientHeight), v));
        },
        matches: sel => sel.includes(".tool-output"),
        closest: sel => (sel.includes(".tool-output") ? fakeOutput : null),
        parentElement: null
      };
      let pendingHeightMutation = null;
      let currentResultText = "";
      const fakeResult = {
        get textContent() { return currentResultText; },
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
      const fakeDetails = {
        open: true,
        querySelector: sel => (sel === ":scope > .tool-body" ? fakeBody : null),
      };
      let chunkSeq = 0;
      const streamCommandChunk = mutate => {
        chunkSeq += 1;
        pendingHeightMutation = mutate;
        toolOutputMod.renderToolOutput(
          fakeDetails,
          { type: "commandExecution", command: "echo test", aggregatedOutput: `chunk-${chunkSeq}` },
          { streaming: true }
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
        }
      };
      const delegated = scrollFollowMod.attachDelegatedScrollFollow(fakeContainer, {
        selector: ".tool-output, .turn-plan",
        defaultThresholdPx: 8
      });
      // 首次流式更新正常贴底跟随
      streamCommandChunk(() => { outHeight = 1040; });
      assert.equal(outTop, 440);
      // 鼠标滚轮向上滚动（通过面板级委托捕获，即使还没移动到 >24px），立即退出贴底跟随
      fakeContainer.emit("wheel", { target: fakeOutput, deltaY: -40, deltaX: 0, ctrlKey: false, metaKey: false, defaultPrevented: false });
      outTop = 428; // 仅上移 12px（仍在旧 <= 24px 阈值内）
      outWrites = 0;
      streamCommandChunk(() => { outHeight = 1120; });
      assert.equal(outTop, 428, "滚轮上滚 12px 后流式更新不得拉回底部");
      assert.equal(outWrites, 0, "非贴底态且 scrollTop 未漂移时不得冗余写回 scrollTop 打断平滑滚动");
      // 节点脱离 DOM（如外层工作分组收起）期间流式更新不得清零保存的 lastTop，重新挂载后应精确恢复阅读位置
      outTop = 300;
      fakeContainer.emit("scroll", { target: fakeOutput });
      outConnected = false;
      outTop = 0;
      outClientHeight = 0;
      streamCommandChunk(() => { outHeight = 1180; });
      outConnected = true;
      outClientHeight = 600;
      toolOutputMod.restoreOutputScrollPosition(fakeOutput, { streaming: true });
      assert.equal(outTop, 300, "非跟随态脱离 DOM 后重新挂载必须恢复用户原阅读位置，不得卡顶");
      // 滚轮向下滚回真实底部（<= 8px）后恢复跟随
      outTop = 576; // 距离 580 仅 4px
      fakeContainer.emit("scroll", { target: fakeOutput });
      streamCommandChunk(() => { outHeight = 1200; });
      assert.equal(outTop, 600, "滚回底部后应恢复流式贴底跟随");
      // 贴底态脱离 DOM（浏览器清零 scrollTop），在仍未挂载时调用 restoreOutputScrollPosition 登记 needsRestore，
      // 挂载复显后通过面板级 restoreTrackedScrollersIn 立即恢复贴底
      outConnected = false;
      outTop = 0;
      outClientHeight = 0;
      streamCommandChunk(() => { outHeight = 1260; });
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
      streamCommandChunk(() => { outHeight = 1240; });
      assert.equal(outTop, 640, "流式收缩 clamp 后仍须保持贴底跟随，不得被异步 scroll 误判为上滚");
      // 容器变窄折行导致 scrollHeight 突增 >24px（用户未上滚）时，流式更新仍须保持贴底跟随不卡死
      outHeight = 1320; // 模拟窗口变窄换行 +80px，outTop 仍在 640（距底 80 > 24）
      streamCommandChunk(() => { outHeight = 1360; });
      assert.equal(outTop, 760, "宽度变窄折行增高 >24px 后仍须保持流式贴底跟随");
      delegated.dispose();
    }
  );

  // 3) 通用自动跟底滚动原语（ui/scroll-follow.js）与架构收敛契约（WeakMap 子滚动委托 + PaneViewportController + 外部交接写口）
  const [
    scrollFollowSrc, paneSrc, historyViewSrc, historyStateSrc, taskPlanScrollSrc,
    composerSrc, sessionComposerSrc, activitySrc, transcriptSrc, paneRegistrySrc, mainNavSrc, shellSrc
  ] = await Promise.all([
    readFile(new URL("../../assets/harness/ui/scroll-follow.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/conversation-pane.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/history-view.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/history-state.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/task-plan-scroll.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/composer.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/composer/session-composer.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/messages/activity.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/conversation/transcript.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/core/pane-registry.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/main-navigation.js", import.meta.url), "utf8"),
    readFile(new URL("../../assets/harness/features/shell.js", import.meta.url), "utf8"),
  ]);
  assert.match(paneSrc, /reengageThresholdPx:\s*24,/, "自动跟随重吸附阈值须与 100px 回底按钮解耦");
  assert.match(paneSrc, /shouldIgnoreGesture:\s*taskPlanScrollHandled,/,
    "conversation-pane 统一手势管线须跳过已被 taskPlanScroll 消费的事件");
  assert.match(paneSrc, /onGesture:\s*\(\{\s*deltaY\s*\}\)\s*=>\s*\{[\s\S]*?callbacks\.onScrollConversation\?\.\(deltaY\)[\s\S]*?extraTolerance:\s*res\?\.expandedNow \? 6 : 0/,
    "统一手势管线须先驱动输入区折叠/展开，再在同一周期以 6px 容差复核贴底重吸附");
  assert.match(paneSrc, /scrollFollow\.handleExternalUserScroll\(/,
    "taskPlanScroll 交接须经 scrollFollow.handleExternalUserScroll 原子化处理");
  assert.match(paneSrc, /delegatedSubScrollers = attachDelegatedScrollFollow\(messagesEl,/,
    "conversation-pane 须挂载面板级单一子滚动委托，覆盖 .tool-output 与 .turn-plan");
  assert.match(paneSrc, /function captureViewportHidden\(/,
    "conversation-pane 须收口统一的 captureViewportHidden 隐藏状态迁移入口");
  assert.match(paneSrc, /function restoreViewportScroll\(/,
    "conversation-pane 须收口统一的 restoreViewportScroll 复显恢复入口");
  assert.match(paneSrc, /recheckFollowAtBottom\(\)\s*\{\s*\n\s*if \(!isPaneLayoutActive\(\) \|\| !isElementLayoutVisible\(messagesEl\)\) return false;[\s\S]*?scrollFollow\.recheckAtBottom\(\{\s*extraTolerance:\s*6/,
    "recheckFollowAtBottom 须守卫活跃与可见布局并吸收展开输入区增加的 6px gap");
  assert.match(paneSrc, /setWorkspaceVisible\(nextVisible\)/,
    "conversation-pane 须支持显式工作区可见性生命周期");
  assert.match(paneRegistrySrc, /export function isWorkspaceVisible\(\)/,
    "pane-registry 须导出 isWorkspaceVisible 供工作区隐藏期间新建面板初始化可见态");
  assert.match(paneRegistrySrc, /export function notifyAllPanesWorkspaceVisibility\(visible\)/,
    "pane-registry 须提供全局工作区可见性广播");
  assert.match(mainNavSrc, /onConversationVisibility\(false\);[\s\S]*?workspace\.hidden = !nextIsConversation;[\s\S]*?onConversationVisibility\(true\);/,
    "main-navigation 须在隐藏前广播 false、显示后广播 true，由面板统一保位恢复");
  assert.match(mainNavSrc, /shell\.append\(navigation, workspace, scheduledPage, remoteAccessPage, settingsPage\);\s*\n\s*\/\/[^\n]*\n\s*if \(wasWorkspaceHidden\) onConversationVisibility\?\.\(true\);/,
    "mountMainNavigation 须在 workspace 搬移进 shell 落位后再广播复显恢复");
  assert.match(shellSrc, /notifyAllPanesWorkspaceVisibility\(visible !== false\);/,
    "shell 须将工作区可见性广播到全部会话面板");
  assert.match(sessionComposerSrc, /externalGestureDriver:\s*true/,
    "主会话输入区挂载须启用 externalGestureDriver，由 conversation-pane 单一管线驱动");
  assert.match(composerSrc, /import \{ nestedVerticalScrollCanConsume \} from "\.\.\/\.\.\/ui\/scroll-follow\.js";/,
    "composerScroll 须复用 ui/scroll-follow.js 的嵌套滚动判定单一真源");
  assert.match(composerSrc, /const wasCollapsed = reveal < 1;/,
    "composerScroll 须按 reveal < 1 判定原折叠态，确保跨 760px 切回桌面端也能恢复贴底跟随");
  assert.match(composerSrc, /if \(!externalGestureDriver\)\s*\{\s*\n\s*messages\.addEventListener\("wheel"/,
    "externalGestureDriver 开启时 composerScroll 不得再向 messages 注册重复 wheel/touch 监听");
  assert.match(composerSrc, /if \(recheckFollow && expandedNow\)\s*\{\s*\n\s*getMainConversationPane\(\)\?\.recheckFollowAtBottom\?\.\(\);/,
    "移动端输入区从折叠态完全展开时须按 recheckFollow 通知主面板复核并恢复贴底跟随");
  assert.match(transcriptSrc, /composerScroll\?\.expand\(\{\s*recheckFollow:\s*false\s*\}\);/,
    "resetMessages 切会话时展开输入区不得对旧会话误触发 recheckFollowAtBottom / 已读上报");
  assert.match(scrollFollowSrc, /prevClamped = Math\.max\(0, Math\.min\(maxTop, lastTop\)\)/,
    "scroll-follow 须钳制越界 scrollTop，防止 macOS/iOS 底部弹性回弹误判为 scrollingUp");
  assert.match(scrollFollowSrc, /if \(Math\.abs\(dx\) > Math\.abs\(dy\)\) return;/,
    "scroll-follow touchmove 须过滤横向主手势，避免横滑代码块/表格误退贴底跟随");
  assert.match(scrollFollowSrc, /return isRtl \? event\.offsetX < 0 : event\.offsetX >= el\.clientWidth;/,
    "scroll-follow 滚动条 pointerdown 须按书写方向仅命中真正滚动条一侧，排除 scrollbar-gutter 左侧留白槽");
  assert.match(scrollFollowSrc, /style\.overscrollBehaviorY === "contain" \|\| style\.overscrollBehaviorY === "none"/,
    "scroll-follow 嵌套容器判定须尊重 overscroll-behavior: contain/none");
  assert.match(taskPlanScrollSrc, /onConversationScroll\(0,\s*\{\s*atBottomDown:\s*true,\s*remaining:\s*delta,\s*totalDelta:\s*delta,\s*after:\s*actual\s*\}\)/,
    "任务清单与会话均已到达底部时向下滚轮须透传完整向下位移与实际落位 actual 给外层展开折叠输入区并恢复贴底跟随");
  assert.match(taskPlanScrollSrc, /syncTrackedUserScroll\(node, delta, actualAfter, limit\(node\), \{ reengageThresholdPx: 4 \}\)/,
    "任务清单内部滚动须按实际落位 actualAfter 原子化同步 WeakMap 滚动状态");
  const itemPresentationSrc = await readFile(new URL("../../assets/harness/features/messages/item-presentation.js", import.meta.url), "utf8");
  assert.match(itemPresentationSrc, /while \(cursor && !wanted\.has\(cursor\)\)[\s\S]*?if \(visibleHost\) restoreTrackedScrollersIn\(child, "\.tool-output, \.turn-plan"\);[\s\S]*?else markTrackedScrollersHiddenIn\(child, "\.tool-output, \.turn-plan"\);/,
    "reconcileChildren 须先清陈旧前置节点并在实际搬移后统一恢复/标记子滚动区");
  assert.match(activitySrc, /reconcileChildren\(panel, children\);[\s\S]*?for \(const \{ node, item \} of pendingReopen\)[\s\S]*?renderToolOutput\(node, item, node\._toolOutputOptions\);/,
    "activity.js renderBody 须先挂载进 DOM 再复开 renderToolOutput");
  assert.match(activitySrc, /if \(!open && typeof markTrackedScrollersHiddenIn === "function"\)[\s\S]*?node\.open = open;[\s\S]*?if \(open && typeof restoreTrackedScrollersIn === "function"\)/,
    "activity-group 程序折叠/展开须同步标记隐藏与恢复内部 .tool-output 滚动状态");
  assert.match(toolOutputSrc, /if \(paced\.streaming\) output\.scrollTop = output\.scrollHeight;\s*\n\s*if \(typeof initTrackedScroll === "function"\) initTrackedScroll\(output, \{ initialFollow: Boolean\(paced\.streaming\), reengageThresholdPx: 8 \}\);/,
    "展开态思考初次挂载后须立即初始化 WeakMap 追踪态");
  assert.match(toolOutputSrc, /if \(streaming\) output\.scrollTop = output\.scrollHeight;\s*\n\s*if \(typeof initTrackedScroll === "function"\)\s*\{\s*\n\s*initTrackedScroll\(output, \{ initialFollow: Boolean\(streaming\), reengageThresholdPx: 8 \}\);/,
    "展开态命令输出初次挂载后须立即初始化 WeakMap 追踪态");
  assert.match(historyStateSrc, /initTrackedScroll\(list, \{ initialFollow: true, reengageThresholdPx: 4 \}\);/,
    "history-state 任务清单须收敛至无常驻观测器的 WeakMap 子滚动原语");
  assert.match(historyViewSrc, /if \(mainPane\?\.restoreViewportScroll\)/,
    "restoreTranscript 须统一经 mainPane.restoreViewportScroll 恢复视口与子滚动区");
  assert.match(historyViewSrc, /if \(Math\.abs\(delta\) >= 0\.5\) root\.scrollTop \+= delta;/,
    "renderMessages 锚点对齐在 delta 为 0 时不得写 scrollTop += 0 打断平滑滚动");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
