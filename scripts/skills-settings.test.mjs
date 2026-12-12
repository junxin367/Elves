import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "./harness-esm-loader.mjs";

import {
  SKILL_ICON_ONLY_THRESHOLD,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForSkill,
  executeBatchToggle,
  filterSkills,
  formatSkillBytes,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  nativePngIconData,
  shouldApplySnapshotSeq,
  validateSkillDraft,
} from "../assets/harness/features/settings/skills-header-model.js";
import { openSkillEditModal, openSkillImportModal } from "../assets/harness/features/settings/skills-modals.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";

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
          this._className = this._className
            .split(/\s+/)
            .filter(t => t && !drop.has(t))
            .join(" ");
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
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v ?? "");
    }
    get childElementCount() {
      return this.children.length;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    }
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
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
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
    focus() {
      doc.activeElement = this;
    }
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
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    showModal() {
      this.open = true;
    }
    close(val = "") {
      this.returnValue = val;
      this.open = false;
      this.dispatch("close");
    }
  }
  function collectText(node) {
    if (!node) return "";
    let out = node.textContent || "";
    for (const child of node.children || []) out += collectText(child);
    return out;
  }

  function matches(node, selector) {
    return selector.split(",").some(raw => {
      const s = raw.trim();
      if (!s) return false;
      if (s === "dialog[open]") return node.tagName === "DIALOG" && node.open;
      if (s === "[aria-invalid='true']") return node.getAttribute("aria-invalid") === "true";
      const attrMatch = s.match(/^([A-Za-z0-9_.-]*)\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
      if (attrMatch) {
        const [, prefix, attrName, attrVal] = attrMatch;
        if (prefix) {
          if (prefix.startsWith(".")) {
            if (
              !prefix
                .slice(1)
                .split(".")
                .every(cls => node.classList.contains(cls))
            )
              return false;
          } else if (node.tagName.toLowerCase() !== prefix.toLowerCase()) {
            return false;
          }
        }
        const actual = attrName.startsWith("data-")
          ? (node.getAttribute(attrName) ?? node.dataset?.[attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())])
          : node.getAttribute(attrName);
        return attrVal === undefined ? actual != null : String(actual) === attrVal;
      }
      if (s.startsWith("."))
        return s
          .slice(1)
          .split(".")
          .every(cls => node.classList.contains(cls));
      return node.tagName.toLowerCase() === s.toLowerCase();
    });
  }
  const body = new MiniElement("body");
  const doc = {
    body,
    documentElement: new MiniElement("html"),
    activeElement: body,
    createElement: tag => new MiniElement(tag),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = win;
  const restore = () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  };
  restore.doc = doc;
  restore.win = win;
  restore.collectText = collectText;
  return restore;
}

async function mountRealSettingsPageHarness({
  modulePath = "features/settings/skills-settings.js",
  exportName = "mountSkillsSettings",
  sessionConfig = {},
  apiHandler,
  sharedSubscribers = [],
  popupTriggers = [],
  stateBlockCalls = [],
} = {}) {
  const restore = createModalTestDom();
  const notices = [];
  const realDialog = await import("../assets/harness/ui/dialog.js");
  const realStateBlock = await import("../assets/harness/ui/state-block.js");
  const loader = createHarnessModuleLoader({
    globals: {
      document: restore.doc,
      window: restore.win,
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame() {},
    },
    mocks: {
      "ui/tooltip.js": { installRichHoverTooltip: () => ({ close() {}, dispose() {} }) },
      "ui/notice.js": { notice: (msg, err = false) => notices.push({ msg, err }) },
      "ui/popup.js": {
        activePopup: null,
        closePopup() {},
        togglePopup(trigger) {
          popupTriggers.push(trigger);
        },
      },
      "ui/dialog.js": { ...realDialog, confirmAction: async () => true },
      "ui/state-block.js": {
        ...realStateBlock,
        createStateBlock: opts => {
          stateBlockCalls.push(opts);
          return realStateBlock.createStateBlock(opts);
        },
      },
      "core/state.js": {
        getConnected: () => true,
        session: {
          transport: "desktop",
          readOnly: false,
          device: { id: "dev-local", createdAtMs: 1 },
          capabilities: { unifiedMcp: true, desktopMcpManagement: true, unifiedSkills: true, desktopSkillsManagement: true },
          ...sessionConfig,
        },
      },
      "features/api.js": { api: (...args) => apiHandler(...args) },
      "features/session/capabilities.js": { privateInputScope: s => s?.device?.id || "dev-local" },
      "features/settings/shared-state.js": {
        subscribeSharedSettings: fn => {
          sharedSubscribers.push(fn);
          return () => {
            const idx = sharedSubscribers.indexOf(fn);
            if (idx >= 0) sharedSubscribers.splice(idx, 1);
          };
        },
      },
    },
  });
  const host = restore.doc.createElement("div");
  restore.doc.body.append(host);
  const mod = await loader.importModule(modulePath);
  const handle = mod[exportName](host);
  return {
    host,
    handle,
    notices,
    collectText: restore.collectText,
    dispose() {
      handle.dispose();
      loader.dispose();
      restore();
    },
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
      onSave: async () => {
        throw new Error("写入磁盘失败");
      },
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
      onImport: async () => {
        throw new Error("导入 Skill 失败测试");
      },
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

test("Skills 设置菜单、空态图标统一为 skillCard，环境分组 WSL 图标复用原生 wslIcon", async () => {
  const validPng = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(nativePngIconData(validPng), validPng);

  // 1) 真实导入 instance-settings.js：校验设置导航中 Skills 项图标为 skillCard
  await withHarnessMocks(
    {},
    async loader => {
      const instMod = await loader.importModule("features/settings/instance-settings.js");
      const allItems = instMod.settingsNavigation.flatMap(g => g.items || []);
      const skillsItem = allItems.find(item => item.id === "skills");
      assert.deepEqual(skillsItem, { id: "skills", label: "Skills", icon: "skillCard" });
    },
    {
      globals: {
        document: {
          documentElement: { style: {} },
          head: { append() {} },
          getElementById: () => null,
          createElement: () => ({ style: {}, setAttribute() {} }),
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener() {},
          removeEventListener() {},
        },
        window: { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true },
        location: { href: "http://127.0.0.1/", origin: "http://127.0.0.1", pathname: "/", search: "", hash: "" },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        navigator: { onLine: true, userAgent: "" },
      },
    },
  );

  // 2) 真实挂载 skills-settings.js：校验桌面与移动端 WSL 图标复用原生 wslIcon，以及列表空态与搜索空态图标统一为 skillCard
  const stateBlockCalls = [];
  const instancesWithCustomWsl = [
    ...LOCAL_3,
    { id: "claude:wsl:arch", backend: "claude", name: "Claude", distribution: "Arch", isWsl: true, available: true },
  ];
  let mockInstances = instancesWithCustomWsl;
  let mockSkills = [{ id: "demo-skill", name: "Demo Skill", description: "desc", enabled: { "codex:local": true } }];
  const h = await mountRealSettingsPageHarness({
    sessionConfig: { wslIcon: validPng },
    stateBlockCalls,
    apiHandler: async () => ({
      ok: true,
      snapshotSeq: 1,
      desktopManagement: true,
      remoteMasked: false,
      readOnly: false,
      instances: structuredClone(mockInstances),
      skills: structuredClone(mockSkills),
      discovered: [],
    }),
  });
  try {
    h.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const desktopWsl = h.host.querySelector(".mcp-group-pill[data-env=wsl]");
    const mobileWsl = h.host.querySelector(".mcp-mobile-env-glyph[data-env=wsl]");
    assert.equal(desktopWsl?.querySelector(".mcp-env-native-icon")?.src, validPng, "桌面表头 WSL 分组应使用 session.wslIcon");
    assert.equal(mobileWsl?.querySelector(".mcp-env-native-icon")?.src, validPng, "移动端 WSL 分组应使用 session.wslIcon");

    const reloadBtn = h.host.querySelectorAll("button").find(b => h.collectText(b).includes("重新读取"));
    // 空态 1：暂无统一纳管 Skill -> iconName 须为 skillCard
    mockSkills = [];
    reloadBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(stateBlockCalls.at(-1)?.iconName, "skillCard", "无 Skill 空态图标应为 skillCard");

    // 空态 2：暂无可同步会话实例 -> iconName 须为 skillCard
    mockInstances = [];
    reloadBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(stateBlockCalls.at(-1)?.iconName, "skillCard", "无实例空态图标应为 skillCard");
    assert.ok(
      stateBlockCalls.every(c => c.iconName !== "puzzle"),
      "Skills 空态不得使用旧 puzzle 图标",
    );
  } finally {
    h.dispose();
  }

  // 3) 真实调用 prosemirror-prompt.js 的 createSkillChipElement：校验芯片图标使用 skillCard，不含旧立方体路径
  const restoreDom = createModalTestDom();
  try {
    const requestedIcons = [];
    const createdIcons = [];
    const realIcons = await import("../assets/harness/ui/icons.js");
    await withHarnessMocks(
      {
        "ui/icons.js": {
          ...realIcons,
          icon: name => {
            requestedIcons.push(name);
            const node = realIcons.icon(name);
            createdIcons.push(node);
            return node;
          },
        },
      },
      async loader => {
        const pmMod = await loader.importModule("features/composer/prosemirror-prompt.js");
        const chip = pmMod.createSkillChipElement({ name: "demo", path: "C:/skills/demo/SKILL.md" });
        assert.ok(chip, "应生成内联 Skill 芯片节点");
        assert.ok(requestedIcons.includes("skillCard"), "编辑框内联 Skill 芯片图标应使用 skillCard");
        const iconNode = createdIcons.at(-1);
        assert.ok(iconNode && !String(iconNode.innerHTML || "").includes("m8 1.75 5.5 3.18"), "不得保留旧立方体 Skill 图标路径");
      },
      { globals: { document: restoreDom.doc, window: restoreDom.win } },
    );
  } finally {
    restoreDom();
  }
});

test("MCP 与 Skills 设置页的悬停预读与打开读取共享在途 Promise，避免双发重复请求", async () => {
  for (const cfg of [
    { label: "mcp-settings.js", modulePath: "features/settings/mcp-settings.js", exportName: "mountMcpSettings", listKey: "servers" },
    {
      label: "skills-settings.js",
      modulePath: "features/settings/skills-settings.js",
      exportName: "mountSkillsSettings",
      listKey: "skills",
    },
  ]) {
    let readCalls = 0;
    let resolveRead = null;
    const h = await mountRealSettingsPageHarness({
      modulePath: cfg.modulePath,
      exportName: cfg.exportName,
      apiHandler: (_url, body) => {
        if (body?.action === "read") {
          readCalls += 1;
          return new Promise(resolve => {
            resolveRead = () =>
              resolve({
                ok: true,
                snapshotSeq: 1,
                desktopManagement: true,
                remoteMasked: false,
                readOnly: false,
                instances: LOCAL_3,
                [cfg.listKey]: [],
                discovered: [],
              });
          });
        }
        return Promise.resolve({ ok: true });
      },
    });
    try {
      h.handle.preload();
      h.handle.show();
      assert.equal(readCalls, 1, `${cfg.label} preload() 后紧接着 show() 应复用同一在途 Promise，不得双发 read 请求`);
      resolveRead();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(readCalls, 1);
    } finally {
      h.dispose();
    }

    // 中止隔离：preload() 启动在途读取后 show() 再立即 dispose()，原在途 Promise 返回不得抛错
    let resolveAbortable = null;
    const hAbort = await mountRealSettingsPageHarness({
      modulePath: cfg.modulePath,
      exportName: cfg.exportName,
      apiHandler: (_url, body) => {
        if (body?.action === "read") {
          return new Promise(resolve => {
            resolveAbortable = resolve;
          });
        }
        return Promise.resolve({ ok: true });
      },
    });
    hAbort.handle.preload();
    hAbort.handle.show();
    hAbort.dispose();
    resolveAbortable?.({ ok: true, snapshotSeq: 2, instances: LOCAL_3, [cfg.listKey]: [], discovered: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
  }
});

test("直读 ~/.agents/skills 的实例（Codex / Antigravity）在矩阵与新建弹窗中均可自由开关，不锁定控件", async () => {
  const directInstances = [
    { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true, readsAgentsSkills: true },
    { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true, readsAgentsSkills: false },
    {
      id: "antigravity:local",
      backend: "antigravity",
      name: "Antigravity",
      distribution: "",
      isWsl: false,
      available: true,
      readsAgentsSkills: true,
    },
  ];

  // 1) 真实挂载 skills-settings.js 矩阵页：readsAgentsSkills=true 的实例展示原生配置提示且复选框保持可自由勾选（不锁定）
  const h = await mountRealSettingsPageHarness({
    apiHandler: async () => ({
      ok: true,
      snapshotSeq: 1,
      desktopManagement: true,
      remoteMasked: false,
      readOnly: false,
      instances: directInstances,
      skills: [
        { id: "root-cause", name: "Root Cause", enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false } },
      ],
      discovered: [],
    }),
  });
  try {
    h.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const codexCb = h.host.querySelector('[data-mcp-focus="cell:root-cause::codex:local"]');
    const agyCb = h.host.querySelector('[data-mcp-focus="cell:root-cause::antigravity:local"]');
    assert.ok(codexCb && agyCb, "矩阵页应渲染 Codex 与 Antigravity 复选框");
    assert.equal(codexCb.disabled, false, "Codex 复选框不得因 readsAgentsSkills 而锁定");
    assert.equal(agyCb.disabled, false, "Antigravity 复选框不得因 readsAgentsSkills 而锁定");
    const tipNodes = h.host.querySelectorAll("[data-tip-text]");
    assert.ok(
      tipNodes.some(n => String(n.getAttribute("data-tip-text") || "").includes(".agents")),
      "矩阵页应识别 readsAgentsSkills 展示 ~/.agents/skills 原生配置提示",
    );
  } finally {
    h.dispose();
  }

  // 2) 新建弹窗同样不锁定 readsAgentsSkills 实例复选框
  const restore = createModalTestDom();
  try {
    const modal = openSkillEditModal({
      mode: "create",
      instances: directInstances,
      existingIds: new Set(),
      onSave: async () => {},
    });
    const checkboxes = modal.body.querySelectorAll("input");
    const targetChecks = checkboxes.filter(el => el.type === "checkbox");
    assert.equal(targetChecks.length, 3);
    assert.ok(
      targetChecks.every(cb => cb.disabled === false),
      "Codex 与 Antigravity 复选框均须可自由勾选/取消",
    );
    modal.close("test");
  } finally {
    restore();
  }
});

test("Skills 行级更多菜单同时提供「在全部实例开启」与「从全部实例关闭」，按在线实例状态筛选与置灰", async () => {
  const partialSkill = {
    id: "root-cause",
    name: "Root Cause",
    enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allEnabledSkill = {
    id: "all-on",
    name: "All On",
    enabled: { "codex:local": true, "claude:local": true, "antigravity:local": true, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allDisabledSkill = {
    id: "all-off",
    name: "All Off",
    enabled: { "codex:local": false, "claude:local": false, "antigravity:local": false, "claude:wsl:u": false, "antigravity:wsl:d": true },
  };

  // 离线实例（antigravity:wsl:d, available: false）既不进入批量开启列表，也不进入批量关闭列表
  assert.deepEqual(
    bulkToggleTargetInstances(partialSkill, MULTI_5, true).map(i => i.id),
    ["claude:local", "antigravity:local"],
  );
  assert.deepEqual(
    bulkToggleTargetInstances(partialSkill, MULTI_5, false).map(i => i.id),
    ["codex:local", "claude:wsl:u"],
  );
  assert.deepEqual(bulkToggleTargetInstances(allEnabledSkill, MULTI_5, true), [], "全部在线实例已开启时无可开启项");
  assert.equal(bulkToggleTargetInstances(allEnabledSkill, MULTI_5, false).length, 4);
  assert.equal(bulkToggleTargetInstances(allDisabledSkill, MULTI_5, true).length, 4);
  assert.deepEqual(bulkToggleTargetInstances(allDisabledSkill, MULTI_5, false), [], "全部在线实例已关闭时无可关闭项");

  // 真实挂载 skills-settings.js：校验更多菜单顺序、图标、禁用逻辑与全开/全关触发 toggleBatch
  const popupTriggers = [];
  const apiCalls = [];
  const h = await mountRealSettingsPageHarness({
    popupTriggers,
    apiHandler: async (_url, body) => {
      apiCalls.push(structuredClone(body));
      return {
        ok: true,
        snapshotSeq: 1,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: MULTI_5.map(i => ({ ...i, revision: `rev-${i.id}` })),
        skills: [structuredClone(partialSkill), structuredClone(allEnabledSkill), structuredClone(allDisabledSkill)],
        discovered: [],
        batchReport: { succeeded: (body.targets || []).map(t => t.instanceId), failed: [] },
      };
    },
  });
  try {
    h.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const openMenuFor = id => {
      const btn = h.host.querySelector(`[data-mcp-focus="more:${id}"]`);
      assert.ok(btn, `应渲染 ${id} 更多操作按钮`);
      btn.dispatch("click");
      return popupTriggers.at(-1).menuOptions;
    };
    const partialItems = openMenuFor("root-cause");
    const enableIdx = partialItems.findIndex(i => i.label === "在全部实例开启");
    const disableIdx = partialItems.findIndex(i => i.label === "从全部实例关闭");
    assert.ok(enableIdx >= 0 && disableIdx >= 0 && enableIdx < disableIdx, "「在全部实例开启」应排在「从全部实例关闭」上方");
    assert.equal(partialItems[enableIdx].icon, "check");
    assert.equal(partialItems[disableIdx].icon, "close");
    assert.equal(partialItems[enableIdx].disabled, false);
    assert.equal(partialItems[disableIdx].disabled, false);

    const allOnItems = openMenuFor("all-on");
    assert.equal(allOnItems.find(i => i.label === "在全部实例开启").disabled, true);
    assert.equal(allOnItems.find(i => i.label === "从全部实例关闭").disabled, false);

    const allOffItems = openMenuFor("all-off");
    assert.equal(allOffItems.find(i => i.label === "在全部实例开启").disabled, false);
    assert.equal(allOffItems.find(i => i.label === "从全部实例关闭").disabled, true);

    partialItems[enableIdx].action();
    await new Promise(resolve => setTimeout(resolve, 0));
    const enableBatch = apiCalls.find(c => c.action === "toggleBatch" && c.enabled === true);
    assert.deepEqual(
      enableBatch?.targets?.map(t => t.instanceId),
      ["claude:local", "antigravity:local"],
    );

    partialItems[disableIdx].action();
    await new Promise(resolve => setTimeout(resolve, 0));
    const disableBatch = apiCalls.find(c => c.action === "toggleBatch" && c.enabled === false);
    assert.deepEqual(
      disableBatch?.targets?.map(t => t.instanceId),
      ["codex:local", "claude:wsl:u"],
    );
  } finally {
    h.dispose();
  }
});

test("Skills 设置页关闭正常信息通知，仅保留异常通知", async () => {
  const popupTriggers = [];
  let mode = "ok";
  let seq = 1;
  const makeSnap = (extra = {}) => ({
    ok: true,
    snapshotSeq: ++seq,
    desktopManagement: true,
    remoteMasked: false,
    readOnly: false,
    instances: LOCAL_3.map(i => ({ ...i, revision: `rev-${i.id}` })),
    skills: [{ id: "root-cause", name: "Root Cause", enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false } }],
    discovered: [],
    ...extra,
  });
  const h = await mountRealSettingsPageHarness({
    popupTriggers,
    apiHandler: async (_url, body) => {
      if (body.action === "read") {
        if (mode === "read-fail") throw new Error("读取异常");
        return makeSnap();
      }
      if (body.action === "toggle") {
        if (mode === "toggle-fail") throw new Error("单格切换异常");
        if (mode === "toggle-conflict")
          throw Object.assign(new Error("目录已在外部变化"), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
        return makeSnap();
      }
      if (body.action === "toggleBatch") {
        if (mode === "batch-fail") throw new Error("批量请求失败");
        if (mode === "batch-partial") {
          return makeSnap({
            batchReport: { succeeded: ["claude:local"], failed: [{ instanceId: "antigravity:local", message: "同步失败" }] },
          });
        }
        return makeSnap({ batchReport: { succeeded: (body.targets || []).map(t => t.instanceId), failed: [] } });
      }
      if (body.action === "delete") {
        if (mode === "delete-fail") throw new Error("删除失败");
        if (mode === "delete-partial") return makeSnap({ syncReport: { failed: ["codex:local"] } });
        return makeSnap();
      }
      return makeSnap();
    },
  });
  try {
    h.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));

    // 1) 正常单格切换、批量开启与删除均不弹出信息通知
    const cb = h.host.querySelector('[data-mcp-focus="cell:root-cause::claude:local"]');
    cb.checked = true;
    cb.dispatch("change");
    await new Promise(resolve => setTimeout(resolve, 0));

    const openMenu = () => {
      h.host.querySelector('[data-mcp-focus="more:root-cause"]').dispatch("click");
      return popupTriggers.at(-1).menuOptions;
    };
    openMenu()
      .find(i => i.label === "在全部实例开启")
      .action();
    await new Promise(resolve => setTimeout(resolve, 0));
    openMenu()
      .find(i => i.label === "删除 Skill")
      .action();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.notices.length, 0, "正常开启/关闭/批量/删除完成后不得弹出信息通知");

    // 2) 各类异常路径均须弹出异常通知（err === true）
    const triggerErr = async (nextMode, act) => {
      const before = h.notices.length;
      mode = nextMode;
      await act();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(h.notices.length, before + 1, `${nextMode} 应弹出 1 条异常通知`);
      assert.equal(h.notices.at(-1).err, true, `${nextMode} 通知必须为异常通知（第二参数 true）`);
    };
    await triggerErr("toggle-fail", () => {
      const c = h.host.querySelector('[data-mcp-focus="cell:root-cause::claude:local"]');
      c.checked = !c.checked;
      c.dispatch("change");
    });
    await triggerErr("batch-partial", () =>
      openMenu()
        .find(i => i.label === "在全部实例开启")
        .action(),
    );
    await triggerErr("batch-fail", () =>
      openMenu()
        .find(i => i.label === "在全部实例开启")
        .action(),
    );
    await triggerErr("delete-partial", () =>
      openMenu()
        .find(i => i.label === "删除 Skill")
        .action(),
    );
    await triggerErr("delete-fail", () =>
      openMenu()
        .find(i => i.label === "删除 Skill")
        .action(),
    );
    await triggerErr("read-fail", () => {
      h.host
        .querySelectorAll("button")
        .find(b => h.collectText(b).includes("重新读取"))
        .dispatch("click");
    });
    await triggerErr("toggle-conflict", () => {
      const c = h.host.querySelector('[data-mcp-focus="cell:root-cause::codex:local"]');
      c.checked = !c.checked;
      c.dispatch("change");
    });
    assert.ok(
      h.notices.every(n => n.err === true),
      "Skills 设置页所有弹出的通知均须为异常通知",
    );
  } finally {
    h.dispose();
  }
});

test("Skill 与 MCP 管理名称右侧标签与名称等高（18px）并保持紧凑均衡内边距", () => {
  const css = loadHarnessCss();
  assert.equal(css.getDeclarationValue(".mcp-name-main", "--mcp-name-line-height"), "18px");
  assert.equal(css.getDeclarationValue(".mcp-server-name", "line-height"), "var(--mcp-name-line-height,18px)");
  for (const sel of [".mcp-name-main > .ui-badge", ".mcp-import-item-top > .ui-badge"]) {
    assert.equal(css.getDeclarationValue(sel, "height"), "var(--mcp-name-line-height,18px)", `${sel} 高度应复用 --mcp-name-line-height`);
    assert.equal(css.getDeclarationValue(sel, "padding"), "0 5px 1px", `${sel} 内边距应为 0 5px 1px`);
    assert.equal(css.getDeclarationValue(sel, "border-radius"), "5px", `${sel} 圆角应为 5px`);
  }
  for (const sel of [".mcp-name-main > .ui-badge.mcp-badge-mono", ".mcp-import-item-top > .ui-badge.mcp-badge-mono"]) {
    assert.equal(css.getDeclarationValue(sel, "padding"), "0 5px", `${sel} 等宽标签内边距应为 0 5px`);
  }
  assert.equal(
    css.getDeclarationValue(".mcp-name-main > .ui-badge.skill-id-badge", "line-height"),
    "calc(var(--mcp-name-line-height,18px) - 2px)",
  );
});

test("Skills 并发调度器支持跨实例并发、同实例串行、批量按目标汇合与源目录独占互斥，并校验 snapshotSeq 防回滚", async () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise(r => {
      resolve = r;
    });
    return { promise, resolve };
  };

  let starts = 0;
  let finishes = 0;
  const scheduler = createInstanceMutationScheduler({
    onStart: () => {
      starts += 1;
    },
    onFinish: () => {
      finishes += 1;
    },
  });

  // 1. 跨实例并发：codex:local 尚未完成时，claude:local 立即并发启动并完成
  const dCodex = deferred();
  const dClaude = deferred();
  const events = [];
  const pCodex = scheduler.enqueueInstance("codex:local", async () => {
    events.push("codex:start");
    await dCodex.promise;
    events.push("codex:end");
  });
  const pClaude = scheduler.enqueueInstance("claude:local", async () => {
    events.push("claude:start");
    await dClaude.promise;
    events.push("claude:end");
  });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(events, ["codex:start", "claude:start"], "不同实例应立即并发执行，不互相阻塞");
  assert.equal(scheduler.pendingCount(), 2);

  // 2. 同实例串行：再提交同一 codex:local 任务，必须等待前一个 codex:local 完成
  const pCodex2 = scheduler.enqueueInstance("codex:local", async () => {
    events.push("codex2:start");
  });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(events, ["codex:start", "claude:start"], "同一实例第二个任务须等待前序完成");

  dClaude.resolve();
  await pClaude;
  assert.deepEqual(events, ["codex:start", "claude:start", "claude:end"]);

  // 3. 批量任务仅汇合所涉实例，不阻塞无关实例 antigravity:local
  const dBatch = deferred();
  const pBatch = scheduler.enqueueBatch(["codex:local", "claude:local"], async () => {
    events.push("batch:start");
    await dBatch.promise;
    events.push("batch:end");
  });
  const pAgy = scheduler.enqueueInstance("antigravity:local", async () => {
    events.push("agy:start");
  });
  await pAgy;
  assert.ok(events.includes("agy:start"), "无关实例不应被目标不包含它的批量任务阻塞");
  assert.ok(!events.includes("batch:start"), "批量任务须等待所涉 codex:local 队列完成");

  dCodex.resolve();
  await pCodex;
  await pCodex2;
  await new Promise(r => setTimeout(r, 0));
  assert.ok(events.includes("batch:start"), "所涉实例全部排空后批量任务应立即执行");

  // 4. 独占任务（upsert/delete/import）等待全部在途任务完成，且阻塞后续新开关任务
  const dExclusive = deferred();
  const pExclusive = scheduler.enqueueExclusive(async () => {
    events.push("exclusive:start");
    await dExclusive.promise;
    events.push("exclusive:end");
  });
  const pAfterExclusive = scheduler.enqueueInstance("claude:local", async () => {
    events.push("after-exclusive:start");
  });
  await new Promise(r => setTimeout(r, 0));
  assert.ok(!events.includes("exclusive:start"), "独占任务须等待批量任务结束");

  dBatch.resolve();
  await pBatch;
  await new Promise(r => setTimeout(r, 0));
  assert.ok(events.includes("exclusive:start"), "在途批量结束后独占任务开始执行");
  assert.ok(!events.includes("after-exclusive:start"), "独占任务执行期间后续开关须等待");

  dExclusive.resolve();
  await Promise.all([pExclusive, pAfterExclusive]);
  assert.equal(scheduler.pendingCount(), 0);
  assert.equal(starts, finishes);
  assert.ok(events.indexOf("exclusive:end") < events.indexOf("after-exclusive:start"));

  // 5. snapshotSeq 防旧快照回滚
  assert.equal(shouldApplySnapshotSeq(5, 6), true);
  assert.equal(shouldApplySnapshotSeq(5, 5), true);
  assert.equal(shouldApplySnapshotSeq(5, 4), false, "迟到的旧 snapshotSeq 必须被丢弃");
  assert.equal(shouldApplySnapshotSeq(5, 0), true, "旧服务端未携带 snapshotSeq 时兼容放行");
  assert.equal(shouldApplySnapshotSeq(0, 1), true);

  // 6. 公共 executeBatchToggle 行为校验：单次 toggleBatch 正常归并与部分冲突提取 + 旧服务端并发回退逐个应用快照
  const appliedSeqs = [];
  const batchRes = await executeBatchToggle({
    request: async body => {
      assert.equal(body.action, "toggleBatch");
      assert.equal(body.targets.length, 2);
      return {
        snapshotSeq: 12,
        batchReport: {
          succeeded: ["codex:local"],
          failed: [
            { instanceId: "claude:local", errorCode: "revisionConflict", conflictInstanceId: "claude:local", message: "目录已变化" },
          ],
        },
      };
    },
    id: "root-cause",
    itemLabel: "Root Cause",
    enabled: true,
    targetIds: ["codex:local", "claude:local", "antigravity:local"],
    latestItem: { id: "root-cause", enabled: { "codex:local": false, "claude:local": false, "antigravity:local": true } },
    latestInstances: LOCAL_3.map(i => ({ ...i, revision: `rev-${i.id}` })),
    registryRevision: "reg-1",
    unsupportedPattern: /不支持的 Skills 操作类型/,
    isPauseWriteError: err => err?.errorCode === "revisionConflict",
    applySnapshot: res => appliedSeqs.push(res.snapshotSeq),
    isStale: () => false,
  });
  assert.deepEqual(batchRes.succeeded, ["codex:local"]);
  assert.equal(batchRes.conflictItem?.conflictInstanceId, "claude:local");
  assert.match(batchRes.errorMessage, /已开启 1 个实例，1 个失败：目录已变化/);
  assert.deepEqual(appliedSeqs, [12]);

  // 旧服务端返回 400 不支持 toggleBatch（且无 snapshotSeq）：按序串行回退逐个 toggle，防快照反序覆盖，遇冲突立即中止
  const fallbackApplied = [];
  const fallbackActions = [];
  const fallbackRes = await executeBatchToggle({
    request: async body => {
      fallbackActions.push(`${body.action}:${body.instanceId || ""}`);
      if (body.action === "toggleBatch") {
        throw Object.assign(new Error("不支持的 Skills 操作类型"), { code: 400 });
      }
      if (body.instanceId === "claude:local") {
        throw Object.assign(new Error("目录已在外部变化"), { code: 409, errorCode: "revisionConflict" });
      }
      return { revFor: body.instanceId };
    },
    id: "root-cause",
    itemLabel: "Root Cause",
    enabled: false,
    targetIds: ["codex:local", "claude:local", "antigravity:local"],
    latestItem: { id: "root-cause", enabled: { "codex:local": true, "claude:local": true, "antigravity:local": true } },
    latestInstances: LOCAL_3.map(i => ({ ...i, revision: `rev-${i.id}` })),
    registryRevision: "reg-1",
    unsupportedPattern: /不支持的 Skills 操作类型/,
    isPauseWriteError: err => err?.errorCode === "revisionConflict",
    applySnapshot: res => fallbackApplied.push(res.revFor),
    isStale: () => false,
  });
  assert.deepEqual(
    fallbackActions,
    ["toggleBatch:", "toggle:codex:local", "toggle:claude:local"],
    "旧服务端串行回退在 claude:local 冲突后应立即中止，不再提交 antigravity:local",
  );
  assert.deepEqual(fallbackRes.succeeded, ["codex:local"]);
  assert.deepEqual(fallbackApplied, ["codex:local"]);
  assert.equal(fallbackRes.conflictItem?.instanceId, "claude:local");

  // 7. 真实挂载 skills-settings.js：单格按实例并发、陈旧 snapshotSeq 不回滚、在途与冲突态忽略广播、重新读取 forceSeq 解锁
  const sharedSubscribers = [];
  const popupTriggers = [];
  const apiCalls = [];
  let resolveCodex = null;
  let resolveClaude = null;
  let conflictNext = false;
  let skillRow = {
    id: "root-cause",
    name: "Root Cause",
    enabled: { "codex:local": true, "claude:local": true, "antigravity:local": false },
  };
  const makeConcurrentSnap = seq => ({
    ok: true,
    snapshotSeq: seq,
    desktopManagement: true,
    remoteMasked: false,
    readOnly: false,
    instances: LOCAL_3.map(i => ({ ...i, revision: `rev-${i.id}-${seq}` })),
    skills: [structuredClone(skillRow)],
    discovered: [],
  });
  const hConc = await mountRealSettingsPageHarness({
    sharedSubscribers,
    popupTriggers,
    apiHandler: async (_url, body) => {
      apiCalls.push(structuredClone(body));
      if (body.action === "read") return makeConcurrentSnap(body.force ? 5 : 10);
      if (body.action === "toggle") {
        if (conflictNext) {
          conflictNext = false;
          throw Object.assign(new Error("目录冲突"), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
        }
        if (body.instanceId === "codex:local") {
          return new Promise(resolve => {
            resolveCodex = () => {
              skillRow.enabled["codex:local"] = Boolean(body.enabled);
              resolve(makeConcurrentSnap(10)); // 故意返回较旧 seq=10
            };
          });
        }
        if (body.instanceId === "claude:local") {
          return new Promise(resolve => {
            resolveClaude = () => {
              skillRow.enabled["claude:local"] = Boolean(body.enabled);
              resolve(makeConcurrentSnap(12)); // 较新 seq=12
            };
          });
        }
      }
      return makeConcurrentSnap(12);
    },
  });
  try {
    hConc.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const codexCb = hConc.host.querySelector('[data-mcp-focus="cell:root-cause::codex:local"]');
    const claudeCb = hConc.host.querySelector('[data-mcp-focus="cell:root-cause::claude:local"]');
    codexCb.checked = false;
    codexCb.dispatch("change");
    claudeCb.checked = false;
    claudeCb.dispatch("change");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(resolveCodex && resolveClaude, "不同实例的单格切换应并发进入请求");

    // 写入在途期间广播 skillsChanged 不得触发额外 read
    const readsBefore = apiCalls.filter(c => c.action === "read").length;
    for (const sub of sharedSubscribers) sub({ skillsChanged: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(apiCalls.filter(c => c.action === "read").length, readsBefore, "在途变更期间广播不得触发重读");

    resolveClaude();
    await new Promise(resolve => setTimeout(resolve, 0));
    resolveCodex();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(hConc.host.querySelector('[data-mcp-focus="cell:root-cause::claude:local"]')?.checked, false);
    assert.equal(
      hConc.host.querySelector('[data-mcp-focus="cell:root-cause::codex:local"]')?.checked,
      true,
      "较旧 snapshotSeq 响应不得覆盖较新快照",
    );

    // 冲突锁定态忽略广播，点击重新读取 forceSeq=true 强制覆盖并解除冲突
    conflictNext = true;
    const c2 = hConc.host.querySelector('[data-mcp-focus="cell:root-cause::codex:local"]');
    c2.checked = false;
    c2.dispatch("change");
    await new Promise(resolve => setTimeout(resolve, 0));
    const readsInConflict = apiCalls.filter(c => c.action === "read").length;
    for (const sub of sharedSubscribers) sub({ skillsChanged: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(apiCalls.filter(c => c.action === "read").length, readsInConflict, "冲突锁定态广播不得绕过锁重读");

    const reloadBtn = hConc.host.querySelectorAll("button").find(b => hConc.collectText(b).includes("重新读取"));
    reloadBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    hConc.host.querySelector('[data-mcp-focus="more:root-cause"]').dispatch("click");
    const recoveredMenu = popupTriggers.at(-1).menuOptions;
    assert.equal(recoveredMenu.find(i => i.label === "在全部实例开启").disabled, false, "强制重新读取后应清除冲突锁并恢复操作");
  } finally {
    hConc.dispose();
  }
});
