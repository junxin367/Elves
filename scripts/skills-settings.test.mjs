import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  SKILL_ICON_ONLY_THRESHOLD,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForSkill,
  filterSkills,
  formatSkillBytes,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  nativePngIconData,
  validateSkillDraft,
} from "../assets/harness/features/settings/skills-header-model.js";
import { openSkillEditModal, openSkillImportModal } from "../assets/harness/features/settings/skills-modals.js";

const LOCAL_3 = [
  { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true },
  { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true },
  { id: "antigravity:local", backend: "antigravity", name: "Antigravity", distribution: "", isWsl: false, available: true },
];

const MULTI_5 = [
  ...LOCAL_3,
  { id: "claude:wsl:u", backend: "claude", name: "Claude", distribution: "Ubuntu", isWsl: true, available: true },
  { id: "antigravity:wsl:d", backend: "antigravity", name: "Antigravity", distribution: "Debian", isWsl: true, available: false },
];

test("Skills 矩阵复用方案 B+ 阈值：<=3 宽桌面带名称，>=4 及窄桌面纯图标，环境分组默认常驻", () => {
  assert.equal(SKILL_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyHeader(LOCAL_3), false);
  assert.equal(isIconOnlyHeader(LOCAL_3, { compact: true }), true);
  assert.equal(isIconOnlyHeader(MULTI_5), true);
  assert.equal(instanceColumnWidth(LOCAL_3[0], false), 104);
  assert.equal(instanceColumnWidth(LOCAL_3[2], false), 128);
  assert.equal(instanceColumnWidth(LOCAL_3[2], true), 58);

  const groups = groupInstancesByEnv(MULTI_5);
  assert.deepEqual(
    groups.map(g => ({ isWsl: g.isWsl, distro: g.distro, count: g.items.length })),
    [
      { isWsl: false, distro: "", count: 3 },
      { isWsl: true, distro: "Ubuntu", count: 1 },
      { isWsl: true, distro: "Debian", count: 1 },
    ],
  );
  assert.equal(distroKey("Ubuntu-24.04"), "ubuntu");
  assert.equal(distroIconName("Debian"), "debian");
  assert.equal(distroIconName("claude-us"), "wsl");
});

test("Skills 筛选、大小格式化与表单校验", () => {
  const skills = [
    { id: "root-cause", name: "Root Cause", description: "故障排查", enabled: { "codex:local": true, "claude:local": true } },
    { id: "logo-maker", name: "Logo Maker", description: "图标生成", enabled: { "codex:local": false } },
  ];
  assert.equal(enabledCountForSkill(skills[0], LOCAL_3), 2);
  assert.equal(enabledCountForInstance(LOCAL_3[0], skills), 1);
  assert.equal(filterSkills(skills, LOCAL_3, { filter: "enabled" }).length, 1);
  assert.equal(filterSkills(skills, LOCAL_3, { filter: "disabled" }).length, 1);
  assert.equal(filterSkills(skills, LOCAL_3, { query: "故障" }).length, 1);
  assert.equal(formatSkillBytes(512), "512 B");
  assert.equal(formatSkillBytes(2048), "2.0 KiB");
  assert.equal(formatSkillBytes(2 * 1024 * 1024), "2.0 MiB");

  const dup = validateSkillDraft(
    { id: "Root-Cause", name: "Root Cause", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set(["root-cause"]) },
  );
  assert.equal(dup.valid, false);
  assert.match(dup.errors.id, /已存在/);

  const reserved = validateSkillDraft(
    { id: "CON", name: "Bad", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(reserved.valid, false);
  assert.match(reserved.errors.id, /保留/);

  const dotStart = validateSkillDraft(
    { id: ".hidden", name: "Bad", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(dotStart.valid, false);

  const emptyBody = validateSkillDraft(
    { id: "valid-skill", name: "Valid", description: "ok", body: "   " },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(emptyBody.valid, false);
  assert.match(emptyBody.errors.body, /正文/);

  const ok = validateSkillDraft(
    { id: "valid-skill", name: "Valid", description: "ok", body: "# Run\nDo stuff." },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(ok.valid, true);
});

function createModalTestDom() {
  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this._className = "";
      this.textContent = "";
      this.innerHTML = "";
      this.value = "";
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.returnValue = "";
      this.classList = {
        add: (...tokens) => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          for (const token of tokens) if (token) set.add(token);
          this._className = [...set].join(" ");
        },
        remove: (...tokens) => {
          const drop = new Set(tokens);
          this._className = this._className.split(/\s+/).filter(t => t && !drop.has(t)).join(" ");
        },
        contains: token => this._className.split(/\s+/).includes(token),
        toggle: (token, force) => {
          const has = this.classList.contains(token);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(token);
          else this.classList.remove(token);
          return next;
        },
      };
    }
    get className() { return this._className; }
    set className(v) { this._className = String(v ?? ""); }
    get childElementCount() { return this.children.length; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        if (node.parentElement) node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const list = this.parentElement.children;
      const idx = list.indexOf(this);
      if (idx >= 0) list.splice(idx, 1);
      this.parentElement = null;
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(type, extra = {}) {
      const event = { target: this, preventDefault() {}, ...extra };
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matches(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (matches(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    showModal() { this.open = true; }
    close(val = "") {
      this.returnValue = val;
      this.open = false;
      this.dispatch("close");
    }
  }
  function matches(node, selector) {
    return selector.split(",").some(raw => {
      const s = raw.trim();
      if (!s) return false;
      if (s === "dialog[open]") return node.tagName === "DIALOG" && node.open;
      if (s === "[aria-invalid='true']") return node.getAttribute("aria-invalid") === "true";
      if (s.startsWith(".")) return s.slice(1).split(".").every(cls => node.classList.contains(cls));
      return node.tagName.toLowerCase() === s.toLowerCase();
    });
  }
  const body = new MiniElement("body");
  const doc = {
    body,
    activeElement: body,
    createElement: tag => new MiniElement(tag),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
  };
  const win = { addEventListener() {}, removeEventListener() {} };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = win;
  return () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  };
}

test("Skill 编辑与导入弹窗默认不渲染底部 2 个空错误占位元素，报错按需挂载且清除后移除", async () => {
  const restore = createModalTestDom();
  try {
    const modal = openSkillEditModal({
      mode: "update",
      skill: { id: "figma-rules", name: "figma-rules", description: "Design rules", enabled: { "codex:local": true } },
      instances: LOCAL_3,
      existingIds: new Set(["figma-rules"]),
      fetchDetail: async () => ({
        name: "figma-rules",
        description: "Design rules",
        body: "# Rules\nKeep clean.",
        fileCount: 8,
        totalBytes: 24 * 1024,
      }),
      onSave: async () => { throw new Error("写入磁盘失败"); },
    });

    await new Promise(resolve => setTimeout(resolve, 0));

    // 1. 底部无空提交错误槽，且末项 SKILL.md 正文下方无空校验错误槽
    assert.equal(modal.body.querySelectorAll(".mcp-modal-submit-error").length, 0);
    const bodyTextarea = modal.body.querySelector(".skill-body-textarea");
    const bodyField = bodyTextarea.parentElement;
    assert.equal(modal.body.lastElementChild, bodyField);
    assert.equal(bodyField.lastElementChild, bodyTextarea);
    assert.equal(bodyField.querySelectorAll(".mcp-field-error").length, 0);

    // 2. 清空正文点击保存：按需挂载 bodyError；重新输入后立即移除
    bodyTextarea.value = "   ";
    bodyTextarea.dispatch("input");
    const saveBtn = modal.foot.children[1];
    saveBtn.dispatch("click");
    await Promise.resolve();
    assert.equal(bodyField.querySelectorAll(".mcp-field-error").length, 1);
    assert.match(bodyField.querySelector(".mcp-field-error").textContent, /正文/);

    bodyTextarea.value = "# Updated";
    bodyTextarea.dispatch("input");
    assert.equal(bodyField.querySelectorAll(".mcp-field-error").length, 0);

    // 3. 提交失败：底部按需挂载 mcp-modal-submit-error；输入修改后立即移除
    saveBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(modal.body.querySelectorAll(".mcp-modal-submit-error").length, 1);
    assert.match(modal.body.querySelector(".mcp-modal-submit-error").textContent, /写入磁盘失败/);

    bodyTextarea.value = "# Updated v2";
    bodyTextarea.dispatch("input");
    assert.equal(modal.body.querySelectorAll(".mcp-modal-submit-error").length, 0);
    modal.close("test");

    // 4. 从实例导入弹窗默认不挂空错误槽，导入失败时按需挂载
    const importModal = openSkillImportModal({
      discovered: [{ id: "my-skill", name: "my-skill", fileCount: 2, sources: ["claude:local"], sourceInstanceId: "claude:local" }],
      instances: LOCAL_3,
      onImport: async () => { throw new Error("导入 Skill 失败测试"); },
    });
    assert.equal(importModal.body.querySelectorAll(".mcp-modal-submit-error").length, 0);
    const importBtn = importModal.foot.children[1];
    importBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(importModal.body.querySelectorAll(".mcp-modal-submit-error").length, 1);
    assert.match(importModal.body.querySelector(".mcp-modal-submit-error").textContent, /导入 Skill 失败测试/);
    importModal.close("test");
  } finally {
    restore();
  }
});

test("Skills 设置菜单、空态图标统一为 skillCard，环境分组 WSL 图标复用原生 wslIcon", () => {
  const validPng = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(nativePngIconData(validPng), validPng);

  const instanceSettings = fs.readFileSync(new URL("../assets/harness/features/settings/instance-settings.js", import.meta.url), "utf8");
  assert.match(instanceSettings, /\{\s*id:\s*"skills",\s*label:\s*"Skills",\s*icon:\s*"skillCard"\s*\}/);

  const skillsSource = fs.readFileSync(new URL("../assets/harness/features/settings/skills-settings.js", import.meta.url), "utf8");
  assert.match(skillsSource, /nativePngIconData\(session\?\.wslIcon\)/);
  assert.equal((skillsSource.match(/\.append\(renderEnvGroupIcon\(group\)\)/g) || []).length, 2, "桌面表头与移动端分组应同时复用原生 WSL 图标渲染");
  assert.doesNotMatch(skillsSource, /iconName:\s*"puzzle"/, "Skills 空态图标应统一为 skillCard");
  assert.equal((skillsSource.match(/iconName:\s*"skillCard"/g) || []).length, 2);

  const promptSource = fs.readFileSync(new URL("../assets/harness/features/composer/prosemirror-prompt.js", import.meta.url), "utf8");
  assert.match(promptSource, /function createSkillIconElement\(\)\s*\{[\s\S]*?icon\("skillCard"\)/, "编辑框与消息气泡内联 Skill 图标应统一使用 skillCard");
  assert.doesNotMatch(promptSource, /m8 1\.75 5\.5 3\.18/, "不得保留旧立方体 Skill 图标路径");
});

test("MCP 与 Skills 设置页的悬停预读与打开读取共享在途 Promise，避免双发重复请求", () => {
  const mcpSource = fs.readFileSync(new URL("../assets/harness/features/settings/mcp-settings.js", import.meta.url), "utf8");
  const skillsSource = fs.readFileSync(new URL("../assets/harness/features/settings/skills-settings.js", import.meta.url), "utf8");
  for (const [label, src] of [["mcp-settings.js", mcpSource], ["skills-settings.js", skillsSource]]) {
    assert.match(src, /let inflightRead = null;/, `${label} 须维护共享在途读取状态`);
    assert.match(src, /function startOrJoinSharedRead\(/, `${label} 须封装单飞共享读取`);
    assert.match(src, /function awaitWithAbort\(/, `${label} 复用在途 Promise 时须响应独立中止信号`);
    assert.match(src, /preload\(\)\s*\{[\s\S]*startOrJoinSharedRead\(/, `${label} preload 须写入共享在途请求`);
  }
});

test("直读 ~/.agents/skills 的实例（Codex / Antigravity）在矩阵与新建弹窗中均可自由开关，不锁定控件", () => {
  const skillsSettings = fs.readFileSync(new URL("../assets/harness/features/settings/skills-settings.js", import.meta.url), "utf8");
  const skillsModals = fs.readFileSync(new URL("../assets/harness/features/settings/skills-modals.js", import.meta.url), "utf8");
  assert.doesNotMatch(skillsSettings, /autoLoadsAgentsSkills|autoLocked/, "矩阵页不得因读取 .agents 而锁定开关");
  assert.doesNotMatch(skillsModals, /autoLoadsAgentsSkills|autoLocked/, "新建弹窗不得因读取 .agents 而锁定实例选择");
  assert.match(skillsSettings, /inst\.readsAgentsSkills/, "矩阵页应识别 readsAgentsSkills 展示原生配置提示");

  const restore = createModalTestDom();
  try {
    const directInstances = [
      { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true, readsAgentsSkills: true },
      { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true, readsAgentsSkills: false },
      { id: "antigravity:local", backend: "antigravity", name: "Antigravity", distribution: "", isWsl: false, available: true, readsAgentsSkills: true },
    ];
    const modal = openSkillEditModal({
      mode: "create",
      instances: directInstances,
      existingIds: new Set(),
      onSave: async () => {},
    });
    const checkboxes = modal.body.querySelectorAll("input");
    const targetChecks = checkboxes.filter(el => el.type === "checkbox");
    assert.equal(targetChecks.length, 3);
    assert.ok(targetChecks.every(cb => cb.disabled === false), "Codex 与 Antigravity 复选框均须可自由勾选/取消");
    modal.close("test");
  } finally {
    restore();
  }
});

test("Skills 设置页关闭正常信息通知，仅保留异常通知", () => {
  const skillsSource = fs.readFileSync(new URL("../assets/harness/features/settings/skills-settings.js", import.meta.url), "utf8");
  const codeOnly = skillsSource
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
  // 不再包含正常完成的信息提示文案
  assert.doesNotMatch(codeOnly, /已为 \$\{instanceDisplayLabel\(latestInst\)\} (开启|关闭)「/);
  assert.doesNotMatch(codeOnly, /已(在|从) \$\{(closed|changed)\} 个实例(开启|关闭)「/);
  assert.doesNotMatch(codeOnly, /notice\(`已导入 /);

  // 确认 skills-settings.js 中每一处 notice(...) 调用均为异常通知（第二个参数显式为 true）
  const calls = [...codeOnly.matchAll(/\bnotice\s*\(([\s\S]*?)\);/g)];
  assert.equal(calls.length, 7, `应保留保存同步失败、目录冲突、切换失败、批量失败、删除清理失败、删除失败与重新读取失败共 7 处异常通知，实际 ${calls.length} 处`);
  for (const [, args] of calls) {
    assert.match(args, /,\s*true\s*,?\s*$/, `Skills 设置页 notice 调用必须为异常通知（第二参数为 true），实际参数：${args}`);
  }
});

test("Skill 与 MCP 管理名称右侧标签与名称等高（18px）并保持紧凑均衡内边距", () => {
  const css = fs.readFileSync(new URL("../assets/harness/style.css", import.meta.url), "utf8");
  assert.match(css, /\.mcp-name-main\{--mcp-name-line-height:18px;/);
  assert.match(css, /\.mcp-server-name\{[^}]*line-height:var\(--mcp-name-line-height,18px\)/);
  assert.match(css, /\.mcp-name-main>\.ui-badge,\.mcp-import-item-top>\.ui-badge\{[^}]*height:var\(--mcp-name-line-height,18px\);padding:0 5px 1px;border-radius:5px\}/);
  assert.match(css, /\.mcp-name-main>\.ui-badge\.mcp-badge-mono,\.mcp-import-item-top>\.ui-badge\.mcp-badge-mono\{padding:0 5px\}/);
  assert.match(css, /\.mcp-name-main>\.ui-badge\.skill-id-badge\{[^}]*line-height:calc\(var\(--mcp-name-line-height,18px\) - 2px\)\}/);
});
