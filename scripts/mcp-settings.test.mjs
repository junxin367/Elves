import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";

import {
  MCP_ICON_ONLY_THRESHOLD,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForServer,
  filterMcpServers,
  formatArgsText,
  formatServerTargetPreview,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  maskUrlQuery,
  nativePngIconData,
  parseArgsText,
  shouldApplySnapshotSeq,
  validateMcpDraft,
} from "../assets/harness/features/settings/mcp-header-model.js";
import { openMcpEditModal, openMcpImportModal, openMcpPreviewModal } from "../assets/harness/features/settings/mcp-modals.js";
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

test("方案 B+ 表头阈值：<=3 宽桌面带名称，>=4 多实例及窄桌面/手机只显示图标且始终输出环境分组", () => {
  assert.equal(MCP_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyHeader(LOCAL_3), false);
  assert.equal(isIconOnlyHeader(LOCAL_3, { compact: true }), true);
  assert.equal(isIconOnlyHeader(MULTI_5), true);

  // <=3 实例仍输出默认本机分组，保证表头分组行默认常驻、高度不变
  const localGroups = groupInstancesByEnv(LOCAL_3);
  assert.equal(localGroups.length, 1);
  assert.equal(localGroups[0].isWsl, false);
  assert.equal(localGroups[0].items.length, 3);

  const multiGroups = groupInstancesByEnv(MULTI_5);
  assert.deepEqual(
    multiGroups.map(g => ({ isWsl: g.isWsl, distro: g.distro, count: g.items.length })),
    [
      { isWsl: false, distro: "", count: 3 },
      { isWsl: true, distro: "Ubuntu", count: 1 },
      { isWsl: true, distro: "Debian", count: 1 },
    ],
  );

  // 列宽：带名称模式保护 Antigravity 不截断，纯图标模式收紧至 58px
  assert.equal(instanceColumnWidth(LOCAL_3[0], false), 104);
  assert.equal(instanceColumnWidth(LOCAL_3[2], false), 128);
  assert.equal(instanceColumnWidth(LOCAL_3[2], true), 58);

  assert.equal(distroKey("Ubuntu-24.04"), "ubuntu");
  assert.equal(distroIconName("Ubuntu-24.04"), "ubuntu");
  assert.equal(distroKey("Debian"), "debian");
  assert.equal(distroIconName("Debian"), "debian");
  assert.equal(distroIconName("Arch"), "wsl");
  assert.equal(distroIconName("claude-us"), "wsl");
});

test("URL 脱敏及参数引号解析", () => {
  assert.equal(maskUrlQuery("https://mcp.exa.ai/mcp?exaApiKey=secret123&lang=zh"), "mcp.exa.ai/mcp?exaApiKey=•••&lang=•••");
  assert.equal(formatServerTargetPreview({ transport: "http", url: "https://mcp.exa.ai/mcp?k=1" }, true), "");

  const parsed = parseArgsText('-y "@upstash/context7-mcp" --dir "C:\\My Folder"');
  assert.deepEqual(parsed, ["-y", "@upstash/context7-mcp", "--dir", "C:\\My Folder"]);
  assert.equal(formatArgsText(["-y", "a b"]), '-y "a b"');
});

test("筛选计数与表单校验", () => {
  const servers = [
    {
      id: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "context7"],
      enabled: { "codex:local": true, "claude:local": true },
    },
    { id: "tavily", transport: "sse", url: "https://mcp.tavily.com/mcp", enabled: { "codex:local": false } },
  ];
  assert.equal(enabledCountForServer(servers[0], LOCAL_3), 2);
  assert.equal(enabledCountForInstance(LOCAL_3[0], servers), 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { filter: "enabled" }).length, 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { filter: "disabled" }).length, 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { query: "tavily" }).length, 1);

  const dup = validateMcpDraft(
    { id: "context7", transport: "stdio", command: "npx", envRows: [] },
    { mode: "create", existingIds: new Set(["context7"]) },
  );
  assert.equal(dup.valid, false);
  assert.match(dup.errors.id, /已存在/);

  const badUrl = validateMcpDraft(
    { id: "my-http", transport: "http", url: "ftp://invalid", headerRows: [] },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(badUrl.valid, false);
  assert.match(badUrl.errors.url, /http/);

  const ok = validateMcpDraft(
    { id: "my-http", transport: "http", url: "https://mcp.example.com/mcp", headerRows: [{ key: "Authorization", value: "Bearer x" }] },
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

async function mountRealMcpSettingsHarness({ sessionConfig = {}, apiHandler, sharedSubscribers = [], popupTriggers = [] } = {}) {
  const restore = createModalTestDom();
  const notices = [];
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
      "ui/tooltip.js": {
        installRichHoverTooltip: () => ({ close() {}, dispose() {} }),
      },
      "ui/notice.js": {
        notice: (msg, err = false) => notices.push({ msg, err }),
      },
      "ui/popup.js": {
        activePopup: null,
        closePopup() {},
        togglePopup(trigger) {
          popupTriggers.push(trigger);
        },
      },
      "ui/dialog.js": {
        ...(await import("../assets/harness/ui/dialog.js")),
        confirmAction: async () => true,
      },
      "core/state.js": {
        getConnected: () => true,
        session: {
          transport: "desktop",
          readOnly: false,
          device: { id: "dev-local", createdAtMs: 1 },
          capabilities: { unifiedMcp: true, desktopMcpManagement: true },
          ...sessionConfig,
        },
      },
      "features/api.js": {
        api: (...args) => apiHandler(...args),
      },
      "features/session/capabilities.js": {
        privateInputScope: s => s?.device?.id || "dev-local",
      },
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
  const { mountMcpSettings } = await loader.importModule("features/settings/mcp-settings.js");
  const handle = mountMcpSettings(host);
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

test("MCP 编辑与导入弹窗默认不渲染底部 2 个空错误占位元素，报错按需挂载且清除后移除", async () => {
  const restore = createModalTestDom();
  try {
    let failNextSave = true;
    const modal = openMcpEditModal({
      mode: "update",
      server: { id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], env: {} },
      instances: LOCAL_3,
      existingIds: new Set(["context7"]),
      onSave: async () => {
        if (failNextSave) throw new Error("保存冲突，请重试");
      },
    });

    // 1. 底部无空提交错误槽，且 stdioPanel 末项 envSection 无空校验错误槽、空 KV 列表默认隐藏
    assert.equal(modal.body.querySelectorAll(".mcp-modal-submit-error").length, 0);
    const kvSections = modal.body.querySelectorAll(".mcp-kv-section");
    assert.equal(kvSections.length, 2);
    for (const section of kvSections) {
      assert.equal(section.querySelectorAll(".mcp-field-error").length, 0);
      assert.equal(section.querySelector(".mcp-kv-list").hidden, true);
    }

    // 2. 触发环境变量键名缺失错误：仅在 envSection 底部挂载错误，输入修正后移除
    const addEnvBtn = kvSections[0].querySelector("button");
    addEnvBtn.dispatch("click");
    assert.equal(kvSections[0].querySelector(".mcp-kv-list").hidden, false);
    const valInput = kvSections[0].querySelector(".mcp-kv-val");
    valInput.value = "secret";
    valInput.dispatch("input");

    const saveBtn = modal.foot.children[1];
    saveBtn.dispatch("click");
    await Promise.resolve();
    const envErrors = kvSections[0].querySelectorAll(".mcp-field-error");
    assert.equal(envErrors.length, 1);
    assert.match(envErrors[0].textContent, /未填写键名/);

    const keyInput = kvSections[0].querySelector(".mcp-kv-key");
    keyInput.value = "API_KEY";
    keyInput.dispatch("input");
    assert.equal(kvSections[0].querySelectorAll(".mcp-field-error").length, 0);

    // 3. 触发保存失败：底部按需挂载 mcp-modal-submit-error，修正输入后移除
    saveBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    const submitErrors = modal.body.querySelectorAll(".mcp-modal-submit-error");
    assert.equal(submitErrors.length, 1);
    assert.match(submitErrors[0].textContent, /保存冲突/);

    keyInput.value = "API_KEY_2";
    keyInput.dispatch("input");
    assert.equal(modal.body.querySelectorAll(".mcp-modal-submit-error").length, 0);
    modal.close("test");

    // 4. 从实例导入弹窗默认也不挂空错误槽，导入失败时按需挂载
    const importModal = openMcpImportModal({
      discovered: [{ id: "figma", transport: "http", sources: ["codex:local"], sourceInstanceId: "codex:local" }],
      instances: LOCAL_3,
      onImport: async () => {
        throw new Error("导入失败测试");
      },
    });
    assert.equal(importModal.body.querySelectorAll(".mcp-modal-submit-error").length, 0);
    const importBtn = importModal.foot.querySelector(".ui-button--primary");
    importBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(importModal.body.querySelectorAll(".mcp-modal-submit-error").length, 1);
    assert.match(importModal.body.querySelector(".mcp-modal-submit-error").textContent, /导入失败测试/);
    importModal.close("test");
  } finally {
    restore();
  }
});

test("MCP 环境分组 WSL 企鹅图标统一复用原生 wslIcon 且不染成蓝色", async () => {
  const validPng = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(nativePngIconData(validPng), validPng);
  assert.equal(nativePngIconData("data:image/svg+xml;base64,PHN2Zz4="), null);
  assert.equal(nativePngIconData("javascript:alert(1)"), null);
  assert.equal(nativePngIconData(""), null);

  // 真实挂载 mcp-settings.js：确认桌面表头与移动端分组同时使用原生 PNG wslIcon，缺失/非法时回退内置 SVG
  const instancesWithCustomWsl = [
    ...LOCAL_3,
    { id: "claude:wsl:arch", backend: "claude", name: "Claude", distribution: "Arch", isWsl: true, available: true },
  ];
  const sampleSnapshot = {
    ok: true,
    snapshotSeq: 1,
    desktopManagement: true,
    remoteMasked: false,
    readOnly: false,
    instances: instancesWithCustomWsl,
    servers: [{ id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], enabled: { "codex:local": true } }],
    discovered: [],
  };
  const hWithIcon = await mountRealMcpSettingsHarness({
    sessionConfig: { wslIcon: validPng },
    apiHandler: async () => structuredClone(sampleSnapshot),
  });
  try {
    hWithIcon.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const desktopWslPill = hWithIcon.host.querySelector(".mcp-group-pill[data-env=wsl]");
    const mobileWslGlyph = hWithIcon.host.querySelector(".mcp-mobile-env-glyph[data-env=wsl]");
    assert.ok(desktopWslPill, "桌面表头应渲染 WSL 环境分组条");
    assert.ok(mobileWslGlyph, "移动端卡片应渲染 WSL 环境分组图标");
    const desktopImg = desktopWslPill.querySelector(".mcp-env-native-icon");
    const mobileImg = mobileWslGlyph.querySelector(".mcp-env-native-icon");
    assert.equal(desktopImg?.src, validPng, "桌面表头 WSL 分组应使用 session.wslIcon 原生 PNG");
    assert.equal(mobileImg?.src, validPng, "移动端 WSL 分组应使用 session.wslIcon 原生 PNG");
  } finally {
    hWithIcon.dispose();
  }

  const hFallback = await mountRealMcpSettingsHarness({
    sessionConfig: { wslIcon: "javascript:alert(1)" },
    apiHandler: async () => structuredClone(sampleSnapshot),
  });
  try {
    hFallback.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const desktopWslPill = hFallback.host.querySelector(".mcp-group-pill[data-env=wsl]");
    const mobileWslGlyph = hFallback.host.querySelector(".mcp-mobile-env-glyph[data-env=wsl]");
    assert.equal(desktopWslPill.querySelector(".mcp-env-native-icon"), null, "非法 wslIcon 不得渲染 img");
    assert.ok(desktopWslPill.querySelector(".ui-icon"), "非法 wslIcon 时桌面分组应回退内置矢量图标");
    assert.equal(mobileWslGlyph.querySelector(".mcp-env-native-icon"), null);
    assert.ok(mobileWslGlyph.querySelector(".ui-icon"), "非法 wslIcon 时移动端分组应回退内置矢量图标");
  } finally {
    hFallback.dispose();
  }

  const css = loadHarnessCss();
  const desktopWslDecls = css.getDeclarationEntries(".mcp-group-pill[data-env=wsl]");
  const mobileWslDecls = css.getDeclarationEntries(".mcp-mobile-env-glyph[data-env=wsl]");
  assert.ok(
    desktopWslDecls.length > 0 && desktopWslDecls.every(d => !d.value.includes("--info")),
    "桌面 WSL 分组条不得使用蓝色 var(--info)",
  );
  assert.ok(
    mobileWslDecls.length > 0 && mobileWslDecls.every(d => !d.value.includes("--info")),
    "移动端 WSL 分组图标不得使用蓝色 var(--info)",
  );
  for (const sel of [
    ".mcp-group-pill > .ui-icon",
    ".mcp-group-pill > .mcp-env-native-icon",
    ".mcp-mobile-env-glyph > .ui-icon",
    ".mcp-mobile-env-glyph > .mcp-env-native-icon",
  ]) {
    assert.equal(css.getDeclarationValue(sel, "width"), "12px", `${sel} 宽度应为 12px`);
    assert.equal(css.getDeclarationValue(sel, "height"), "12px", `${sel} 高度应为 12px`);
  }
});

test("Claude 实例图标采用官方满幅 12 瓣星芒实心填充，与 Codex、Antigravity 视觉体量对齐", async () => {
  const restore = createModalTestDom();
  try {
    const { icon } = await import("../assets/harness/ui/icons.js");
    const claudeIcon = icon("claude");
    assert.equal(claudeIcon.dataset.backend, "claude");
    assert.match(claudeIcon.innerHTML, /viewBox="0 0 24 24"/);
    assert.match(claudeIcon.innerHTML, /fill="currentColor" stroke="none"/);
    assert.match(claudeIcon.innerHTML, /m4\.714 15\.956/);
  } finally {
    restore();
  }
});

test("MCP 导入弹窗在多实例凭据存在差异时支持单选来源，编辑与原生映射弹窗按需展示差异并支持一键同步", async () => {
  const restore = createModalTestDom();
  try {
    // 1) 从实例导入弹窗：多实例凭据不同 -> 单选切换第二个来源并提交其 sourceInstanceId（导入期间锁定控件）
    let importedPayload = null;
    let resolveImport = null;
    const importModal = openMcpImportModal({
      discovered: [
        {
          id: "mcp-server-tapd",
          transport: "stdio",
          targetPreview: "uvx mcp-server-tapd",
          sourceInstanceId: "codex:local",
          sources: ["codex:local", "claude:local"],
          hasSourceDiff: true,
          sourceDiffNote: "多实例配置存在差异（环境变量不同（TAPD_ACCESS_TOKEN）），请单选其中一个实例导入。",
          sourceOptions: [
            {
              instanceId: "codex:local",
              transport: "stdio",
              targetPreview: "uvx mcp-server-tapd",
              enabled: true,
              variantLabel: "凭据版本 A",
            },
            {
              instanceId: "claude:local",
              transport: "stdio",
              targetPreview: "uvx mcp-server-tapd",
              enabled: true,
              variantLabel: "凭据版本 B",
            },
          ],
        },
      ],
      instances: LOCAL_3,
      onImport: items =>
        new Promise(resolve => {
          importedPayload = items;
          resolveImport = resolve;
        }),
    });

    const radios = importModal.body.querySelectorAll(".mcp-import-source-radio");
    const importCb = importModal.body.querySelector("input");
    assert.equal(radios.length, 2, "多实例差异项应渲染互斥单选来源");
    assert.equal(radios[0].checked, true);
    assert.equal(radios[1].checked, false);

    // 切换选中 claude:local
    radios[0].checked = false;
    radios[1].checked = true;
    radios[1].dispatch("change");

    const importList = importModal.body.querySelector(".mcp-import-list");
    const importBtn = importModal.foot.querySelector(".ui-button--primary");
    importBtn.dispatch("click");
    assert.equal(importList.classList.contains("is-importing"), true, "导入期间列表容器应标记禁用态");
    assert.equal(importCb.disabled, true, "导入期间复选框应禁用");
    assert.equal(radios[0].disabled, true, "导入期间单选来源按钮应禁用");
    resolveImport();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(importedPayload, [{ id: "mcp-server-tapd", sourceInstanceId: "claude:local" }]);
    importModal.close("test");

    // 2) 编辑弹窗：存在 instanceDiffs 时按需渲染差异块，无差异时不渲染
    const editWithDiff = openMcpEditModal({
      mode: "update",
      server: {
        id: "mcp-server-tapd",
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-tapd"],
        env: {},
        instanceDiffs: [
          { instanceId: "claude:local", summary: ["环境变量不同（TAPD_ACCESS_TOKEN）"], targetPreview: "uvx mcp-server-tapd" },
        ],
      },
      instances: LOCAL_3,
      existingIds: new Set(["mcp-server-tapd"]),
      onSave: async () => {},
    });
    assert.equal(editWithDiff.body.querySelectorAll(".mcp-diff-callout").length, 1);
    editWithDiff.close("test");

    // 3) 原生配置映射弹窗：展示差异并支持一键同步，同步期间禁止底栏关闭按钮强关，同步后自动隐藏差异块
    let syncCalls = 0;
    let resolveSync = null;
    const previewModal = openMcpPreviewModal({
      serverId: "mcp-server-tapd",
      server: {
        id: "mcp-server-tapd",
        instanceDiffs: [
          { instanceId: "claude:local", summary: ["环境变量不同（TAPD_ACCESS_TOKEN）"], targetPreview: "uvx mcp-server-tapd" },
        ],
      },
      instances: LOCAL_3,
      hasWsl: false,
      canSync: true,
      onSync: () =>
        new Promise(resolve => {
          syncCalls += 1;
          resolveSync = resolve;
        }),
      fetchPreview: async () => ({ previews: { codexToml: "[mcp_servers.mcp-server-tapd]", claudeJson: "{}", antigravityJson: "{}" } }),
    });
    const diffHost = previewModal.body.querySelector(".mcp-diff-host");
    assert.equal(diffHost.hidden, false);
    const syncBtn = diffHost.querySelector("button");
    const closeBtn = previewModal.foot.querySelector(".ui-button--primary");
    assert.ok(syncBtn, "原生映射弹窗存在差异且可写时应提供一键同步按钮");
    syncBtn.dispatch("click");
    assert.equal(closeBtn.disabled, true, "同步期间底栏关闭按钮应禁用");
    closeBtn.dispatch("click");
    assert.equal(previewModal.dialog.open, true, "同步期间点击关闭按钮不得强行关闭弹窗");
    resolveSync({ id: "mcp-server-tapd", instanceDiffs: [] });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(syncCalls, 1);
    assert.equal(closeBtn.disabled, false);
    assert.equal(diffHost.hidden, true, "全部实例同步一致后应隐藏差异区");
    previewModal.close("test");

    // 4) 真实挂载主界面：存在未纳管 MCP 时底栏与按钮角标只提示“发现 N 个未纳管的 MCP”，不再出现“未纳管或存在差异”
    const hPage = await mountRealMcpSettingsHarness({
      apiHandler: async () => ({
        ok: true,
        snapshotSeq: 1,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: LOCAL_3,
        servers: [],
        discovered: [
          { id: "ext-1", transport: "stdio", targetPreview: "npx ext-1", sources: ["codex:local"] },
          { id: "ext-2", transport: "http", targetPreview: "https://example.com", sources: ["claude:local"] },
        ],
      }),
    });
    try {
      hPage.handle.show();
      await new Promise(resolve => setTimeout(resolve, 0));
      const importDot = hPage.host.querySelector(".mcp-button-dot");
      assert.equal(importDot?.hidden, false);
      assert.equal(importDot?.getAttribute("aria-label"), "发现 2 个未纳管的 MCP");
      const pageText = hPage.collectText(hPage.host);
      assert.doesNotMatch(pageText, /未纳管或存在差异/);
      assert.match(pageText, /发现 2 个未纳管的 MCP/);
    } finally {
      hPage.dispose();
    }
  } finally {
    restore();
  }
});

test("MCP 行级更多菜单同时提供「在全部实例开启」与「从全部实例关闭」，并复用公共并发调度与 toggleBatch", async () => {
  const partialServer = {
    id: "context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "context7"],
    enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allOnServer = {
    id: "all-on",
    transport: "stdio",
    command: "npx",
    args: ["-y", "all-on"],
    enabled: { "codex:local": true, "claude:local": true, "antigravity:local": true, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allOffServer = {
    id: "all-off",
    transport: "stdio",
    command: "npx",
    args: ["-y", "all-off"],
    enabled: { "codex:local": false, "claude:local": false, "antigravity:local": false, "claude:wsl:u": false, "antigravity:wsl:d": true },
  };

  assert.deepEqual(
    bulkToggleTargetInstances(partialServer, MULTI_5, true).map(i => i.id),
    ["claude:local", "antigravity:local"],
  );
  assert.deepEqual(
    bulkToggleTargetInstances(partialServer, MULTI_5, false).map(i => i.id),
    ["codex:local", "claude:wsl:u"],
  );
  assert.deepEqual(bulkToggleTargetInstances(allOnServer, MULTI_5, true), []);
  assert.equal(bulkToggleTargetInstances(allOnServer, MULTI_5, false).length, 4);
  assert.equal(bulkToggleTargetInstances(allOffServer, MULTI_5, true).length, 4);
  assert.deepEqual(bulkToggleTargetInstances(allOffServer, MULTI_5, false), []);

  // 确认 MCP 复用公共调度器支持跨实例并发与 snapshotSeq 防回滚
  const scheduler = createInstanceMutationScheduler();
  let releaseFirst;
  const firstDone = new Promise(r => {
    releaseFirst = r;
  });
  const order = [];
  const p1 = scheduler.enqueueInstance("codex:local", async () => {
    order.push("codex:start");
    await firstDone;
    order.push("codex:end");
  });
  const p2 = scheduler.enqueueInstance("claude:wsl:u", async () => {
    order.push("wsl:done");
  });
  await p2;
  assert.deepEqual(order, ["codex:start", "wsl:done"], "不同实例的 MCP 开关应并发完成");
  releaseFirst();
  await p1;
  assert.equal(shouldApplySnapshotSeq(10, 9), false);
  assert.equal(shouldApplySnapshotSeq(10, 10), true);

  // 真实挂载 mcp-settings.js：验证更多菜单项排序/图标/禁用态、批量 toggleBatch、单格并发防回滚与冲突/在途写入屏蔽外部广播重读
  const popupTriggers = [];
  const sharedSubscribers = [];
  const apiCalls = [];
  let pendingToggleCodex = null;
  let pendingToggleWsl = null;
  let currentSeq = 10;
  const makeSnapshot = (servers, seq = currentSeq) => ({
    ok: true,
    snapshotSeq: seq,
    desktopManagement: true,
    remoteMasked: false,
    readOnly: false,
    instances: MULTI_5.map(i => ({ ...i, revision: `rev-${i.id}-${seq}` })),
    servers: structuredClone(servers),
    discovered: [],
  });
  let serverState = [structuredClone(partialServer), structuredClone(allOnServer), structuredClone(allOffServer)];
  let nextToggleShouldConflict = false;

  const h = await mountRealMcpSettingsHarness({
    popupTriggers,
    sharedSubscribers,
    apiHandler: async (_url, body) => {
      apiCalls.push(structuredClone(body));
      if (body.action === "read") {
        if (body.force) {
          // 强制重新读取即使 snapshotSeq 更小也应以 forceSeq: true 覆盖并清除冲突
          return makeSnapshot(serverState, 5);
        }
        return makeSnapshot(serverState, currentSeq);
      }
      if (body.action === "toggleBatch") {
        const target = serverState.find(s => s.id === body.id);
        for (const entry of body.targets || []) target.enabled[entry.instanceId] = Boolean(body.enabled);
        currentSeq += 1;
        return {
          ...makeSnapshot(serverState, currentSeq),
          batchReport: { succeeded: (body.targets || []).map(e => e.instanceId), failed: [] },
        };
      }
      if (body.action === "toggle") {
        if (nextToggleShouldConflict) {
          nextToggleShouldConflict = false;
          throw Object.assign(new Error("配置文件已在外部变化"), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
        }
        if (body.instanceId === "codex:local") {
          return new Promise(resolve => {
            pendingToggleCodex = () => {
              const target = serverState.find(s => s.id === body.id);
              target.enabled[body.instanceId] = Boolean(body.enabled);
              // 故意返回较旧的 snapshotSeq (10)，检验不回滚较新响应 (12)
              resolve(makeSnapshot(serverState, 10));
            };
          });
        }
        if (body.instanceId === "claude:wsl:u") {
          return new Promise(resolve => {
            pendingToggleWsl = () => {
              const target = serverState.find(s => s.id === body.id);
              target.enabled[body.instanceId] = Boolean(body.enabled);
              currentSeq = 12;
              resolve(makeSnapshot(serverState, 12));
            };
          });
        }
      }
      return makeSnapshot(serverState, currentSeq);
    },
  });
  try {
    h.handle.show();
    await new Promise(resolve => setTimeout(resolve, 0));

    // 1) 行级更多菜单项顺序、图标与禁用态
    const openMenuFor = id => {
      const btn = h.host.querySelector(`[data-mcp-focus="more:${id}"]`);
      assert.ok(btn, `应渲染 ${id} 的更多操作按钮`);
      if (typeof btn.onclick === "function") btn.onclick();
      else btn.dispatch("click");
      return popupTriggers.at(-1).menuOptions;
    };
    const partialItems = openMenuFor("context7");
    const enableIdx = partialItems.findIndex(item => item.label === "在全部实例开启");
    const disableIdx = partialItems.findIndex(item => item.label === "从全部实例关闭");
    assert.ok(enableIdx >= 0 && disableIdx >= 0, "更多菜单必须同时提供全开与全关选项");
    assert.ok(enableIdx < disableIdx, "「在全部实例开启」应排在「从全部实例关闭」上方");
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

    // 2) 点击「在全部实例开启」触发单次 toggleBatch，仅作用于未开启在线实例
    partialItems[enableIdx].action();
    await new Promise(resolve => setTimeout(resolve, 0));
    const batchCall = apiCalls.find(c => c.action === "toggleBatch" && c.id === "context7");
    assert.ok(batchCall, "全开应调用 toggleBatch");
    assert.equal(batchCall.enabled, true);
    assert.deepEqual(
      batchCall.targets.map(t => t.instanceId),
      ["claude:local", "antigravity:local"],
    );

    // 3) 不同实例单格并发切换 + 在途变更期间忽略外部 mcpChanged 广播 + 陈旧 snapshotSeq 不回滚
    const codexCb = h.host.querySelector('[data-mcp-focus="cell:context7::codex:local"]');
    const wslCb = h.host.querySelector('[data-mcp-focus="cell:context7::claude:wsl:u"]');
    const toggleCb = cb => {
      cb.checked = !cb.checked;
      cb.dispatch("change");
    };
    toggleCb(codexCb);
    toggleCb(wslCb);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(pendingToggleCodex && pendingToggleWsl, "两个不同实例的单格切换应并发进入请求");

    // 变更在途时收到共享 mcpChanged 广播不得发起额外 read
    const readCountBeforeShared = apiCalls.filter(c => c.action === "read").length;
    for (const sub of sharedSubscribers) sub({ mcpChanged: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(apiCalls.filter(c => c.action === "read").length, readCountBeforeShared, "存在在途写入时不得因 mcpChanged 重读");

    // 先完成较新 seq=12，再完成较旧 seq=10
    pendingToggleWsl();
    await new Promise(resolve => setTimeout(resolve, 0));
    pendingToggleCodex();
    await new Promise(resolve => setTimeout(resolve, 0));
    // 较旧 seq=10 被丢弃，context7 在 codex:local 上仍保持上一次最新快照(12)的开启态，而 claude:wsl:u 已关闭
    const afterRaceCodex = h.host.querySelector('[data-mcp-focus="cell:context7::codex:local"]')?.checked;
    const afterRaceWsl = h.host.querySelector('[data-mcp-focus="cell:context7::claude:wsl:u"]')?.checked;
    assert.equal(afterRaceWsl, false);
    assert.equal(afterRaceCodex, true, "较旧 snapshotSeq 响应不得覆盖较新快照");

    // 4) 写入冲突后菜单全开/全关置灰且忽略 mcpChanged，点击「重新读取」强制 forceSeq 恢复
    nextToggleShouldConflict = true;
    toggleCb(h.host.querySelector('[data-mcp-focus="cell:context7::codex:local"]'));
    await new Promise(resolve => setTimeout(resolve, 0));
    const conflictItems = openMenuFor("context7");
    assert.equal(conflictItems.find(i => i.label === "在全部实例开启").disabled, true);
    assert.equal(conflictItems.find(i => i.label === "从全部实例关闭").disabled, true);
    const readCountInConflict = apiCalls.filter(c => c.action === "read").length;
    for (const sub of sharedSubscribers) sub({ mcpChanged: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(apiCalls.filter(c => c.action === "read").length, readCountInConflict, "冲突锁定态下不得因 mcpChanged 静默重读");

    const reloadBtn = h.host.querySelectorAll("button").find(b => h.collectText(b).includes("重新读取"));
    assert.ok(reloadBtn, "底栏应提供重新读取按钮");
    reloadBtn.dispatch("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    const recoveredItems = openMenuFor("context7");
    assert.equal(recoveredItems.find(i => i.label === "从全部实例关闭").disabled, false, "强制重新读取后应清除冲突锁并覆盖快照");
  } finally {
    h.dispose();
  }
});
