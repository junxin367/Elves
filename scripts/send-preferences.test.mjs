// OPT-003（设置中切换会话发送方式）+ OPT-010（发送快捷键切换）单元测试与真实无头 Chromium 端到端验收。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import reactPlugin from "@vitejs/plugin-react";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build as viteBuild, createServer as createWorkspaceViteServer } from "vite";
import "./harness-test-safety.mjs";
import { canSteerRunningTurn } from "../assets/harness/core/action-guards.js";
import { mountSettingsIslandInBrowser } from "./extension-settings-test-helper.mjs";
import { launchHeadlessBrowser } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import {
  findJsxOpenings,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getPropertyKeyName,
  hasAstNode,
  parseTsxFile,
  unwrapTsExpr,
} from "./harness-ast.mjs";
import { REPO_ROOT, createSharedWorkspaceIslandBrowser, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const {
  SEND_SHORTCUT_MODES,
  SESSION_SEND_MODES,
  formatSendShortcutLabels,
  normalizeSendShortcut,
  normalizeSessionSendMode,
  resolveEffectiveSessionSendMode,
  resolveSendShortcutAction,
  shouldResetComposerModelChoice,
} = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
const { defaultSharedSettings } = await importWorkspaceModule("apps/elves-workspace/src/protocol/settings/shared-state.ts");
const { buildEditorShortcutEntries, buildSideSessionShortcutEntries, formatSessionSendModeLabels } = await importWorkspaceModule(
  "apps/elves-workspace/src/pages/settings/model/sharedSettingsModel.ts",
);

let sharedBrowser = null;
let workspaceSsrServer = null;
let workspaceSsrCacheDir = null;

async function ensureSharedBrowser() {
  if (!sharedBrowser) {
    sharedBrowser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-opt003-010-" });
  }
  return sharedBrowser;
}

async function loadWorkspaceSsrModule(modulePath) {
  if (!workspaceSsrServer) {
    workspaceSsrCacheDir = path.resolve(os.tmpdir(), `elves-vite-send-pref-${process.pid}-${Date.now()}`);
    workspaceSsrServer = await createWorkspaceViteServer({
      configFile: path.resolve(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.resolve(REPO_ROOT, "apps/elves-workspace"),
      cacheDir: workspaceSsrCacheDir,
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return workspaceSsrServer.ssrLoadModule(modulePath);
}

test.after(async () => {
  await sharedBrowser?.close();
  if (workspaceSsrServer) {
    await workspaceSsrServer.close();
    workspaceSsrServer = null;
  }
  if (workspaceSsrCacheDir) {
    rmSync(workspaceSsrCacheDir, { recursive: true, force: true });
    workspaceSsrCacheDir = null;
  }
});

test("OPT-010 + OPT-003 纯规则矩阵：默认值、按键仲裁、macOS/Windows 标签与受限降级判定", () => {
  // 1) 默认共享设置值保持现行习惯
  const defaults = defaultSharedSettings();
  assert.equal(defaults.sendShortcut, "ctrl_enter");
  assert.equal(defaults.sessionSendMode, "queue");
  assert.deepEqual(SEND_SHORTCUT_MODES, ["ctrl_enter", "enter"]);
  assert.deepEqual(SESSION_SEND_MODES, ["queue", "steer"]);
  assert.equal(normalizeSendShortcut("enter"), "enter");
  assert.equal(normalizeSendShortcut("unknown"), "ctrl_enter");
  assert.equal(normalizeSessionSendMode("steer"), "steer");
  assert.equal(normalizeSessionSendMode("unknown"), "queue");

  // 2) Windows/Linux 与 macOS 文案标签
  const winEnter = formatSendShortcutLabels("enter", { isMac: false });
  assert.equal(winEnter.sendKey, "Enter");
  assert.equal(winEnter.newlineKey, "Ctrl + Enter");
  assert.equal(winEnter.settingSummary, "Enter 发送，Ctrl + Enter 换行");
  assert.match(winEnter.sidePlaceholder, /Enter 发送/);

  const macCtrl = formatSendShortcutLabels("ctrl_enter", { isMac: true });
  assert.equal(macCtrl.sendKey, "⌘ + Enter");
  assert.equal(macCtrl.newlineKey, "Enter");
  assert.equal(macCtrl.settingSummary, "⌘ + Enter 发送，Enter 换行");
  assert.match(macCtrl.sidePlaceholder, /⌘ \+ Enter 发送/);

  assert.equal(formatSessionSendModeLabels("queue", { isMac: false }).settingSummary, "执行中默认排队，Ctrl + Shift + Enter 立即引导");
  assert.equal(formatSessionSendModeLabels("queue", { isMac: true }).settingSummary, "执行中默认排队，⌘ + Shift + Enter 立即引导");
  assert.equal(formatSessionSendModeLabels("steer", { isMac: false }).settingSummary, "执行中默认引导，不可用时自动排队");
  assert.equal(formatSessionSendModeLabels("steer", { isMac: true }).settingSummary, "执行中默认引导，不可用时自动排队");

  // 3) ctrl_enter 模式按键仲裁
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true }, { mode: "ctrl_enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true }, { mode: "ctrl_enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "ctrl_enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "ctrl_enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "ctrl_enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "ctrl_enter", allowSteerShortcut: true }), "steer");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true, shiftKey: true }, { mode: "ctrl_enter", allowSteerShortcut: true }), "steer");
  assert.equal(
    resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true, repeat: true }, { mode: "ctrl_enter", allowSteerShortcut: true }),
    "ignore",
  );
  assert.equal(
    resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true, isComposing: true }, { mode: "ctrl_enter", allowSteerShortcut: true }),
    "ignore",
  );
  assert.equal(
    resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true, keyCode: 229 }, { mode: "ctrl_enter", allowSteerShortcut: true }),
    "ignore",
  );
  assert.equal(
    resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true, altKey: true }, { mode: "ctrl_enter", allowSteerShortcut: true }),
    "none",
  );
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, altKey: true }, { mode: "ctrl_enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, repeat: true }, { mode: "ctrl_enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, isComposing: true }, { mode: "ctrl_enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, keyCode: 229 }, { mode: "ctrl_enter" }), "ignore");

  // 4) enter 模式按键仲裁（Ctrl/⌘+Enter 主换行，保留 Shift+Enter 兼容换行，防重与 IME 保护）
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", repeat: true }, { mode: "enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", isComposing: true }, { mode: "enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", keyCode: 229 }, { mode: "enter" }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "enter", isComposing: true }), "ignore");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true }, { mode: "enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true }, { mode: "enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "enter", allowShiftEnterNewline: false }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", altKey: true }, { mode: "enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "enter" }), "none");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "enter", allowSteerShortcut: true }), "steer");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true, shiftKey: true }, { mode: "enter", allowSteerShortcut: true }), "steer");
  assert.equal(
    resolveSendShortcutAction(
      { key: "Enter", ctrlKey: true, shiftKey: true },
      { mode: "enter", allowSteerShortcut: true, touchOnly: true, isAppleTouch: true },
    ),
    "steer",
  );
  // 4b) 手机/PWA/Android 触屏软键盘在 enter 模式下保底换行，Android 外接物理键盘（code="Enter"）遵循设置
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "" }, { mode: "enter", touchOnly: true, isAppleTouch: false }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "Unidentified" }, { mode: "enter", touchOnly: true, isAppleTouch: false }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "Enter" }, { mode: "enter", touchOnly: true, isAppleTouch: false }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", code: "Enter" }, { mode: "enter", touchOnly: true, isAppleTouch: true }), "newline");

  // 5) 会话执行中有效发送方式判定与 5 类受限态静默降级
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: false, serviceSupported: true }).effective, "idle");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "queue", active: true, serviceSupported: true }).effective, "queue");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: false }).effective, "queue");
  assert.equal(resolveEffectiveSessionSendMode({ preference: "steer", active: true, serviceSupported: true, backend: "codex" }).effective, "steer");
  assert.equal(
    resolveEffectiveSessionSendMode({
      preference: "steer",
      active: true,
      serviceSupported: true,
      backend: "claude",
      claudeNativeQueue: true,
    }).effective,
    "steer",
  );

  const compactRes = resolveEffectiveSessionSendMode({ preference: "steer", active: true, compacting: true, serviceSupported: true });
  assert.equal(compactRes.effective, "queue");
  assert.equal(compactRes.restricted, true);
  assert.match(compactRes.restrictedReason, /压缩/);

  const reqRes = resolveEffectiveSessionSendMode({ preference: "steer", active: true, hasPendingRequests: true, serviceSupported: true });
  assert.equal(reqRes.effective, "queue");
  assert.equal(reqRes.restricted, true);
  assert.match(reqRes.restrictedReason, /回答|审批/);

  const claudePrintRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "claude",
    claudeNativeQueue: false,
    serviceSupported: true,
  });
  assert.equal(claudePrintRes.effective, "queue");
  assert.equal(claudePrintRes.restricted, true);

  const agyOldRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "antigravity",
    thread: { capabilities: { supportsSteering: false } },
    serviceSupported: true,
  });
  assert.equal(agyOldRes.effective, "queue");
  assert.equal(agyOldRes.restricted, true);
  assert.match(agyOldRes.restrictedReason, /Antigravity/);

  const agyPassiveRes = resolveEffectiveSessionSendMode({
    preference: "steer",
    active: true,
    backend: "antigravity",
    thread: { passiveActiveTurnId: "passive-1", activeTurnId: null, capabilities: { supportsSteering: true } },
    serviceSupported: true,
  });
  assert.equal(agyPassiveRes.effective, "queue");
  assert.equal(agyPassiveRes.restricted, true);
  assert.match(agyPassiveRes.restrictedReason, /续跑/);

  // 架构收敛（R3-2）：shouldResetComposerModelChoice 单一权威判定矩阵
  const baseChoice = { version: 3, model: "claude-sonnet-4-6", effort: "high", applies: true };
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 3, backend: "claude" }), true);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 3, backend: "antigravity" }), true);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 3, backend: "codex" }), false);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { allowModelReset: false, currentVersion: 3, backend: "claude" }), false);
  assert.equal(shouldResetComposerModelChoice({ prompt: "普通" }, baseChoice, { currentVersion: 4, backend: "claude" }), false);
  assert.equal(
    shouldResetComposerModelChoice({ prompt: "引导", sendMode: "steer" }, { ...baseChoice, applies: false }, { currentVersion: 3, backend: "claude" }),
    false,
    "applies=false 的直发引导绝不清空预选模型与思考深度",
  );
  assert.equal(
    shouldResetComposerModelChoice(
      { prompt: "引导", sendMode: "steer" },
      { version: 3, model: "claude-sonnet-4-6", effort: "high" },
      { currentVersion: 3, backend: "antigravity" },
    ),
    false,
    "无 model/reasoningEffort 的 steer 载荷即使缺少 applies 标记也不得清空预选",
  );
  assert.equal(
    shouldResetComposerModelChoice({ prompt: "空闲发", sendMode: "steer", model: "claude-sonnet-4-6" }, baseChoice, {
      currentVersion: 3,
      backend: "claude",
    }),
    true,
    "空闲已应用新模型的发送送达后正常重置本地覆盖",
  );
});

test("OPT-010 + OPT-003 扩展快捷键条目与 action-guards 引导能力矩阵", () => {
  const winEnterEntries = buildEditorShortcutEntries("enter", { isMac: false });
  assert.equal(winEnterEntries.length, 8);
  assert.equal(winEnterEntries[0].keys, "Enter");
  assert.equal(winEnterEntries[1].keys, "Ctrl + Enter / Shift + Enter");
  assert.deepEqual(winEnterEntries[2], { id: "steer", label: "引导当前任务", keys: "Ctrl + Shift + Enter" });

  const macCtrlEntries = buildEditorShortcutEntries("ctrl_enter", { isMac: true });
  assert.equal(macCtrlEntries.length, 8);
  assert.equal(macCtrlEntries[0].keys, "⌘ + Enter");
  assert.equal(macCtrlEntries[1].keys, "Enter");
  assert.deepEqual(macCtrlEntries[2], { id: "steer", label: "引导当前任务", keys: "⌘ + Shift + Enter" });
  assert.deepEqual(buildSideSessionShortcutEntries({ isMac: false }), [{ id: "create-side-session", label: "新建侧边会话", keys: "Ctrl + Alt + S" }]);
  assert.deepEqual(buildSideSessionShortcutEntries({ isMac: true }), [{ id: "create-side-session", label: "新建侧边会话", keys: "⌘ + Option + S" }]);

  const baseRunning = {
    connected: true,
    readOnly: false,
    threadId: "thread-opt-1",
    hasThread: true,
    creating: false,
    backend: "codex",
    running: true,
    compacting: false,
    hasPendingRequests: false,
    supportsSendMode: true,
    supportsSteer: true,
    supportsQueue: true,
    hasDraft: true,
  };
  assert.equal(canSteerRunningTurn({ ...baseRunning, running: false }).allowed, false);
  assert.equal(canSteerRunningTurn({ ...baseRunning, hasDraft: false }).allowed, false);
  assert.equal(canSteerRunningTurn(baseRunning).allowed, true);
  assert.equal(canSteerRunningTurn({ ...baseRunning, supportsSendMode: false }).allowed, false);
  assert.equal(canSteerRunningTurn({ ...baseRunning, compacting: true }).allowed, false);
  assert.equal(canSteerRunningTurn({ ...baseRunning, hasPendingRequests: true }).allowed, false);
  assert.equal(canSteerRunningTurn({ ...baseRunning, backend: "claude", supportsQueue: true }).allowed, true);
  assert.equal(canSteerRunningTurn({ ...baseRunning, backend: "claude", supportsQueue: false }).allowed, false);
  assert.equal(canSteerRunningTurn({ ...baseRunning, backend: "antigravity", supportsSteer: false }).allowed, false);
  assert.equal(canSteerRunningTurn({ ...baseRunning, backend: "antigravity", passiveActiveTurn: true }).allowed, false);
});

test("真实无头 Chromium 端到端验收（OPT-003 + OPT-010）：设置页 36px 分段切换、失败回滚、快捷键页实时联动与跳转回常规页", async () => {
  const browser = await ensureSharedBrowser();
  await mountSettingsIslandInBrowser(browser, {
    initialPage: "general",
    desktop: true,
    capabilities: {
      sharedSettings: true,
      sendShortcut: true,
      sessionSendMode: true,
    },
    sharedSettings: {
      sendShortcut: "ctrl_enter",
      sessionSendMode: "queue",
    },
  });

  await sharedBrowser.waitFor(`document.getElementById("appearance-send-section") != null`);

  // 1) 校验「常规 → 会话发送」结构、36px 分段切换器高度与非交互行容器
  const settingsMetrics = await sharedBrowser.cdp.eval(`(() => {
    const section = document.getElementById("appearance-send-section");
    const title = section?.querySelector("h3")?.textContent?.trim();
    const card = section?.querySelector('[data-workspace-surface="card"]');
    const rows = card ? [...card.children] : [];
    const segs = [...section.querySelectorAll('[role="tablist"]')];
    const rowTexts = rows.map(r => r.textContent || "");
    return {
      title,
      fieldTags: rows.map(f => f.tagName),
      segHeights: segs.map(s => Math.round(s.getBoundingClientRect().height)),
      shortcutRowText: rowTexts[0] || "",
      modeRowText: rowTexts[1] || "",
      hasExtraSummaryAfterCard: /当前发送|修改即保存/.test(section.textContent || ""),
    };
  })()`);
  assert.equal(settingsMetrics.title, "会话发送");
  assert.deepEqual(settingsMetrics.fieldTags, ["DIV", "DIV"], "行容器必须是非交互 div");
  assert.ok(settingsMetrics.modeRowText.includes("发送当前"), "第二行标题应为「发送当前」");
  assert.match(settingsMetrics.modeRowText, /执行中默认排队，(?:Ctrl|⌘) \+ Shift \+ Enter 立即引导/, "排队方式下应显示默认排队与引导快捷键说明");
  assert.match(settingsMetrics.shortcutRowText, /发送，Enter 换行/);
  assert.equal(settingsMetrics.hasExtraSummaryAfterCard, false, "审定稿要求卡片下方不得放置冗余键位摘要条或保存说明");
  for (const h of settingsMetrics.segHeights) {
    assert.ok(h >= 34 && h <= 38, `分段切换器高度应严格对齐 36px 基线，实际 ${h}px`);
  }

  // 点击左侧标题区域不误触发右侧分段切换器
  await sharedBrowser.cdp.eval(`(() => {
    const card = document.querySelector('#appearance-send-section [data-workspace-surface="card"]');
    card?.children[0]?.querySelector("span")?.click();
  })()`);
  await new Promise(resolve => setTimeout(resolve, 60));
  const savesAfterLabelClick = await sharedBrowser.cdp.eval(`window.__SETTINGS_TEST__.hostCalls.filter(c => c.kind === "saveSharedSettings").length`);
  assert.equal(savesAfterLabelClick, 0, "点击行左侧文案不得触发保存");

  // 2) 保存失败时自动回滚选中态并弹出错误 Toast
  await sharedBrowser.cdp.eval(`(() => {
    window.__SETTINGS_TEST__.failNextSharedSave = true;
    const tab = [...document.querySelectorAll('#appearance-send-section [role="tablist"][aria-label="发送快捷键"] button[role="tab"]')].find(b => b.textContent.trim() === "Enter");
    tab?.click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-toast-id][data-variant="danger"]'))`);
  const rolledBack = await sharedBrowser.cdp.eval(`(() => {
    const tabs = [...document.querySelectorAll('#appearance-send-section [role="tablist"][aria-label="发送快捷键"] button[role="tab"]')];
    return tabs.find(b => b.textContent.includes("Enter") && b.textContent.trim() !== "Enter")?.getAttribute("aria-selected");
  })()`);
  assert.equal(rolledBack, "true", "保存失败必须回滚至已确认值");

  // 3) 切换为 Enter 发送与引导方式，验证即时保存与「快捷键」页实时联动 + 跳转回常规页
  await sharedBrowser.cdp.eval(`(() => {
    const tab = [...document.querySelectorAll('#appearance-send-section [role="tablist"][aria-label="发送快捷键"] button[role="tab"]')].find(b => b.textContent.trim() === "Enter");
    tab?.click();
  })()`);
  await sharedBrowser.waitFor(`(() => {
    const sectionText = document.getElementById("appearance-send-section")?.textContent || "";
    const steerTab = [...document.querySelectorAll('#appearance-send-section [role="tablist"][aria-label="发送当前"] button[role="tab"]')].find(b => b.textContent.includes("引导"));
    return sectionText.includes("Enter 发送") && Boolean(steerTab) && steerTab.disabled === false;
  })()`);
  await sharedBrowser.cdp.eval(`(() => {
    const steerTab = [...document.querySelectorAll('#appearance-send-section [role="tablist"][aria-label="发送当前"] button[role="tab"]')].find(b => b.textContent.includes("引导"));
    steerTab?.click();
  })()`);
  await sharedBrowser.waitFor(`(() => {
    const steerTab = [...document.querySelectorAll('#appearance-send-section [role="tablist"][aria-label="发送当前"] button[role="tab"]')].find(b => b.textContent.includes("引导"));
    const sectionText = document.getElementById("appearance-send-section")?.textContent || "";
    return steerTab?.getAttribute("aria-selected") === "true" && steerTab?.disabled === false && sectionText.includes("执行中默认引导，不可用时自动排队");
  })()`);

  // 切到快捷键页，校验编辑区 8 条（发送/换行已同步 + 引导当前任务）与侧边会话 1 条（新建侧边会话）
  await sharedBrowser.cdp.eval(`document.querySelector('[data-testid="settings-nav-shortcuts"]')?.click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-shortcuts"]'))`);
  const shortcutRows = await sharedBrowser.cdp.eval(`(() => {
    const editorRows = [...document.querySelectorAll('#appearance-shortcuts-editor-section [data-workspace-surface="card"] > div')];
    const sideRows = [...document.querySelectorAll('#appearance-shortcuts-side-section [data-workspace-surface="card"] > div')];
    const steerRow = editorRows.find(r => r.textContent?.includes("引导当前任务"));
    const sideRow = sideRows.find(r => r.textContent?.includes("新建侧边会话"));
    const noteText = document.querySelector('[data-testid="settings-section-shortcuts"] > p')?.textContent?.trim() || "";
    const editorSection = document.getElementById("appearance-shortcuts-editor-section");
    const sideSection = document.getElementById("appearance-shortcuts-side-section");
    const sectionGap =
      editorSection && sideSection
        ? Math.round(sideSection.getBoundingClientRect().top - editorSection.getBoundingClientRect().bottom)
        : -1;
    const sideOverflow = sideRow ? sideRow.scrollWidth > sideRow.clientWidth + 1 : true;
    return {
      editorCount: editorRows.length,
      sideCount: sideRows.length,
      send: document.querySelector('[data-shortcut-row="send"] kbd')?.textContent?.trim(),
      newline: document.querySelector('[data-shortcut-row="newline"] kbd')?.textContent?.trim(),
      steer: steerRow?.querySelector("kbd")?.textContent?.trim() || "",
      createSide: sideRow?.querySelector("kbd")?.textContent?.trim() || "",
      sideHeading: sideSection?.querySelector("h3")?.textContent?.trim() || "",
      noteText,
      sectionGap,
      sideOverflow,
    };
  })()`);
  assert.equal(shortcutRows.editorCount, 8);
  assert.equal(shortcutRows.sideCount, 1);
  assert.equal(shortcutRows.sideHeading, "侧边会话");
  assert.equal(shortcutRows.send, "Enter");
  assert.match(shortcutRows.newline, /Enter \/ Shift \+ Enter$/);
  assert.match(shortcutRows.steer, /^(?:Ctrl|⌘) \+ Shift \+ Enter$/);
  assert.match(shortcutRows.createSide, /^(?:Ctrl \+ Alt \+ S|⌘ \+ Option \+ S)$/);
  assert.match(shortcutRows.noteText, /新建侧边会话/);
  assert.equal(shortcutRows.sectionGap, 30, `两个快捷键分组在桌面端应保持 30px 间距，实际 ${shortcutRows.sectionGap}px`);
  assert.equal(shortcutRows.sideOverflow, false, "侧边会话快捷键行不应横向溢出");

  // 点击「修改发送快捷键」跳回常规页
  await sharedBrowser.cdp.eval(`document.getElementById("appearance-shortcuts-edit-send")?.click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-general"]'))`);

  const health = await sharedBrowser.cdp.eval(`({
    errors: window.__ISLAND__.runtimeErrors.slice(),
    csp: window.__ISLAND__.cspViolations.slice(),
    saves: window.__SETTINGS_TEST__.hostCalls.filter(c => c.kind === "saveSharedSettings").map(c => c.patch),
  })`);
  assert.deepEqual(health.errors, []);
  assert.deepEqual(health.csp, []);
  assert.deepEqual(health.saves, [{ sendShortcut: "enter" }, { sendShortcut: "enter" }, { sessionSendMode: "steer" }]);
});

/* ---------- LPK-composer-02：8 个行为单元红绿测试辅助与用例 ---------- */

function createRollingDomHarness({ reducedMotion = false } = {}) {
  const animations = [];
  class FakeClassList {
    constructor(owner) {
      this.owner = owner;
      this.set = new Set();
    }
    syncFrom(className) {
      this.set = new Set(
        String(className || "")
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this.owner._className = [...this.set].join(" ");
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this.owner._className = [...this.set].join(" ");
    }
    contains(name) {
      return this.set.has(name);
    }
  }
  class FakeNode {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this._className = "";
      this.classList = new FakeClassList(this);
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.parentNode = null;
      this._text = "";
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || "");
      this.classList.syncFrom(this._className);
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map(child => child.textContent).join("");
    }
    set textContent(val) {
      this.children = [];
      this._text = String(val ?? "");
    }
    setAttribute(name, val) {
      this.attributes[name] = String(val);
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.children.push(node);
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    animate(frames, options) {
      let resolveFinished;
      const finished = new Promise(resolve => {
        resolveFinished = resolve;
      });
      const rec = {
        target: this,
        frames,
        options,
        cancelled: false,
        finished,
        cancel() {
          rec.cancelled = true;
          resolveFinished();
        },
        finish() {
          resolveFinished();
        },
      };
      animations.push(rec);
      return rec;
    }
  }
  const fakeDoc = { createElement: tag => new FakeNode(tag) };
  const fakeMatchMedia = query => ({ matches: reducedMotion && query === "(prefers-reduced-motion: reduce)" });
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { animations, document: fakeDoc, matchMedia: fakeMatchMedia, flush };
}

function createQuotaClockHarness(initialNow = 1_770_000_000_000) {
  let now = initialNow;
  let nextTimerId = 1;
  const timers = new Map();
  const requests = [];
  const snapshots = [];
  let hidden = false;

  const usagePayload = (used5h = 24, used7d = 52, extra = {}) => ({
    source: "claude-native-usage",
    observedAtMs: now,
    accountEmail: "dev@example.com",
    subscriptionType: "pro",
    timeZone: "Asia/Shanghai",
    fiveHour: { usedPercentage: used5h, resetsAt: new Date(now + 3 * 3_600_000).toISOString() },
    sevenDay: { usedPercentage: used7d, resetsAt: new Date(now + 4 * 86_400_000).toISOString() },
    ...extra,
  });

  const withMetrics = (base = usagePayload(), tokens = 684_200, cost = 12.84) => {
    const out = { ...base };
    for (const key of ["fiveHour", "sevenDay"]) {
      const end = Date.parse(out[key].resetsAt);
      const duration = key === "fiveHour" ? 18_000_000 : 604_800_000;
      out[key] = {
        ...out[key],
        metrics: {
          source: "claude-wsl-local-journal",
          observedAtMs: now,
          windowStartMs: end - duration,
          windowEndMs: end,
          usedCostUsd: cost,
          usedTokens: tokens,
        },
      };
    }
    return out;
  };

  const requestRaw = params =>
    new Promise((resolve, reject) => {
      const entry = {
        params,
        aborted: false,
        resolve,
        reject,
      };
      params.signal?.addEventListener("abort", () => {
        entry.aborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
      requests.push(entry);
    });

  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
    setHidden(val) {
      hidden = val;
    },
    isHidden: () => hidden,
    timers,
    requests,
    snapshots,
    usagePayload,
    withMetrics,
    requestRaw,
    setTimer(cb, delayMs) {
      const id = nextTimerId++;
      timers.set(id, { cb, delayMs, dueAt: now + delayMs });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    runDueTimers() {
      const due = [...timers.entries()].filter(([, item]) => item.dueAt <= now);
      for (const [id, item] of due) {
        timers.delete(id);
        item.cb();
      }
    },
    flush: async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    },
  };
}

const DEFAULT_ADD_MENU_CAPABILITIES = {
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

// LP-0496：旧用例搬自 10-workspace-metrics-prosemirror.case.mjs:2774,2804,2829,2850 与 12-instances-ui-components.case.mjs:1803
test("[LP-0496] 底栏 Token 统计逐位数字滚动、大跳变限圈、跨单位整体过渡、新值取消旧动画与减少动效", async () => {
  const rollingMod = await loadWorkspaceSsrModule("/src/workspace/conversation/RollingMetricNumber.tsx");
  const footerMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
  assert.equal(typeof rollingMod.syncRollingMetricNumber, "function", "LP-0496：RollingMetricNumber 必须导出 syncRollingMetricNumber");
  assert.equal(typeof rollingMod.disposeRollingMetricNumbers, "function", "LP-0496：RollingMetricNumber 必须导出 disposeRollingMetricNumbers");

  // 1) 原样搬运 10-workspace-metrics-prosemirror.case.mjs:2774 — 首次不补零、0->11 向上逐位滚动、11->9 向下反向滚动
  const h = createRollingDomHarness();
  const state = {};
  const node = rollingMod.syncRollingMetricNumber(state, "tokens", 0, String, h);
  assert.equal(node.textContent, "0");
  assert.equal(h.animations.length, 0, "首次真实值不从虚构的零滚入");
  rollingMod.syncRollingMetricNumber(state, "tokens", 11, String, h);
  assert.equal(node.textContent, "11", "动画轨道不污染真实文本、复制或读屏内容");
  const tracks = h.animations.filter(a => a.target.className === "composer-metric-track");
  const ones = tracks.find(a => a.options.delay === 0);
  assert.equal(ones.target.dataset.digits, "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n0\n1");
  assert.equal(ones.frames[0].transform, "translateY(0em)");
  assert.equal(ones.frames[1].transform, "translateY(-11em)");
  assert.ok(
    tracks.some(a => a.options.delay > 0),
    "个位先动，高位随后启动",
  );
  for (const a of h.animations) a.finish();
  await h.flush();
  assert.equal(node.classList.contains("composer-metric-animating"), false);
  const beforeDown = h.animations.length;
  rollingMod.syncRollingMetricNumber(state, "tokens", 9, String, h);
  const down = h.animations.slice(beforeDown).find(a => a.target.className === "composer-metric-track");
  assert.equal(down.target.dataset.digits, "9\n0\n1");
  assert.equal(down.frames[0].transform, "translateY(-2em)");
  assert.equal(down.frames[1].transform, "translateY(0em)");
  assert.equal(node.textContent, "9");

  // 2) 原样搬运 10-workspace-metrics-prosemirror.case.mjs:2804 — 大跳变圈数与时长上限、跨单位整体过渡、格式化不变不重播
  const h2 = createRollingDomHarness();
  const s2 = {};
  rollingMod.syncRollingMetricNumber(s2, "tokens", 0, String, h2);
  rollingMod.syncRollingMetricNumber(s2, "tokens", Number.MAX_SAFE_INTEGER, String, h2);
  for (const a of h2.animations) {
    assert.ok(a.options.delay + a.options.duration <= 700);
    if (a.target.className === "composer-metric-track") {
      assert.ok(a.target.dataset.digits.split("\n").length <= 20);
    }
  }
  const compact = {};
  const startAnim = h2.animations.length;
  const compactNode = rollingMod.syncRollingMetricNumber(compact, "total", 999, metricsMod.composerMetricsCompact, h2);
  rollingMod.syncRollingMetricNumber(compact, "total", 1000, metricsMod.composerMetricsCompact, h2);
  assert.equal(compactNode.textContent, "1k");
  assert.equal(h2.animations.length, startAnim + 1);
  assert.equal(h2.animations.at(-1).target, compactNode, "跨单位时整体过渡，不显示混用单位的中间数");
  rollingMod.syncRollingMetricNumber(compact, "total", 1001, metricsMod.composerMetricsCompact, h2);
  assert.equal(h2.animations.length, startAnim + 1, "格式化结果未变化不重复启动动画");
  rollingMod.syncRollingMetricNumber(compact, "total", 980, metricsMod.composerMetricsCompact, h2);
  assert.equal(h2.animations.at(-1).frames[0].transform, "translateY(-.4em)");

  // 3) 原样搬运 12-instances-ui-components.case.mjs:1803 — M -> B 跨单位过渡与 B 同单位滚动
  const rollState = {};
  const bNode = rollingMod.syncRollingMetricNumber(rollState, "total", 999_900_000, metricsMod.composerMetricsCompact, h2);
  assert.equal(bNode.textContent, "999.9M");
  const beforeCross = h2.animations.length;
  rollingMod.syncRollingMetricNumber(rollState, "total", 1_000_000_000, metricsMod.composerMetricsCompact, h2);
  assert.equal(bNode.textContent, "1B");
  assert.equal(h2.animations.length, beforeCross + 1, "M -> B 跨单位应触发整体过渡");
  const beforeBRoll = h2.animations.length;
  rollingMod.syncRollingMetricNumber(rollState, "total", 1_200_000_000, metricsMod.composerMetricsCompact, h2);
  assert.equal(bNode.textContent, "1.2B");
  assert.ok(
    h2.animations.slice(beforeBRoll).some(a => a.target.className === "composer-metric-track"),
    "B 单位内变化应逐位滚动",
  );

  // 4) 原样搬运 10-workspace-metrics-prosemirror.case.mjs:2829 — 新值取消旧动画、旧 Promise 不清最新、释放清空轨道
  const h3 = createRollingDomHarness();
  const s3 = {};
  rollingMod.syncRollingMetricNumber(s3, "tokens", 0, String, h3);
  const n3 = rollingMod.syncRollingMetricNumber(s3, "tokens", 11, String, h3);
  const oldAnims = [...h3.animations];
  rollingMod.syncRollingMetricNumber(s3, "tokens", 12, String, h3);
  assert.ok(oldAnims.every(a => a.cancelled));
  await h3.flush();
  assert.equal(n3.textContent, "12");
  assert.equal(n3.classList.contains("composer-metric-animating"), true, "旧 Promise 不能清理最新动画");
  rollingMod.disposeRollingMetricNumbers(s3);
  await h3.flush();
  assert.ok(h3.animations.every(a => a.cancelled));
  assert.equal(n3.classList.contains("composer-metric-animating"), false);
  assert.equal(n3.children.length, 1, "释放动画层，只留下真实数值");

  // 5) 原样搬运 10-workspace-metrics-prosemirror.case.mjs:2850 — 减少动态效果直接更新不触发动画
  const reduced = createRollingDomHarness({ reducedMotion: true });
  const sReduced = {};
  rollingMod.syncRollingMetricNumber(sReduced, "tokens", 0, String, reduced);
  rollingMod.syncRollingMetricNumber(sReduced, "tokens", 11, String, reduced);
  assert.equal(reduced.animations.length, 0);
  assert.equal(sReduced.metricNumbers.get("tokens").node.textContent, "11");

  // 6) ComposerMetricsStrip 渲染底栏指标必须挂载 RollingMetricNumber (.composer-metric-number)
  const stripHtml = renderToStaticMarkup(
    React.createElement(footerMod.ComposerMetricsStrip, {
      metrics: { source: "codex-rollout", tokensPerSecond: 48, steps: 21, turnTokens: 1_100_000, totalTokens: 5_000_000 },
    }),
  );
  assert.match(stripHtml, /composer-metric-number/, "底栏 Token 统计必须使用 RollingMetricNumber 组件渲染");
  assert.match(stripHtml, /composer-metric-value[^>]*>48</);
  assert.match(stripHtml, /composer-metric-value[^>]*>21</);
  assert.match(stripHtml, /composer-metric-value[^>]*>1\.1M</);
  assert.match(stripHtml, /composer-metric-value[^>]*>5M</);
});

// LP-0462：旧用例搬自 02-attachments-fast-usage.case.mjs:5580,5665
test("[LP-0462] 编辑底部额度百分比与弹层额度预测复用逐位数字滚动，隔离实例/账号/模型分组且尊重减少动效", async () => {
  const rollingMod = await loadWorkspaceSsrModule("/src/workspace/conversation/RollingMetricNumber.tsx");
  const footerMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const auxMod = await loadWorkspaceSsrModule("/src/workspace/useWorkspaceRootAux.ts");
  const { formatTokenCount } = await import("../assets/harness/format.js");

  // 1) 弹层消耗/预测金额与 Token 支持 $ 前缀、k/M/B 单位的向上/向下逐位滚动，关闭弹层仅释放弹层动画不影响底栏
  const h = createRollingDomHarness();
  const barState = {};
  const tipState = {};
  const bar5h = rollingMod.syncRollingMetricNumber(barState, "fiveHour", 76, String, h);
  const bar7d = rollingMod.syncRollingMetricNumber(barState, "sevenDay", 48, String, h);
  const forecastCost = rollingMod.syncRollingMetricNumber(tipState, "fiveHour:forecast:cost", 53.5, auxMod.formatQuotaUsd, h);
  const forecastTok = rollingMod.syncRollingMetricNumber(tipState, "fiveHour:forecast:tokens", 2_900_000, formatTokenCount, h);
  assert.equal(bar5h.textContent, "76");
  assert.equal(bar7d.textContent, "48");
  assert.equal(forecastCost.textContent, "$53.50");
  assert.equal(forecastTok.textContent, "2.9M");
  assert.equal(h.animations.length, 0, "首次显示底栏额度与弹层预测不触发滚动动画");

  // 增长：预测升至 $58.00 / 3.1M，底栏 5h 降至 70%（7d 不变不动画）
  rollingMod.syncRollingMetricNumber(tipState, "fiveHour:forecast:cost", 58.0, auxMod.formatQuotaUsd, h);
  rollingMod.syncRollingMetricNumber(tipState, "fiveHour:forecast:tokens", 3_100_000, formatTokenCount, h);
  const tipUpAnims = h.animations.filter(a => a.target.className === "composer-metric-track");
  assert.ok(tipUpAnims.length > 0, "金额和 Token 同单位增长应触发逐位滚动轨道动画");
  assert.ok(
    tipUpAnims.every(a => a.frames[0].transform === "translateY(0em)"),
    "增大时向上滚动",
  );

  const beforeBarDown = h.animations.length;
  rollingMod.syncRollingMetricNumber(barState, "fiveHour", 70, String, h);
  rollingMod.syncRollingMetricNumber(barState, "sevenDay", 48, String, h);
  const barDownAnims = h.animations.slice(beforeBarDown).filter(a => a.target.className === "composer-metric-track");
  assert.ok(barDownAnims.length > 0, "底栏剩余比例下降应触发逐位滚动");
  assert.ok(
    barDownAnims.every(a => a.frames[1].transform === "translateY(0em)" && a.frames[0].transform !== "translateY(0em)"),
    "剩余比例下降时向下滚动",
  );

  // 2 位升 3 位（70 -> 100）
  const beforeBarUp = h.animations.length;
  rollingMod.syncRollingMetricNumber(barState, "fiveHour", 100, String, h);
  assert.equal(bar5h.textContent, "100");
  assert.ok(h.animations.slice(beforeBarUp).some(a => a.target.className === "composer-metric-track" && a.frames[0].transform === "translateY(0em)"));

  // 关闭弹层释放弹层动画，不取消底栏动画
  const barActiveAnims = h.animations.slice(beforeBarUp);
  rollingMod.disposeRollingMetricNumbers(tipState);
  assert.ok(
    tipUpAnims.every(a => a.cancelled),
    "关闭弹层应释放弹层内所有未完成的数字动画",
  );
  assert.ok(
    barActiveAnims.every(a => !a.cancelled),
    "关闭弹层不应取消仍在显示的底栏额度滚动动画",
  );

  // 2) ExternalQuotaBar 底部按钮百分比与弹层预测 Badge 必须接入 RollingMetricNumber，并保留紧凑格式与脱敏读屏文本
  const quotaHtml = renderToStaticMarkup(
    React.createElement(footerMod.ExternalQuotaBar, {
      quota: {
        backend: "claude",
        instanceId: "claude:wsl:dev",
        accountScope: "acc-1",
        accountEmail: "developer@example.com",
        subscriptionType: "pro",
        windows: [
          {
            key: "fiveHour",
            short: "5h",
            label: "5 小时",
            usedPercent: 24,
            remainingPercent: 76,
            resetAtMs: Date.now() + 3_600_000,
            usedCostUsd: 12.84,
            usedTokens: 684_200,
            estimatedTotalCostUsd: 53.5,
            estimatedTotalTokens: 2_850_833,
          },
          {
            key: "sevenDay",
            short: "7d",
            label: "7 天",
            usedPercent: 52,
            remainingPercent: 48,
            resetAtMs: Date.now() + 86_400_000,
          },
        ],
      },
    }),
  );
  assert.match(quotaHtml, /composer-metric-number/, "底部额度百分比必须使用 RollingMetricNumber 渲染");
  assert.match(quotaHtml, /composer-metric-value[^>]*>76</);
  assert.match(quotaHtml, /composer-metric-value[^>]*>48</);
  assert.doesNotMatch(quotaHtml, /developer@example\.com/, "默认脱敏必须覆盖底部按钮读屏文本");

  const badgeHtml = renderToStaticMarkup(
    React.createElement(footerMod.QuotaMetricBadge, {
      kind: "forecast",
      cost: 53.5,
      tokens: 2_900_000,
      title: "预估总额度",
      resetKey: "claude:wsl:dev:acc-1::fiveHour:forecast",
    }),
  );
  assert.match(badgeHtml, /composer-metric-number/, "弹层额度预测数字必须复用 RollingMetricNumber");
  assert.match(badgeHtml, /\$53\.50/);
  assert.match(badgeHtml, /2\.9M/);
});

// LP-0463：60s 常态轮询、visibilitychange、错误分支（响应无效/请求失败/401-403-424 清缓存/historical 降级）、pointerdown 焦点保护
test("[LP-0463] 额度 60 秒周期轮询、visibilitychange 暂停/续查、错误与 401/403/424/historical 分支及 pointerdown 焦点保护", async () => {
  const auxMod = await loadWorkspaceSsrModule("/src/workspace/useWorkspaceRootAux.ts");
  const catalogMod = await loadWorkspaceSsrModule("/src/workspace/runtime/composerCatalogController.ts");
  const footerMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  assert.equal(typeof auxMod.createInstanceQuotaController, "function", "LP-0463：useWorkspaceRootAux 必须导出 createInstanceQuotaController");
  assert.equal(typeof footerMod.shouldPreventQuotaTriggerPointerDown, "function", "LP-0463：ComposerFooterBar 必须导出 shouldPreventQuotaTriggerPointerDown");

  // 1) catalog controller 原始请求校验：响应无效抛「额度响应无效」，详情响应无效抛「额度详情响应无效」
  const badCatalog = catalogMod.createComposerCatalogController({
    transport: { requestJson: async () => ({ ok: false }) },
  });
  assert.equal(typeof badCatalog.fetchQuotaUsageRaw, "function", "LP-0463：composerCatalogController 必须导出 fetchQuotaUsageRaw");
  await assert.rejects(() => badCatalog.fetchQuotaUsageRaw({ backend: "claude", instanceId: "claude:wsl:1" }), /额度响应无效/);
  await assert.rejects(() => badCatalog.fetchQuotaUsageRaw({ backend: "claude", instanceId: "claude:wsl:1", includeLocal: true }), /额度详情响应无效/);

  // 2) 60s 周期轮询 + visibilitychange 暂停/切回续查 + 普通失败标 historical & 记录失败供 manualRefresh + 401 清缓存
  const clk = createQuotaClockHarness();
  const ctrl = auxMod.createInstanceQuotaController({
    now: clk.now,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    isDocumentHidden: clk.isHidden,
    requestQuota: clk.requestRaw,
    onChange: summary => clk.snapshots.push(summary),
  });
  const baseInput = {
    authScope: "local",
    authenticated: true,
    connected: true,
    activeBackend: "claude",
    activeInstanceId: "claude:wsl:1",
    creating: false,
    selectedThreadId: "thread-1",
    capabilities: { claudeSubscriptionUsage: true },
    threadMeta: { id: "thread-1", backend: "claude", instanceId: "claude:wsl:1" },
  };
  ctrl.sync(baseInput);
  assert.equal(clk.requests.length, 1);
  assert.equal(clk.requests[0].params.includeLocal, undefined, "Claude 常态轮询不得携带 includeLocal");
  clk.requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:1", accountScope: "acc-1", usage: clk.usagePayload(24, 52) });
  await clk.flush();
  assert.equal(clk.snapshots.at(-1)?.windows?.[0]?.remainingPercent, 76);
  assert.equal(clk.snapshots.at(-1)?.historical, false);
  // 必须已注册约 60 秒的常态轮询定时器，且到期执行后确实发起下一次轮询
  const scheduled = [...clk.timers.values()];
  assert.ok(
    scheduled.some(t => t.delayMs >= 59_000 && t.delayMs <= 61_000),
    "成功后必须调度 60 秒常态周期轮询",
  );
  clk.advance(60_005);
  clk.runDueTimers();
  assert.equal(clk.requests.length, 2, "60 秒常态轮询定时器到期后必须实际触发续查");
  clk.requests[1].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:1", accountScope: "acc-1", usage: clk.usagePayload(25, 53) });
  await clk.flush();
  assert.equal(clk.snapshots.at(-1)?.windows?.[0]?.remainingPercent, 75);

  // 页面切后台应暂停定时器
  clk.setHidden(true);
  ctrl.sync(baseInput);
  assert.equal(clk.timers.size, 0, "页面隐藏时必须暂停轮询定时器");

  // 推进 61s 后切回前台应立即续查
  clk.advance(61_000);
  clk.setHidden(false);
  ctrl.sync(baseInput);
  assert.equal(clk.requests.length, 3, "切回前台超过 60s 必须立即续查");

  // 本次普通网络失败：不得清空旧值，必须保留上次数值并标记 historical: true，记录失败状态「额度请求失败」
  clk.requests[2].reject(new Error(""));
  await clk.flush();
  assert.equal(clk.snapshots.at(-1)?.windows?.[0]?.remainingPercent, 75, "普通网络失败必须保留上次数值");
  assert.equal(clk.snapshots.at(-1)?.historical, true, "普通网络失败必须标记 historical: true");
  assert.equal(ctrl.getDebugState()?.failure?.message, "额度请求失败");

  // 上次失败后手动展开弹窗必须携带 manualRefresh: true 触发重试
  ctrl.refresh({ manual: true, verifyAccount: false, tipOpen: true });
  const manualReq = clk.requests.find((r, i) => i >= 3 && r.params.manualRefresh === true);
  assert.ok(manualReq, "上次失败后用户手动展开必须携带 manualRefresh: true");

  // 401/403/424 鉴权失效均必须立即清空状态与缓存
  manualReq.reject(Object.assign(new Error("未授权"), { code: 401 }));
  await clk.flush();
  assert.equal(clk.snapshots.at(-1), null, "401 认证失效必须清空额度状态与缓存");

  for (const authCode of [403, 424]) {
    const reqCountBeforeSeed = clk.requests.length;
    clk.advance(61_000);
    ctrl.sync(baseInput);
    if (clk.requests.length === reqCountBeforeSeed) {
      ctrl.refresh({ manual: true, verifyAccount: false, tipOpen: true });
    }
    assert.ok(clk.requests.length > reqCountBeforeSeed, `${authCode} 用例前必须能重新拉取额度`);
    clk.requests.at(-1).resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:1", accountScope: "acc-1", usage: clk.usagePayload(20, 40) });
    await clk.flush();
    assert.equal(clk.snapshots.at(-1)?.windows?.[0]?.remainingPercent, 80, `${authCode} 用例前须先建立有效缓存值`);

    const reqCountBeforeReject = clk.requests.length;
    clk.advance(60_005);
    clk.runDueTimers();
    if (clk.requests.length === reqCountBeforeReject) {
      ctrl.refresh({ manual: true, verifyAccount: false, tipOpen: true });
    }
    assert.ok(clk.requests.length > reqCountBeforeReject, `${authCode} 用例必须实际发出待拒绝请求`);
    clk.requests.at(-1).reject(Object.assign(new Error(`auth ${authCode}`), { code: authCode }));
    await clk.flush();
    assert.equal(clk.snapshots.at(-1), null, `${authCode} 鉴权失效必须清空额度状态与缓存`);
  }

  // 3) 响应无效同样进入失败记录
  clk.advance(61_000);
  ctrl.sync(baseInput);
  clk.requests.at(-1).resolve({ ok: false });
  await clk.flush();
  assert.equal(ctrl.getDebugState()?.failure?.message, "额度响应无效");

  // 4) pointerdown 焦点保护：主按键且当前焦点在编辑器时阻止抢焦，非主按键或非编辑框不阻止
  const promptEl = { id: "prompt", closest: sel => (sel.includes("#prompt") ? promptEl : null) };
  const otherEl = { id: "other", closest: () => null };
  assert.equal(footerMod.shouldPreventQuotaTriggerPointerDown({ isPrimary: true, button: 0 }, promptEl), true);
  assert.equal(footerMod.shouldPreventQuotaTriggerPointerDown({ isPrimary: false, button: 0 }, promptEl), false);
  assert.equal(footerMod.shouldPreventQuotaTriggerPointerDown({ isPrimary: true, button: 2 }, promptEl), false);
  assert.equal(footerMod.shouldPreventQuotaTriggerPointerDown({ isPrimary: true, button: 0 }, otherEl), false);
  ctrl.dispose();
});

// 长期回归：防止 Base UI Popover 默认初焦再次把额度弹窗焦点落到邮箱显隐小眼睛并抢走输入框焦点。
test("[LP-0463] 真实无头 Chromium 验收：点击额度弹窗不落焦到邮箱显隐小眼睛且保留 Tab 进入与 Esc 关闭", async () => {
  const exePath = await findHeadlessBrowserExecutable();
  assert.ok(exePath, "需要本机可用 Chromium / Edge 运行额度弹窗焦点回归测试");
  const workspaceRoot = path.join(REPO_ROOT, "apps/elves-workspace");
  const uiPackageSrc = path.join(REPO_ROOT, "packages/elves-ui/src");
  const tempRoot = path.join(REPO_ROOT, "temp");
  mkdirSync(tempRoot, { recursive: true });
  const tmpDir = mkdtempSync(path.join(tempRoot, "quota-focus-test-"));
  const entryPath = path.join(tmpDir, "entry.tsx");
  const outDir = path.join(tmpDir, "dist");
  const quotaBarImport = path.join(workspaceRoot, "src/workspace/conversation/ComposerFooterBar.tsx").replaceAll("\\", "/");
  writeFileSync(
    entryPath,
    `import React from "react";
import { createRoot } from "react-dom/client";
import { ExternalQuotaBar } from "${quotaBarImport}";

document.addEventListener("pointerdown", () => {
  document.documentElement.dataset.inputModality = "pointer";
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab" || e.key === "Enter" || e.key === " " || (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey)) {
    document.documentElement.dataset.inputModality = "keyboard";
  }
}, true);

const now = Date.now();
const quota = {
  backend: "antigravity",
  instanceId: "agy:local:1",
  accountScope: "acc-1",
  accountEmail: "junxin@gmail.com",
  subscriptionType: "ultra",
  groups: [
    {
      id: "gemini",
      label: "Gemini",
      windows: [
        { key: "fiveHour", short: "5h", label: "5 小时", usedPercent: 2, remainingPercent: 98, resetAtMs: now + 7_800_000 },
        { key: "sevenDay", short: "7d", label: "7 天", usedPercent: 0, remainingPercent: 100, resetAtMs: now + 601_200_000 },
      ],
    },
    {
      id: "thirdParty",
      label: "Claude · GPT",
      windows: [{ key: "fiveHour", short: "5h", label: "5 小时", usedPercent: 10, remainingPercent: 90, resetAtMs: now + 7_800_000 }],
    },
  ],
};

createRoot(document.getElementById("mount")!).render(React.createElement(ExternalQuotaBar, { quota }));
`,
    "utf8",
  );

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <title>Quota Focus Test</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="stylesheet" href="/app/workspace-islands.css">
  <style>
    body { margin: 0; }
    #prompt { position: fixed; left: 40px; top: 40px; width: 240px; height: 60px; }
    #mount { position: fixed; right: 40px; bottom: 40px; }
  </style>
</head>
<body>
  <textarea id="prompt" placeholder="输入消息"></textarea>
  <div id="mount"></div>
  <script type="module" src="/bundle.js"></script>
</body>
</html>`;

  let browser = null;
  let server = null;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    // 前序 Vite SSR 用例会将 process.env.NODE_ENV 置为 development，这里隔离构建避免 jsxDEV 与 production runtime 错配。
    process.env.NODE_ENV = "production";
    await viteBuild({
      mode: "production",
      configFile: false,
      root: workspaceRoot,
      logLevel: "error",
      plugins: [reactPlugin()],
      resolve: {
        alias: [
          { find: "@", replacement: path.resolve(workspaceRoot, "./src") },
          { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.resolve(uiPackageSrc, "styles")}/$1` },
          { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.resolve(uiPackageSrc, "lib")}/$1` },
          { find: "@elves/ui", replacement: path.resolve(uiPackageSrc, "index.ts") },
        ],
      },
      define: { "process.env.NODE_ENV": '"production"' },
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: { entry: entryPath, formats: ["es"], fileName: () => "bundle.js" },
      },
    });
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;

    server = http.createServer(async (req, res) => {
      const reqUrl = (req.url || "/").split("?")[0];
      if (reqUrl === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (/^\/[A-Za-z0-9._-]+\.js$/.test(reqUrl)) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(readFileSync(path.join(outDir, reqUrl.slice(1))));
        return;
      }
      await serveHarnessStaticAsset(res, reqUrl);
    });

    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    browser = await launchHeadlessBrowser(exePath, { prefix: "elves-quota-focus-" });
    const { cdp } = browser;
    await cdp.navigateAndWaitLoad(`http://127.0.0.1:${addr.port}/`);

    const evalJson = async expression => {
      const res = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
      return res.result.value;
    };
    const waitSelector = async (sel, present = true) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const matched = await evalJson(`Boolean(document.querySelector(${JSON.stringify(sel)}))`);
        if (matched === present) return;
        await new Promise(r => setTimeout(r, 40));
      }
      const body = await evalJson("document.body.innerHTML");
      throw new Error(`等待选择器 ${sel}（期望存在=${present}）超时; exceptions=${JSON.stringify(cdp.exceptions)}; body=${body}`);
    };
    const mouseClickPoint = async (x, y) => {
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    const mouseClick = async sel => {
      const pt = await evalJson(
        `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
      await mouseClickPoint(pt.x, pt.y);
    };
    const pressKey = async (key, code, vk, text) => {
      await cdp.send("Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        ...(text ? { text, unmodifiedText: text } : {}),
      });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    };
    const readFocus = async () => {
      await new Promise(r => setTimeout(r, 120));
      return evalJson(`(() => {
        const active = document.activeElement;
        const eye = document.querySelector('[data-role="quota-email-toggle"]');
        const trigger = document.querySelector('[data-role="claude-usage-trigger"]');
        return {
          open: Boolean(document.querySelector('[data-role="instance-quota-popover"]')),
          activeId: active?.id || "",
          activeRole: active?.getAttribute?.("data-role") || "",
          eyeFocusVisible: eye ? eye.matches(":focus-visible") : false,
          triggerFocusVisible: trigger ? trigger.matches(":focus-visible") : false,
          emailText: document.querySelector('[data-role="quota-account-email"]')?.textContent || "",
        };
      })()`);
    };

    await waitSelector('[data-role="claude-usage-trigger"]');

    // 1) 从输入框点击额度触发器：焦点保持在 #prompt，不落到小眼睛且不触发焦点框
    await mouseClick("#prompt");
    await pressKey("a", "KeyA", 65, "a");
    await mouseClick('[data-role="claude-usage-trigger"]');
    await waitSelector('[data-role="instance-quota-popover"]');
    let state = await readFocus();
    assert.equal(state.activeId, "prompt", "从输入框点击额度触发器后焦点必须留在 #prompt");
    assert.notEqual(state.activeRole, "quota-email-toggle");
    assert.equal(state.eyeFocusVisible, false);

    // 单次 Esc 关闭弹层并保留 #prompt 焦点
    await pressKey("Escape", "Escape", 27);
    await waitSelector('[data-role="instance-quota-popover"]', false);
    state = await readFocus();
    assert.equal(state.activeId, "prompt");

    // 2) 焦点不在输入框时点击额度触发器：焦点停留在触发器且不落到小眼睛
    await evalJson("document.activeElement?.blur()");
    await mouseClick('[data-role="claude-usage-trigger"]');
    await waitSelector('[data-role="instance-quota-popover"]');
    state = await readFocus();
    assert.equal(state.activeRole, "claude-usage-trigger");
    assert.equal(state.eyeFocusVisible, false);
    assert.equal(state.triggerFocusVisible, false);

    // 直接点击小眼睛仍可切换明文邮箱且弹层保持打开
    await mouseClick('[data-role="quota-email-toggle"]');
    state = await readFocus();
    assert.equal(state.open, true);
    assert.equal(state.emailText, "junxin@gmail.com");
    assert.equal(state.eyeFocusVisible, false);

    // 点击弹层外部（#prompt）关闭弹层
    await mouseClick("#prompt");
    await waitSelector('[data-role="instance-quota-popover"]', false);

    // 3) 键盘 Enter 打开时焦点停留在触发器，按 Tab 可正常进入小眼睛，两次 Esc 先关提示再关弹层
    await evalJson('document.documentElement.dataset.inputModality = "keyboard"; document.querySelector(\'[data-role="claude-usage-trigger"]\').focus();');
    await pressKey("Enter", "Enter", 13, "\r");
    await waitSelector('[data-role="instance-quota-popover"]');
    state = await readFocus();
    assert.equal(state.activeRole, "claude-usage-trigger");
    assert.equal(state.eyeFocusVisible, false);
    await pressKey("Tab", "Tab", 9);
    state = await readFocus();
    assert.equal(state.activeRole, "quota-email-toggle");
    assert.equal(state.eyeFocusVisible, true);
    await pressKey("Escape", "Escape", 27);
    await pressKey("Escape", "Escape", 27);
    await waitSelector('[data-role="instance-quota-popover"]', false);
    state = await readFocus();
    assert.equal(state.activeRole, "claude-usage-trigger");
    assert.deepEqual(cdp.exceptions, []);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await browser?.close();
    server?.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// LP-0464：旧用例搬自 02-attachments-fast-usage.case.mjs:4791,4932,4985
test("[LP-0464] Claude 本地详情仅展开时独立扫描、60s 冷却与失败退避、关闭/切实例丢弃迟到结果且详情失败不影响原生百分比", async () => {
  const auxMod = await loadWorkspaceSsrModule("/src/workspace/useWorkspaceRootAux.ts");

  // 1) 搬自 02-attachments-fast-usage.case.mjs:4791 — 默认不扫描日志；展开时独立 includeLocal: true，不替换原生百分比
  const clk1 = createQuotaClockHarness();
  const ctrl1 = auxMod.createInstanceQuotaController({
    now: clk1.now,
    setTimer: clk1.setTimer,
    clearTimer: clk1.clearTimer,
    isDocumentHidden: clk1.isHidden,
    requestQuota: clk1.requestRaw,
    onChange: summary => clk1.snapshots.push(summary),
  });
  const base = {
    authScope: "local",
    authenticated: true,
    connected: true,
    activeBackend: "claude",
    activeInstanceId: "claude:wsl:a",
    creating: false,
    selectedThreadId: "thread-a",
    capabilities: { claudeSubscriptionUsage: true },
    threadMeta: { id: "thread-a", backend: "claude", instanceId: "claude:wsl:a" },
  };
  ctrl1.sync(base);
  clk1.requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "acc-1", usage: clk1.usagePayload(24, 52) });
  await clk1.flush();
  assert.equal(clk1.requests.length, 1, "默认入口不扫描日志");

  ctrl1.refresh({ manual: true, verifyAccount: false, tipOpen: true });
  assert.equal(clk1.requests.length, 2, "展开弹窗时独立发起本地详情扫描");
  assert.equal(clk1.requests[1].params.includeLocal, true);
  // 详情响应故意返回不同的 usedPercentage=99，验证绝不替换原生百分比（仍为 24% -> 剩余 76%）
  clk1.requests[1].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    usage: clk1.withMetrics(clk1.usagePayload(99, 52), 684_200, 12.84),
  });
  await clk1.flush();
  const afterDetail = clk1.snapshots.at(-1);
  assert.equal(afterDetail?.windows?.[0]?.usedPercent, 24, "本地详情不得替换原生百分比");
  assert.equal(afterDetail?.windows?.[0]?.usedCostUsd, 12.84);
  assert.equal(afterDetail?.windows?.[0]?.usedTokens, 684_200);
  assert.ok(Math.abs((afterDetail?.windows?.[0]?.estimatedTotalCostUsd ?? 0) - 53.5) < 0.01);
  ctrl1.dispose();

  // 2) 搬自 02-attachments-fast-usage.case.mjs:4932 — 关闭弹窗中止并忽略迟到详情；详情失败 1 分钟退避且绝不影响百分比；切换实例清空并隔离
  const clk2 = createQuotaClockHarness();
  const ctrl2 = auxMod.createInstanceQuotaController({
    now: clk2.now,
    setTimer: clk2.setTimer,
    clearTimer: clk2.clearTimer,
    isDocumentHidden: clk2.isHidden,
    requestQuota: clk2.requestRaw,
    onChange: summary => clk2.snapshots.push(summary),
  });
  ctrl2.sync(base);
  clk2.requests[0].resolve({ ok: true, backend: "claude", instanceId: "claude:wsl:a", accountScope: "acc-1", usage: clk2.usagePayload(24, 52) });
  await clk2.flush();
  ctrl2.refresh({ manual: true, verifyAccount: false, tipOpen: true });
  ctrl2.refresh({ manual: false, verifyAccount: false, tipOpen: false });
  assert.equal(clk2.requests[1].aborted, true, "关闭弹窗必须立即中止在途详情请求");
  clk2.requests[1].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    usage: clk2.withMetrics(clk2.usagePayload(24, 52), 684_200, 12.84),
  });
  await clk2.flush();
  assert.equal(clk2.snapshots.at(-1)?.windows?.[0]?.usedTokens, null, "已关闭弹窗不得接受迟到详情数字");
  assert.equal(clk2.snapshots.at(-1)?.windows?.[0]?.remainingPercent, 76);

  // 再次打开，详情返回 ok: false -> 抛「额度详情响应无效」，不影响原生百分比且 1 分钟冷却内不再重扫
  ctrl2.refresh({ manual: true, verifyAccount: false, tipOpen: true });
  clk2.requests[2].resolve({ ok: false });
  await clk2.flush();
  assert.equal(clk2.snapshots.at(-1)?.windows?.[0]?.usedPercent, 24, "详情失败绝不影响原生百分比");
  assert.equal(clk2.snapshots.at(-1)?.windows?.[0]?.usedTokens, null);
  ctrl2.refresh({ manual: false, verifyAccount: false, tipOpen: false });
  ctrl2.refresh({ manual: true, verifyAccount: false, tipOpen: true });
  assert.equal(clk2.requests.length, 3, "详情失败同样缓存一分钟，反复点击不重复扫描");

  // 切换实例时隐藏无缓存新实例并清空旧详情
  ctrl2.sync({
    ...base,
    activeInstanceId: "claude:wsl:other",
    threadMeta: { id: "thread-b", backend: "claude", instanceId: "claude:wsl:other" },
    selectedThreadId: "thread-b",
  });
  assert.equal(clk2.snapshots.at(-1), null, "新实例没有完整记录时先隐藏");
  ctrl2.dispose();

  // 3) 搬自 02-attachments-fast-usage.case.mjs:4985 — 普通读取已携带新鲜匹配详情时展开不额外扫描
  const clk3 = createQuotaClockHarness();
  const ctrl3 = auxMod.createInstanceQuotaController({
    now: clk3.now,
    setTimer: clk3.setTimer,
    clearTimer: clk3.clearTimer,
    isDocumentHidden: clk3.isHidden,
    requestQuota: clk3.requestRaw,
    onChange: summary => clk3.snapshots.push(summary),
  });
  ctrl3.sync(base);
  clk3.requests[0].resolve({
    ok: true,
    backend: "claude",
    instanceId: "claude:wsl:a",
    accountScope: "acc-1",
    usage: clk3.withMetrics(clk3.usagePayload(24, 52), 684_200, 12.84),
  });
  await clk3.flush();
  ctrl3.refresh({ manual: true, verifyAccount: false, tipOpen: true });
  assert.equal(clk3.requests.length, 1, "普通读取已携带新鲜详情时不再发起本地扫描");
  assert.equal(clk3.snapshots.at(-1)?.windows?.[0]?.usedCostUsd, 12.84);
  ctrl3.dispose();
});

// LP-0478：+ 菜单独立能力门控（goalSupported / localFileInput / imagesDisabled / inlineDescriptions 双模式）
test("[LP-0478] + 菜单独立能力门控：目标独立于定时发送、文件和文件夹受 localFileInput 门控、支持 inlineDescriptions 双模式", async () => {
  const menusMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  assert.equal(typeof menusMod.buildComposerAddMenuItems, "function", "LP-0478：ComposerToolbarMenus 必须导出 buildComposerAddMenuItems");

  // 1) localFilesSupported=false（服务端未声明 localFileInput）隐藏「文件和文件夹」，仅保留图片
  const noLocalFiles = menusMod.buildComposerAddMenuItems({
    capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
    canCompact: true,
    goalSupported: true,
    localFilesSupported: false,
    imagesDisabled: false,
    onTriggerCompaction() {},
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    noLocalFiles.some(item => item.id === "files"),
    false,
    "不支持 localFileInput 时必须隐藏「文件和文件夹」",
  );
  assert.equal(
    noLocalFiles.some(item => item.id === "images"),
    true,
  );

  // 2) goalSupported 独立控制目标项，不受 canUseGoalAndSchedule 捆绑；持久侧边按能力开放、临时侧边始终隐藏目标（LP-0085 C2-0035）
  const goalOnly = menusMod.buildComposerAddMenuItems({
    capabilities: { ...DEFAULT_ADD_MENU_CAPABILITIES, canUseGoalAndSchedule: false },
    canCompact: false,
    goalSupported: true,
    localFilesSupported: true,
    localFilesDisabled: true,
    imagesDisabled: true,
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    goalOnly.some(item => item.id === "goal"),
    true,
    "goalSupported=true 时即使 canUseGoalAndSchedule=false 也应独立展示目标项",
  );
  assert.equal(goalOnly.find(item => item.id === "files")?.disabled, true, "localFilesDisabled=true 必须禁用文件和文件夹");
  assert.equal(goalOnly.find(item => item.id === "images")?.disabled, true, "imagesDisabled=true 必须禁用图片");

  const persistentSideItems = menusMod.buildComposerAddMenuItems({
    capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
    isSidePane: true,
    goalSupported: true,
    localFilesSupported: true,
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    persistentSideItems.some(item => item.id === "goal"),
    true,
    "持久侧边（canUseGoalAndSchedule=true）必须展示目标项",
  );

  const ephemeralSideItems = menusMod.buildComposerAddMenuItems({
    capabilities: { ...DEFAULT_ADD_MENU_CAPABILITIES, canUseGoalAndSchedule: false },
    isSidePane: true,
    goalSupported: true,
    localFilesSupported: true,
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    ephemeralSideItems.some(item => item.id === "goal"),
    false,
    "临时侧边（canUseGoalAndSchedule=false）必须隐藏目标项",
  );

  // 3) inlineDescriptions=false 完整标题模式对齐旧 buildComposerAddMenuOptions
  const fullLabels = menusMod.buildComposerAddMenuItems({
    capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
    inlineDescriptions: false,
    canCompact: true,
    compactUsageText: "（已用 40%）",
    goalSupported: true,
    goalMode: true,
    localFilesSupported: true,
    onTriggerCompaction() {},
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(fullLabels.find(item => item.id === "compact")?.label, "压缩上下文（已用 40%）");
  assert.equal(fullLabels.find(item => item.id === "goal")?.label, "取消目标模式");
  assert.equal(fullLabels.find(item => item.id === "files")?.label, "添加文件或文件夹");
  assert.equal(fullLabels.find(item => item.id === "images")?.label, "添加图片");

  // 4) LP-0478 Wave 2 恢复：生产路径 buildComposerAddMenuBaseProps 按 supportsScheduled 显隐并排序「定时发送、压缩、目标、文件和文件夹、图片」
  const controlsMod = await loadWorkspaceSsrModule("/src/workspace/conversation/PromptComposerControls.tsx");
  const makeProdToolbar = supportsScheduled => ({
    props: {
      backend: "codex",
      capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
      supportsScheduled,
      onSetScheduledAt() {},
      onTriggerCompaction() {},
      onToggleGoalMode() {},
      onAddAttachments() {},
    },
    isDisabled: false,
    selectedThreadId: "lpv-t478-full",
    threadMeta: null,
    goalSupported: true,
    localFilesSupported: true,
    imagesDisabled: false,
    onOpenScheduleDialog() {},
    onTriggerAttach() {},
  });
  const prodItemsOn = menusMod.buildComposerAddMenuItems(controlsMod.buildComposerAddMenuBaseProps(makeProdToolbar(true), null));
  assert.deepEqual(
    prodItemsOn.map(item => item.id),
    ["schedule", "compact", "goal", "files", "images"],
    "支持定时发送时生产「+」菜单必须按定时发送、压缩、目标、文件和文件夹、图片排序",
  );
  const prodItemsOff = menusMod.buildComposerAddMenuItems(controlsMod.buildComposerAddMenuBaseProps(makeProdToolbar(false), null));
  assert.deepEqual(
    prodItemsOff.map(item => item.id),
    ["compact", "goal", "files", "images"],
    "不支持定时发送时生产「+」菜单必须隐藏定时发送项",
  );
});

// LP-0481：主操作按钮 aria-label、受限降级与 5 种能力阻塞 title（桌面/触屏/Android）
test("[LP-0481] 主操作按钮 aria-label、受限降级原因、全部 5 种能力阻塞 title 与桌面/触屏/Android 快捷键差异", async () => {
  const vmMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerViewModel.ts");
  const composerMod = await loadWorkspaceSsrModule("/src/workspace/conversation/PromptComposer.tsx");
  assert.equal(typeof vmMod.deriveComposerSnapshot, "function", "LP-0481：composerViewModel 必须导出 deriveComposerSnapshot");

  // 1) 停止态区分「停止压缩」与「停止生成」，不拼快捷键
  const stopCompacting = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "stop",
    compacting: true,
    sendShortcut: "enter",
    touchOnly: false,
  });
  assert.equal(stopCompacting.sendAriaLabel, "停止压缩");
  assert.equal(stopCompacting.sendTitle, "停止压缩");
  const stopRunning = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "stop",
    compacting: false,
    sendShortcut: "enter",
    touchOnly: false,
  });
  assert.equal(stopRunning.sendAriaLabel, "停止生成");
  assert.equal(stopRunning.sendTitle, "停止生成");

  // 2) 执行中引导 / 受限降级 / 排队，桌面拼快捷键、触屏/Android 不拼快捷键
  const steerDesktop = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "send",
    active: true,
    sendMode: "steer",
    sessionSendModeSupported: true,
    sendShortcut: "ctrl_enter",
    touchOnly: false,
    isMac: false,
  });
  assert.equal(steerDesktop.sendAriaLabel, "引导当前任务");
  assert.equal(steerDesktop.sendTitle, "直接引导当前任务（Ctrl + Enter）");
  assert.equal(steerDesktop.sendIconKind, "steer");

  const steerTouch = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "send",
    active: true,
    sendMode: "steer",
    sessionSendModeSupported: true,
    sendShortcut: "ctrl_enter",
    touchOnly: true,
  });
  assert.equal(steerTouch.sendTitle, "直接引导当前任务", "手机/Android 触屏不得拼接桌面快捷键");

  const restricted = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "send",
    active: true,
    sendMode: "steer",
    hasPendingRequests: true,
    sessionSendModeSupported: true,
    sendShortcut: "enter",
    touchOnly: false,
  });
  assert.equal(restricted.sendAriaLabel, "加入待发送队列");
  assert.match(restricted.sendTitle, /审批|回答/);
  assert.match(restricted.sendTitle, /（Enter）$/);

  const queueDesktop = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "send",
    active: true,
    sendMode: "queue",
    sessionSendModeSupported: true,
    sendShortcut: "enter",
    touchOnly: false,
  });
  assert.equal(queueDesktop.sendAriaLabel, "加入待发送队列");
  assert.equal(queueDesktop.sendTitle, "加入待发送队列，当前任务结束后自动发送（Enter）");

  // 3) 目标态与压缩排队态
  const goalSnap = vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", goalMode: true, sendShortcut: "enter", touchOnly: false });
  assert.equal(goalSnap.sendAriaLabel, "创建目标");
  assert.equal(goalSnap.sendTitle, "创建目标（Enter）");

  const queueOnlySnap = vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", compacting: true, queueOnly: true, touchOnly: false });
  assert.equal(queueOnlySnap.sendAriaLabel, "发送到原生消息队列");
  assert.equal(queueOnlySnap.sendTitle, "加入原生消息队列，压缩完成后执行");

  // 4) 5 种能力阻塞覆写
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", convertingStagedImages: true }).sendTitle, "正在适配图片，请稍候");
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", unsupportedStagedImages: true }).sendTitle,
    "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送",
  );
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", unsupportedImages: true }).sendTitle,
    "当前服务版本尚不支持图片发送，请先更新程序",
  );
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", unsupportedFiles: true }).sendTitle, "请更新远程服务后发送文件和文件夹");
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "codex", action: "send", unsupportedProjectless: true }).sendTitle,
    "当前服务版本尚不支持无项目会话，请先更新程序或选择已有项目",
  );

  // 5) PromptComposer 渲染主按钮接入 deriveComposerSnapshot（停止压缩 / 受限引导降级排队 / 定时发送 C4-0230/0232 / 空定时仍可停止 LP-0205）
  const stopHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
      text: "",
      onTextChange() {},
      confirmedRunning: true,
      compacting: true,
    }),
  );
  assert.match(stopHtml, /data-role="composer-send-button"[^>]*aria-label="停止压缩"/, "PromptComposer 停止压缩态必须输出「停止压缩」");

  const restrictedHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
      text: "等待审批降级",
      onTextChange() {},
      confirmedRunning: true,
      sendMode: "steer",
      canSteerOnSend: false,
      hasPendingRequests: true,
      sendShortcut: "enter",
    }),
  );
  assert.match(restrictedHtml, /aria-label="加入待发送队列"/, "LP-0481：存在待审批/回答请求时 PromptComposer 必须静默降级为「加入待发送队列」");
  assert.match(restrictedHtml, /title="[^"]*(?:审批|回答)[^"]*"/, "LP-0481：受限降级 title 必须包含审批/回答原因");

  const schedAt = Date.now() + 30 * 60_000;
  const schedSnap = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "send",
    active: true,
    scheduledAtMs: schedAt,
    supportsScheduled: true,
    text: "定时内容",
    sendShortcut: "enter",
    touchOnly: false,
  });
  assert.equal(schedSnap.sendAriaLabel, "定时发送", "LP-0481 C4-0230：定时发送态主按钮 aria-label 必须为「定时发送」");
  assert.match(schedSnap.sendTitle, /^定时发送（Enter）$/, "LP-0481 C4-0232：桌面定时发送态主按钮 title 必须拼接快捷键");

  // LP-0205：仅设置定时标记无正文时运行中仍显示停止生成；有正文可在旧 Claude 执行中保存定时消息
  const schedOnlyRunningHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "claude",
      capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
      text: "",
      onTextChange() {},
      confirmedRunning: true,
      scheduledAtMs: schedAt,
      supportsScheduled: true,
    }),
  );
  assert.match(schedOnlyRunningHtml, /aria-label="停止生成"/, "LP-0205：仅有定时标记空正文时运行中仍须显示「停止生成」");
  const schedWithTextRunningHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "claude",
      capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
      text: "定时发给旧 Claude",
      onTextChange() {},
      confirmedRunning: true,
      scheduledAtMs: schedAt,
      supportsScheduled: true,
    }),
  );
  assert.match(schedWithTextRunningHtml, /aria-label="定时发送"/, "LP-0205：定时发送有正文时须切换为定时发送主按钮且不受旧 Claude 执行限制");
});

// LP-0483：编辑框 10+ 状态动态 placeholder（含 dynamicSidePlaceholder）与模型按钮不可用/确认中/待生效/思考深度
test("[LP-0483] 编辑框动态 placeholder 全状态矩阵（含 dynamicSidePlaceholder 与后台任务前缀）与模型按钮不可用/确认中状态", async () => {
  const vmMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerViewModel.ts");
  const menusMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  const composerMod = await loadWorkspaceSsrModule("/src/workspace/conversation/PromptComposer.tsx");

  // 1) 动态 placeholder 严格优先级矩阵
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", deleting: true }).promptPlaceholder, "此会话正在删除或待核对删除结果，可在侧栏菜单核对…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", connected: false }).promptPlaceholder, "连接已中断，可继续编辑草稿，恢复连接后发送…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", compacting: true, queueOnly: true }).promptPlaceholder, "继续输入，发送后会排队等待压缩完成…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", compacting: true, queueOnly: false }).promptPlaceholder, "可继续编辑草稿，压缩期间暂不能发送…");
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "codex", active: true, sendMode: "steer", sessionSendModeSupported: true }).promptPlaceholder,
    "继续输入，发送后将直接引导当前任务…",
  );
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "claude", active: true, claudeNativeQueue: true, remoteQueue: true }).promptPlaceholder,
    "继续输入，消息会排队等待发送…",
  );
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "claude", active: true, claudeNativeQueue: true, remoteQueue: false }).promptPlaceholder,
    "继续输入，消息会进入 Claude 原生队列…",
  );
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "claude", active: true, claudeNativeQueue: false }).promptPlaceholder,
    "Claude 正在执行，可停止后发送新消息…",
  );
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", active: true, serviceSide: true }).promptPlaceholder, "继续输入，消息会排队等待当前任务完成…");
  assert.equal(vmMod.deriveComposerSnapshot({ backend: "codex", active: true, serviceSide: false }).promptPlaceholder, "补充要求，会使用原生消息队列…");
  // 侧边面板 dynamicSidePlaceholder（桌面 vs 触屏）
  const sideEnterDesktop = vmMod.deriveComposerSnapshot({
    backend: "codex",
    fixedThread: true,
    dynamicSidePlaceholder: true,
    sendShortcut: "enter",
    touchOnly: false,
    isMac: false,
  });
  assert.match(sideEnterDesktop.promptPlaceholder, /Enter 发送/);
  const sideTouch = vmMod.deriveComposerSnapshot({
    backend: "codex",
    fixedThread: true,
    dynamicSidePlaceholder: true,
    sendShortcut: "enter",
    touchOnly: true,
  });
  assert.doesNotMatch(sideTouch.promptPlaceholder, /Enter 发送/);
  // 后台任务前缀覆盖只读/离线/运行/空闲全部提示
  assert.equal(
    vmMod.deriveComposerSnapshot({ backend: "codex", connected: false, hasBackgroundTasks: true }).promptPlaceholder,
    "后台任务执行中，连接已中断，可继续编辑草稿，恢复连接后发送…",
  );

  // PromptComposer 真实渲染动态 placeholder（如断线态）
  const offlineHtml = renderToStaticMarkup(
    React.createElement(composerMod.PromptComposer, {
      backend: "codex",
      capabilities: DEFAULT_ADD_MENU_CAPABILITIES,
      text: "",
      onTextChange() {},
      connected: false,
    }),
  );
  assert.match(offlineHtml, /连接已中断，可继续编辑草稿，恢复连接后发送…/, "PromptComposer 必须渲染 deriveComposerSnapshot 的动态 placeholder");

  // 2) 模型按钮：无模型不可用 / 加载中 / 确认中 / 待生效 / · 思考深度：
  const unavailableHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerModelEffortMenu, {
      backend: "claude",
      models: [],
      selectedModelId: "",
      reasoningEffort: "",
      showUnavailable: true,
    }),
  );
  assert.match(unavailableHtml, /模型信息暂不可用/, "无模型目录时必须展示「模型信息暂不可用」");

  const confirmingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerModelEffortMenu, {
      backend: "claude",
      models: [{ id: "claude-opus-4-6", displayName: "Opus 4.6", supportedReasoningEfforts: ["low", "medium", "high"] }],
      selectedModelId: "claude-opus-4-6",
      reasoningEffort: "high",
      nativeChangeState: "确认中",
    }),
  );
  assert.match(confirmingHtml, /确认中/, "待确认模型变更时按钮必须展示「确认中」");
  assert.match(confirmingHtml, /· 思考深度：高/, "模型按钮 title 必须包含「· 思考深度：」");
});

// LP-0484：模型按钮待生效悬停 title 追加「，原生确认后生效」与 deriveComposerSnapshot 完整导出 action/blockedBy/model
test("[LP-0484] 模型按钮待生效悬停 title 追加「，原生确认后生效」与 snapshot 完整导出 action/blockedBy/model", async () => {
  const vmMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerViewModel.ts");
  const menusMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  const snapConfirming = vmMod.deriveComposerSnapshot({
    backend: "claude",
    action: "send",
    models: [{ id: "claude-opus-4-6", displayName: "Opus 4.6", supportedReasoningEfforts: ["low", "medium", "high"] }],
    selectedModelId: "claude-opus-4-6",
    reasoningEffort: "high",
    pendingModelChange: { state: "confirming" },
  });
  assert.equal(snapConfirming.action, "send");
  assert.equal(snapConfirming.model.nativeChangeState, "确认中");
  assert.equal(snapConfirming.model.modelTitle, "模型：Opus 4.6 · 思考深度：高 · 确认中，原生确认后生效");

  const snapPending = vmMod.deriveComposerSnapshot({
    backend: "claude",
    action: "send",
    models: [{ id: "claude-opus-4-6", displayName: "Opus 4.6" }],
    selectedModelId: "claude-opus-4-6",
    pendingEffortChange: { state: "pending" },
  });
  assert.equal(snapPending.model.nativeChangeState, "待生效");
  assert.equal(snapPending.model.modelTitle, "模型：Opus 4.6 · 待生效，原生确认后生效");

  const snapBlocked = vmMod.deriveComposerSnapshot({
    backend: "codex",
    action: "send",
    connected: false,
    blockedBy: "offline",
  });
  assert.equal(snapBlocked.blockedBy, "offline");
  assert.equal(snapBlocked.sendTitle, "连接中断，恢复连接后可发送");

  const pendingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerModelEffortMenu, {
      backend: "claude",
      models: [{ id: "claude-opus-4-6", displayName: "Opus 4.6", supportedReasoningEfforts: ["low", "medium", "high"] }],
      selectedModelId: "claude-opus-4-6",
      reasoningEffort: "high",
      nativeChangeState: "待生效",
    }),
  );
  assert.match(pendingHtml, /title="模型：Opus 4\.6 · 思考深度：高 · 待生效，原生确认后生效"/, "模型按钮悬停 title 必须拼接「，原生确认后生效」");
});

// LP-0085 (C2-0035)：旧用例 scripts/conversation-pane-dom.test.mjs:539,618-663
// 「真实浏览器交互回归：侧边 + 弹层点击/收起、持久侧边回收、Esc 隔离、连接去重与缺失重查」
// 持久侧边（capabilities.canUseGoalAndSchedule === true）允许 + 弹层「目标模式」与 / 菜单目标命令，临时侧边（false）仍屏蔽。
test("[LP-0085 C2-0035] 持久侧边 + 弹层目标模式与 / 菜单目标命令开放，临时侧边与禁用目标能力的侧边保持屏蔽", async () => {
  const vmMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerViewModel.ts");
  const modelMod = await loadWorkspaceSsrModule("/src/workspace/conversation/promptComposerModel.ts");
  const rulesMod = await loadWorkspaceSsrModule("/src/protocol/composer/composer-rules.ts");
  const acMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerAutocompleteModel.ts");
  const menusMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  const persistentThreadMeta = {
    id: "side-persistent-1",
    title: "持久侧边测试",
    viewKind: "side",
    ephemeral: false,
    status: { type: "idle" },
    capabilities: { compact: true, goalComposer: true },
  };
  const ephemeralThreadMeta = {
    id: "side-ephemeral-1",
    title: "临时侧边测试",
    viewKind: "side",
    ephemeral: true,
    status: { type: "idle" },
    capabilities: { compact: true, goalComposer: false },
  };
  const persistentCaps = { ...DEFAULT_ADD_MENU_CAPABILITIES, canUseGoalAndSchedule: true };
  const ephemeralCaps = { ...DEFAULT_ADD_MENU_CAPABILITIES, canUseGoalAndSchedule: false };

  // 1) buildPromptComposerRuntimeView：持久侧边允许目标，临时侧边与显式关闭 goalComposer 的侧边保持关闭
  const persistentView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      isSidePane: true,
      paneId: "side-pane-side-persistent-1",
      threadId: "side-persistent-1",
      capabilities: persistentCaps,
      text: "",
      onTextChange() {},
      connected: true,
    },
    {
      selectedThreadId: "side-persistent-1",
      sessionCapabilities: { goalComposer: true, localFileInput: true, imageInput: true },
      threadMeta: persistentThreadMeta,
    },
  );
  assert.equal(persistentView.goalSupported, true, "持久侧边 capabilities.canUseGoalAndSchedule=true 时 goalSupported 必须为 true");
  assert.equal(persistentView.guards.snapshot.isTemporarySideThread, false, "持久侧边门禁快照 isTemporarySideThread 必须为 false");
  assert.equal(persistentView.guards.startGoal.allowed, true, "持久侧边 startGoal 门禁必须放行");

  const ephemeralView = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      isSidePane: true,
      paneId: "side-pane-side-ephemeral-1",
      threadId: "side-ephemeral-1",
      capabilities: ephemeralCaps,
      text: "",
      onTextChange() {},
      connected: true,
    },
    {
      selectedThreadId: "side-ephemeral-1",
      sessionCapabilities: { goalComposer: true, localFileInput: true, imageInput: true },
      threadMeta: ephemeralThreadMeta,
    },
  );
  assert.equal(ephemeralView.goalSupported, false, "临时侧边 capabilities.canUseGoalAndSchedule=false 时 goalSupported 必须为 false");
  assert.equal(ephemeralView.guards.snapshot.isTemporarySideThread, true, "临时侧边门禁快照 isTemporarySideThread 必须为 true");
  assert.equal(ephemeralView.guards.startGoal.allowed, false, "临时侧边 startGoal 门禁必须拦截");

  const persistentDisabledByThread = vmMod.buildPromptComposerRuntimeView(
    {
      backend: "codex",
      isSidePane: true,
      paneId: "side-pane-side-persistent-1",
      threadId: "side-persistent-1",
      capabilities: persistentCaps,
      text: "",
      onTextChange() {},
      connected: true,
    },
    {
      selectedThreadId: "side-persistent-1",
      sessionCapabilities: { goalComposer: true },
      threadMeta: { ...persistentThreadMeta, capabilities: { compact: true, goalComposer: false } },
    },
  );
  assert.equal(persistentDisabledByThread.goalSupported, false, "持久侧边但 thread.capabilities.goalComposer=false 时不得开放目标模式");

  // 2) buildPromptComposerAddMenuGuardSnapshot：持久侧边 supportsGoal=true，临时侧边即使外部误传 goalSupported=true 仍为 false
  const persistentSnap = modelMod.buildPromptComposerAddMenuGuardSnapshot(
    {
      backend: "codex",
      isSidePane: true,
      capabilities: persistentCaps,
      text: "",
      onTextChange() {},
      connected: true,
    },
    {
      selectedThreadId: "side-persistent-1",
      threadMeta: persistentThreadMeta,
      goalSupported: persistentView.goalSupported,
      sending: false,
      queuedEditState: "",
      permissionsSaving: false,
      fastSaving: false,
    },
  );
  assert.equal(persistentSnap.supportsGoal, true, "持久侧边 + 菜单门禁快照 supportsGoal 必须为 true");
  assert.equal(persistentSnap.isTemporarySideThread, false, "持久侧边 + 菜单门禁快照 isTemporarySideThread 必须为 false");

  const ephemeralSnap = modelMod.buildPromptComposerAddMenuGuardSnapshot(
    {
      backend: "codex",
      isSidePane: true,
      capabilities: ephemeralCaps,
      text: "",
      onTextChange() {},
      connected: true,
    },
    {
      selectedThreadId: "side-ephemeral-1",
      threadMeta: ephemeralThreadMeta,
      goalSupported: true,
      sending: false,
      queuedEditState: "",
      permissionsSaving: false,
      fastSaving: false,
    },
  );
  assert.equal(ephemeralSnap.supportsGoal, false, "临时侧边 + 菜单门禁快照 supportsGoal 必须恒为 false");
  assert.equal(ephemeralSnap.isTemporarySideThread, true, "临时侧边 + 菜单门禁快照 isTemporarySideThread 必须为 true");

  // 3) resolveComposerAddMenuDescriptors & buildComposerAddMenuItems：持久侧边展示并可切换「目标模式」↔「取消目标模式」，临时侧边隐藏
  let toggledCount = 0;
  const persistentAddBefore = rulesMod.resolveComposerAddMenuDescriptors({
    capabilities: persistentCaps,
    isSidePane: true,
    inlineDescriptions: false,
    canCompact: true,
    goalSupported: persistentView.goalSupported,
    goalMode: false,
    guardSnapshot: persistentSnap,
    onTriggerCompaction() {},
    onToggleGoalMode() {
      toggledCount += 1;
    },
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  const compactDescriptor = persistentAddBefore.find(item => item.id === "compact");
  const goalDescriptorBefore = persistentAddBefore.find(item => item.id === "goal");
  assert.ok(compactDescriptor, "侧边 + 菜单应包含压缩上下文选项");
  assert.ok(goalDescriptorBefore, "持久侧边 + 菜单应包含目标模式选项");
  assert.equal(goalDescriptorBefore.label, "目标模式", "未激活时完整标题应为「目标模式」");
  assert.equal(goalDescriptorBefore.disabled, false, "持久侧边目标模式菜单项必须可点击");
  goalDescriptorBefore.action?.();
  assert.equal(toggledCount, 1, "点击持久侧边目标模式菜单项必须真实触发回调");

  const persistentAddAfter = menusMod.buildComposerAddMenuItems({
    capabilities: persistentCaps,
    isSidePane: true,
    inlineDescriptions: false,
    canCompact: true,
    goalSupported: persistentView.goalSupported,
    goalMode: true,
    guardSnapshot: { ...persistentSnap, goalMode: true },
    onTriggerCompaction() {},
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  const goalDescriptorAfter = persistentAddAfter.find(item => item.id === "goal");
  assert.ok(goalDescriptorAfter, "激活目标模式后持久侧边 + 菜单仍应包含目标项");
  assert.equal(goalDescriptorAfter.label, "取消目标模式", "激活目标模式后菜单文案必须切换为「取消目标模式」");
  assert.equal(goalDescriptorAfter.disabled, false, "取消目标模式必须保持可点击");

  const persistentInlineItems = rulesMod.resolveComposerAddMenuDescriptors({
    capabilities: persistentCaps,
    isSidePane: true,
    inlineDescriptions: true,
    goalMode: false,
    guardSnapshot: persistentSnap,
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    persistentInlineItems.some(item => item.id === "goal" && item.disabled === false),
    true,
    "持久侧边未显式传 goalSupported 时也应按 canUseGoalAndSchedule=true 展示目标项",
  );

  const persistentExplicitFalse = rulesMod.resolveComposerAddMenuDescriptors({
    capabilities: persistentCaps,
    isSidePane: true,
    goalSupported: false,
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    persistentExplicitFalse.some(item => item.id === "goal"),
    false,
    "持久侧边显式传入 goalSupported=false 时必须隐藏目标项",
  );

  const ephemeralAdd = rulesMod.resolveComposerAddMenuDescriptors({
    capabilities: ephemeralCaps,
    isSidePane: true,
    inlineDescriptions: false,
    goalSupported: true,
    guardSnapshot: ephemeralSnap,
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
    onPickImages() {},
  });
  assert.equal(
    ephemeralAdd.some(item => item.id === "goal"),
    false,
    "临时侧边 + 菜单不得包含目标模式选项",
  );

  // 4) buildBuiltinSlashCommandItems：持久侧边 / 菜单展示目标命令，临时侧边隐藏目标命令
  const persistentSlash = acMod.buildBuiltinSlashCommandItems({
    isSidePane: true,
    canCompact: true,
    hasCompactHandler: true,
    goalSupported: persistentView.goalSupported,
    goalMode: false,
    hasGoalHandler: true,
  });
  const persistentGoalCmd = persistentSlash.find(item => item.id === "goal");
  assert.ok(persistentGoalCmd, "持久侧边 / 菜单必须包含目标命令");
  assert.equal(persistentGoalCmd.name, "目标");
  assert.equal(persistentGoalCmd.disabled, false, "持久侧边 / 菜单目标命令必须可用");

  const persistentSlashActive = acMod.buildBuiltinSlashCommandItems({
    isSidePane: true,
    goalSupported: true,
    goalMode: true,
    hasGoalHandler: true,
  });
  assert.equal(
    persistentSlashActive.find(item => item.id === "goal")?.description,
    "点击取消目标模式",
    "目标模式已激活时持久侧边 / 菜单目标命令应提示「点击取消目标模式」",
  );

  const ephemeralSlash = acMod.buildBuiltinSlashCommandItems({
    isSidePane: true,
    canCompact: true,
    hasCompactHandler: true,
    goalSupported: ephemeralView.goalSupported,
    hasGoalHandler: true,
  });
  assert.equal(
    ephemeralSlash.some(item => item.id === "goal"),
    false,
    "临时侧边 / 菜单必须隐藏目标命令",
  );
});

// Wave 2 聊天定时发送全链路行为单测（LP-0353 / LP-0472 / LP-0477 / LP-0514 / LP-0517 / LP-0101 / LP-0102 / LP-0145 / LP-0541 / LP-0542 / LP-0566 / LP-0849 / LP-0850 / LP-0851 / LP-0866 C5-0030 / LP-0885 / LP-0888 / LP-0080 / LP-0092 / LP-0405）
test("[Wave2] 聊天定时发送全链路：控制器前台合流/撤回/取消拒绝、仅附件渲染、芯片断线只读提示与 C5-0030 能力接线", async () => {
  // 1) scheduledMessageController 前台合流、离线/隐藏/离页跳过、错误仅前台提示一次、取消拒绝提示原因、撤回编辑与幂等恢复
  const schedCtrlMod = await loadWorkspaceSsrModule("/src/workspace/runtime/scheduledMessageController.ts");
  assert.equal(typeof schedCtrlMod.createScheduledMessageController, "function");

  let hidden = false;
  let pageLeaving = false;
  let connected = true;
  let supportsScheduled = true;
  let selectedThreadId = "t-sched-1";
  let authScope = "scope-a";
  let readCalls = 0;
  const notices = [];
  const summaryPatches = [];
  const pendingReads = [];

  const ctrl = schedCtrlMod.createScheduledMessageController({
    callJson: async (apiPath, body) => {
      if (apiPath === "/api/read/scheduledMessages") {
        readCalls += 1;
        return await new Promise((resolve, reject) => pendingReads.push({ body, resolve, reject }));
      }
      if (apiPath === "/api/action/cancelScheduledMessage") {
        return { state: "failed", result: { ok: false, message: "定时消息已进入发送中，无法取消" } };
      }
      if (apiPath === "/api/read/scheduledMessage") {
        return {
          ok: true,
          threadId: body.threadId,
          messageId: body.messageId,
          sendAtMs: Date.now() + 3600_000,
          draft: { threadId: body.threadId, prompt: "撤回后正文", quotes: [], images: [], files: [] },
        };
      }
      if (apiPath === "/api/action/withdrawScheduledMessage") {
        return {
          state: "completed",
          result: {
            ok: true,
            threadId: body.threadId,
            messageId: body.messageId,
            sendAtMs: Date.now() + 3600_000,
            draft: { threadId: body.threadId, prompt: "撤回后正文", quotes: [], images: [], files: [] },
          },
        };
      }
      return { ok: true };
    },
    isConnected: () => connected,
    isHidden: () => hidden,
    isPageLeaving: () => pageLeaving,
    isSupported: () => supportsScheduled,
    isWithdrawalSupported: () => true,
    isEditingSupported: () => true,
    isReadOnly: () => false,
    getSelectedThreadId: () => selectedThreadId,
    getScopeKey: () => JSON.stringify([authScope, 1, selectedThreadId, 1]),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
    onSummaryUpdated: (tid, summary, rev) => summaryPatches.push({ tid, summary, rev }),
  });

  // LP-0353：离线 / 隐藏 / 离页 / 不支持时不发 /api/read/scheduledMessages
  connected = false;
  await ctrl.reloadScheduledMessages("t-sched-1");
  connected = true;
  hidden = true;
  await ctrl.reloadScheduledMessages("t-sched-1");
  hidden = false;
  pageLeaving = true;
  await ctrl.reloadScheduledMessages("t-sched-1");
  pageLeaving = false;
  supportsScheduled = false;
  await ctrl.reloadScheduledMessages("t-sched-1");
  supportsScheduled = true;
  assert.equal(readCalls, 0, "LP-0353：离线/隐藏/离页/无能力时严禁发起 /api/read/scheduledMessages");

  // LP-0353：同 scope 并发 onlyIfNeeded 合并为 1 次，读取失败静默处理不弹强提示，再次 onlyIfNeeded 不重复读；侧边会话读取失败同样静默
  const p1 = ctrl.reloadScheduledMessages("t-sched-1", { onlyIfNeeded: true });
  const p2 = ctrl.reloadScheduledMessages("t-sched-1", { onlyIfNeeded: true });
  assert.equal(readCalls, 1, "LP-0353：并发 onlyIfNeeded 须合并为 1 次读取");
  pendingReads.shift().reject(new Error("网络波动"));
  await Promise.all([p1, p2]);
  assert.equal(notices.filter(n => n.msg.includes("定时消息读取失败")).length, 0, "LP-0353：主会话读取失败须静默处理，不弹错误提示");
  await ctrl.reloadScheduledMessages("t-sched-1", { onlyIfNeeded: true });
  assert.equal(readCalls, 1, "LP-0353：同 scope 未变更时 onlyIfNeeded 不重复发起请求");
  const sideRead = ctrl.reloadScheduledMessages("t-sched-side-1", { allowNonSelectedThread: true });
  assert.equal(readCalls, 2);
  pendingReads.shift().reject(new Error("当前没有可用的请求线路，请等待连接恢复后重试。"));
  await sideRead;
  assert.equal(notices.filter(n => n.msg.includes("定时消息读取失败")).length, 0, "侧边会话读取失败须静默处理，不弹错误提示");

  // LP-0102：取消定时消息被服务端拒绝时必须提示原因并刷新列表
  const cancelPromise = ctrl.cancelScheduledMessage({ id: "sm-1", threadId: "t-sched-1" });
  await new Promise(r => setTimeout(r, 0));
  if (pendingReads.length > 0) {
    pendingReads.shift().resolve({ ok: true, revision: 2, messages: [], summary: { count: 0, nextSendAtMs: null } });
  }
  const cancelRes = await cancelPromise;
  assert.equal(cancelRes.ok, false);
  assert.ok(
    notices.some(n => n.msg.includes("定时消息已进入发送中，无法取消") && n.isError),
    "LP-0102：服务端拒绝取消定时消息须提示明确原因",
  );
  assert.equal(summaryPatches.length, 1, "LP-0851：列表刷新后须同步 summary 与 revision");

  // LP-0145 / LP-0850：撤回编辑返回规范化前置空格草稿与 withdrawalId，且既有不同草稿不被覆盖
  const withdrawRes = await ctrl.withdrawScheduledMessageForEdit(
    { id: "sm-2", threadId: "t-sched-1", canEdit: true, updatedAtMs: 100 },
    { currentDraftEmpty: true, withdrawalId: "wd-1" },
  );
  assert.equal(withdrawRes.ok, true);
  assert.equal(withdrawRes.draft?.text, " 撤回后正文", "LP-0145：撤回恢复草稿首部须补 1 空格避免紧贴定时芯片");
  assert.equal(withdrawRes.draft?.scheduledMessage?.withdrawalId, "wd-1");

  // 嵌套 draft.composerDraft（Rust withdrawScheduledMessage 实际返回结构）：须无损还原并随前导空格整体后移 +1
  const nestedSchedDraft = schedCtrlMod.buildScheduledWithdrawalDraft(
    {
      sendAtMs: Date.now() + 60_000,
      draft: {
        prompt: "@src/demo.ts 「重要」 定时检查",
        skills: [],
        images: [
          {
            name: "sched.png",
            mime: "image/png",
            size: 321,
            staged: { id: "55555555-5555-4555-8555-555555555555", index: 0, entries: 1 },
          },
        ],
        quotes: [{ id: "tq-s1", kind: "file", path: "README.md", text: "说明" }],
        composerDraft: {
          text: "  定时检查",
          skills: [],
          fileMentions: [{ path: "src/demo.ts", name: "demo.ts", isDir: false, _offset: 0, _order: 0 }],
          inlineQuotes: [{ id: "iq-s1", kind: "message", text: "重要", _offset: 1, _order: 1 }],
          quotes: [{ id: "tq-s1", kind: "file", path: "README.md", text: "说明" }],
        },
      },
    },
    "wd-nested-1",
  );
  assert.equal(nestedSchedDraft.text, "   定时检查");
  assert.equal(nestedSchedDraft.fileMentions.length, 1);
  assert.equal(nestedSchedDraft.fileMentions[0]._offset, 1, "前导补空格后 fileMention._offset 须同步 +1");
  assert.equal(nestedSchedDraft.inlineQuotes.length, 1);
  assert.equal(nestedSchedDraft.inlineQuotes[0]._offset, 2, "前导补空格后 inlineQuote._offset 须同步 +1");
  assert.equal(nestedSchedDraft.quotes.length, 1);
  assert.equal(nestedSchedDraft.attachments.length, 1);
  assert.equal(nestedSchedDraft.attachments[0].kind, "staged-image");
  assert.equal(
    nestedSchedDraft.attachments[0].previewUrl,
    "/api/input-files/55555555-5555-4555-8555-555555555555/0/image",
    "定时撤回暂存图片须补齐原图 previewUrl",
  );

  // 2) LP-0517：ScheduledMessagesListBar 空正文显示「（仅附件）」且保留引用角标与状态文案
  const auxPartsMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerAuxBarsParts.tsx");
  const listHtml = renderToStaticMarkup(
    React.createElement(auxPartsMod.ScheduledMessagesListBar, {
      items: [{ id: "sm-att", prompt: "", scheduledAtMs: new Date(2026, 4, 20, 0, 5, 0, 0).getTime(), quoteCount: 2, status: "running", canEdit: false }],
      embedded: true,
      onEditScheduled() {},
      onCancelScheduled() {},
    }),
  );
  assert.match(listHtml, /（仅附件）/, "LP-0517：空正文定时消息须展示「（仅附件）」占位");
  assert.match(listHtml, /2\s*条引用|引用/, "LP-0517：带引用的定时消息须展示引用角标");
  assert.match(listHtml, /发送中/, "LP-0851：running 状态须展示「发送中」");

  // 3) LP-0472 C4-0204 / LP-0188：非只读硬离线点击 .inline-scheduled 提示离线原因，业务只读静默拦截不误弹离线提示
  const chipHelperMod = await loadWorkspaceSsrModule("/src/workspace/conversation/usePromptComposerLifecycleHelpers.ts");
  const chipNotices = [];
  let openedDialog = 0;
  const fakeChip = { closest: sel => (sel === ".inline-scheduled" ? {} : null) };
  chipHelperMod.handleProseMirrorInlineChipClick(
    { clientX: 10, clientY: 10, target: fakeChip, preventDefault() {} },
    {
      host: { getAttribute: () => "false" },
      downX: 10,
      downY: 10,
      isDisabled: false,
      isPromptDisabled: false,
      connected: false,
      inlineQuotes: [],
      onOpenScheduleDialog: () => {
        openedDialog += 1;
      },
      onNotice: (msg, err) => chipNotices.push({ msg, err }),
      onToggleQuotePreview() {},
    },
  );
  assert.equal(openedDialog, 0, "LP-0472：断线点击 .inline-scheduled 不可打开弹窗");
  assert.ok(
    chipNotices.some(n => n.msg.includes("连接已中断")),
    "LP-0472：断线点击 .inline-scheduled 须提示离线原因",
  );

  const noticesBeforeReadOnly = chipNotices.length;
  chipHelperMod.handleProseMirrorInlineChipClick(
    { clientX: 10, clientY: 10, target: fakeChip, preventDefault() {} },
    {
      host: { getAttribute: () => "true" },
      downX: 10,
      downY: 10,
      isDisabled: true,
      isPromptDisabled: true,
      connected: false,
      inlineQuotes: [],
      onOpenScheduleDialog: () => {
        openedDialog += 1;
      },
      onNotice: (msg, err) => chipNotices.push({ msg, err }),
      onToggleQuotePreview() {},
    },
  );
  assert.equal(openedDialog, 0, "LP-0472：业务只读点击 .inline-scheduled 不可打开弹窗");
  assert.equal(chipNotices.length, noticesBeforeReadOnly, "LP-0188：业务只读点击 .inline-scheduled 须静默拦截不误弹离线提示");

  // 4) LP-0866 C5-0030 & WorkspaceRootApp / ConversationDockStage AST 接线检查
  const dockAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"));
  const hardcodesSupportsScheduledFalse = hasAstNode(dockAst.program, node => {
    if (node.type !== "Property" || getPropertyKeyName(node.key, node.computed, true) !== "supportsScheduled") return false;
    const val = unwrapTsExpr(node.value);
    return val?.type === "Literal" && val.value === false;
  });
  assert.equal(hardcodesSupportsScheduledFalse, false, "LP-0103/LP-0478/LP-0531：ConversationDockStage 不得硬编码 supportsScheduled: false");
  const rootAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const readsCap = capName =>
    hasAstNode(rootAst.program, node => {
      const p = getMemberPath(node);
      return Boolean(p && p.endsWith(`.capabilities.${capName}`));
    });
  assert.equal(readsCap("scheduledMessageEditing"), true, "LP-0866 C5-0030：前端须读取 capabilities.scheduledMessageEditing 能力");
  assert.equal(readsCap("scheduledMessageWithdrawal"), true, "LP-0850：前端须读取 capabilities.scheduledMessageWithdrawal 能力");
  const passesScheduledMessagesProp = findJsxOpenings(rootAst.program).some(opening => Boolean(getJsxAttr(opening, "scheduledMessages")));
  assert.equal(passesScheduledMessagesProp, true, "LP-0851：WorkspaceRootApp 须向主面板透传当前会话 scheduledMessages 列表");
});

test("ScheduledSendDialog 与定时消息更多菜单对齐基线 6072e9be6：420px 宽、提示放回 body 底部、md 按钮且菜单 side=bottom", async () => {
  const auxPartsMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerAuxBarsParts.tsx");
  const listHtml = renderToStaticMarkup(
    React.createElement(auxPartsMod.ScheduledMessagesListBar, {
      items: [{ id: "sm-align-1", prompt: "对齐测试", status: "pending", sendAtMs: Date.now() + 600_000, canEdit: true }],
      onEditScheduled: () => {},
      onCancelScheduled: () => {},
    }),
  );
  assert.match(listHtml, /aria-label="定时消息操作"/, "ScheduledMessagesListBar 须真实渲染更多操作按钮");

  const auxAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBarsParts.tsx"));
  const findExportedFn = name => {
    let hit = null;
    hasAstNode(auxAst.program, node => {
      if (node.type === "FunctionDeclaration" && node.id?.name === name) {
        hit = node;
        return true;
      }
      return false;
    });
    return hit;
  };
  const dlgFn = findExportedFn("ScheduledSendDialog");
  const listFn = findExportedFn("ScheduledMessagesListBar");
  assert.ok(dlgFn && listFn, "ComposerAuxBarsParts.tsx 须导出 ScheduledSendDialog 与 ScheduledMessagesListBar");

  const dialogOpening = findJsxOpenings(dlgFn, "ContainerDialog")[0];
  assert.ok(dialogOpening, "ScheduledSendDialog 须渲染 ContainerDialog");
  const dialogClasses = getJsxClassTokens(dialogOpening);
  assert.ok(dialogClasses.has("w-[min(420px,calc(100vw-32px))]"), "定时发送弹窗宽度须对齐基线 420px");
  assert.ok(dialogClasses.has("max-h-[calc(100dvh-32px)]"), "定时发送弹窗最大高度须对齐基线 calc(100dvh - 32px)");
  assert.equal(getJsxAttr(dialogOpening, "description"), null, "定时发送弹窗 header 不得放置 description（避免推低触发器导致日期面板向上翻转）");
  assert.equal(getJsxStaticAttrText(dialogOpening, "headerClassName"), "gap-4 px-4 py-3", "定时发送弹窗 header 内边距须对齐基线 12px 16px");
  assert.equal(getJsxStaticAttrText(dialogOpening, "bodyClassName"), "gap-0 p-4", "定时发送弹窗 body 内边距须对齐基线 16px 且无多余 gap");
  assert.equal(getJsxStaticAttrText(dialogOpening, "footerClassName"), "bg-bg px-4 py-3", "定时发送弹窗 footer 须使用 bg-bg 与 12px 16px 内边距");
  const hasHintText = hasAstNode(dlgFn, node => node.type === "JSXText" && String(node.value || "").includes("可设置当前时间起未来 24 小时内的时间"));
  assert.equal(hasHintText, true, "定时发送提示文案须放回 body 底部并对齐基线文案");

  const dlgButtons = findJsxOpenings(dlgFn, "Button");
  const cancelBtn = dlgButtons.find(b => getJsxStaticAttrText(b, "aria-label") === "取消定时发送设置");
  const confirmBtn = dlgButtons.find(b => getJsxStaticAttrText(b, "aria-label") === "确认定时发送时间");
  assert.ok(cancelBtn, "取消按钮须包含无障碍标签");
  assert.equal(getJsxStaticAttrText(cancelBtn, "variant"), "text");
  assert.equal(getJsxStaticAttrText(cancelBtn, "size"), "md");
  assert.ok(confirmBtn, "确定按钮须包含无障碍标签");
  assert.equal(getJsxStaticAttrText(confirmBtn, "variant"), "primary");
  assert.equal(getJsxStaticAttrText(confirmBtn, "size"), "md");

  const menuOpening = findJsxOpenings(listFn, "PopoverMenu")[0];
  assert.ok(menuOpening, "ScheduledMessagesListBar 须渲染 PopoverMenu");
  assert.equal(getJsxStaticAttrText(menuOpening, "side"), "bottom", "定时消息更多菜单须对齐基线优先向下展开");
});

test("定时发送结合压缩（Scheduled Compaction）：菜单切换、压缩中+额度受限双锁放行、空正文提交、列表文案与撤回回填边界", async () => {
  const rulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const pendingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/pending.ts");
  const bridgeHelpersMod = await loadWorkspaceSsrModule("/src/workspace/conversation/prosemirrorPromptBridgeHelpers.ts");
  const autocompleteMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerAutocompleteModel.ts");
  const compactionCtrlMod = await loadWorkspaceSsrModule("/src/workspace/conversation/compactionControl.ts");
  const viewModelMod = await loadWorkspaceSsrModule("/src/workspace/conversation/composerViewModel.ts");
  const guardsMod = await loadWorkspaceSsrModule("/src/workspace/conversation/promptComposerGuards.ts");
  const composerCtrlMod = await loadWorkspaceSsrModule("/src/workspace/runtime/composerController.ts");
  const schedCtrlMod = await loadWorkspaceSsrModule("/src/workspace/runtime/scheduledMessageController.ts");
  const auxPartsMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerAuxBarsParts.tsx");
  const rootAuxMod = await loadWorkspaceSsrModule("/src/workspace/useWorkspaceRootAux.ts");
  const authCtrlMod = await loadWorkspaceSsrModule("/src/workspace/runtime/authController.ts");

  const futureSendAtMs = Date.now() + 30 * 60_000;

  // 1) compactionControl：会话正在运行或正在压缩时，compactionDisabled=true 但 scheduledCompactionDisabled=false
  const compactCtrl = compactionCtrlMod.resolveThreadCompactionControl({
    backend: "claude",
    creating: false,
    selectedThreadId: "claude-t1",
    readOnly: false,
    connected: true,
    isRunning: true,
    sendingOrBusy: false,
    hasPendingReceipts: false,
    editingMessage: false,
    editingQueued: false,
    threadCapabilities: { compact: true },
    compactionRecord: { state: "running", acknowledged: true },
  });
  assert.equal(compactCtrl.compactionDisabled, true, "压缩进行中普通立即压缩须禁用");
  assert.equal(compactCtrl.scheduledCompactionDisabled, false, "压缩进行中定时压缩仍须允许配置");

  // 2) `+` 菜单与 `/` 命令：未定时触发立即压缩，已定时切换压缩标签且不触发立即压缩，已开启时文案变为「点击取消定时压缩」
  let immediateTriggered = 0;
  let toggledCompact = 0;
  const addItemsScheduled = rulesMod.resolveComposerAddMenuDescriptors({
    backend: "claude",
    capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true },
    scheduledSupported: true,
    scheduledAtMs: futureSendAtMs,
    scheduledLabel: "今天 13:52",
    canCompact: true,
    compactMode: false,
    compactionDisabled: true,
    scheduledCompactionDisabled: false,
    onOpenScheduleDialog() {},
    onTriggerCompaction: () => {
      immediateTriggered += 1;
    },
    onToggleCompactMode: () => {
      toggledCompact += 1;
    },
  });
  const compactAddOpt = addItemsScheduled.find(item => item.id === "compact");
  assert.ok(compactAddOpt, "+ 菜单须包含压缩项");
  assert.equal(compactAddOpt.disabled, false, "已选定时发送时即使会话正在压缩中，+ 菜单压缩项仍须可用");
  compactAddOpt.action();
  assert.equal(immediateTriggered, 0, "已选定时发送时点击压缩严禁直接触发 /api/action/compact");
  assert.equal(toggledCompact, 1, "已选定时发送时点击压缩须切换编辑区压缩标签");

  const addItemsActive = rulesMod.resolveComposerAddMenuDescriptors({
    backend: "claude",
    capabilities: { canUseGoalAndSchedule: true, canManageAttachments: true },
    scheduledSupported: true,
    scheduledAtMs: futureSendAtMs,
    canCompact: true,
    compactMode: true,
    compactionDisabled: true,
    scheduledCompactionDisabled: false,
    onOpenScheduleDialog() {},
    onTriggerCompaction() {},
    onToggleCompactMode() {},
  });
  assert.equal(addItemsActive.find(item => item.id === "compact")?.description, "点击取消定时压缩");

  const slashItemsActive = autocompleteMod.buildBuiltinSlashCommandItems({
    creating: false,
    isSidePane: false,
    readOnly: false,
    disabled: false,
    canCompact: true,
    compactionDisabled: true,
    compactMode: true,
    scheduledCompactionDisabled: false,
    scheduledAtMs: futureSendAtMs,
    hasCompactHandler: true,
    hasScheduledCompactHandler: true,
  });
  const slashCompact = slashItemsActive.find(item => item.id === "compact");
  assert.equal(slashCompact?.disabled, false, "已选定时发送时 /compact 在压缩进行中仍须可用");
  assert.equal(slashCompact?.description, "点击取消定时压缩");

  // 3) 清除定时时间时自动剥离 compactMode，杜绝孤立压缩标签
  const clearedSpacing = bridgeHelpersMod.applyScheduledPromptSpacing(
    {
      text: " ",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: futureSendAtMs,
      compactMode: true,
    },
    null,
  );
  assert.equal(clearedSpacing.draft.scheduledAtMs, null);
  assert.equal(clearedSpacing.draft.compactMode, false, "取消定时时间时须自动清除 compactMode");

  // 4) 截图 image_a92291.png 双重受限场景（正在压缩 compacting=true + 5 小时额度耗尽 quotaLimited=true + 纯 [定时发送] [压缩] 无正文）
  const pureScheduledCompactDraft = {
    text: " ",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: futureSendAtMs,
    compactMode: true,
  };
  assert.equal(composerCtrlMod.isComposerDraftEmpty(pureScheduledCompactDraft), false, "纯 [定时发送]+[压缩] 草稿不可判为空");
  assert.equal(pendingMod.draftHasVisibleContent(pureScheduledCompactDraft), true, "纯 [定时发送]+[压缩] 草稿须视为可见草稿内容");

  const runtimeView = viewModelMod.buildPromptComposerRuntimeView(
    {
      backend: "claude",
      capabilities: {
        canSend: true,
        readOnly: false,
        canUseSkills: true,
        canManageAttachments: true,
        canUseGoalAndSchedule: true,
        canSwitchModel: true,
        canSwitchPermissions: true,
        canSwitchReasoningEffort: true,
      },
      text: " ",
      onTextChange() {},
      scheduledAtMs: futureSendAtMs,
      compactMode: true,
      supportsScheduled: true,
      confirmedRunning: true,
      compacting: true,
      quotaLimited: true,
    },
    {
      hasSubmittableContent: true,
      selectedThreadId: "claude-t1",
      sessionCapabilities: { scheduledMessages: true, scheduledCompaction: true, compactionQueueSend: false },
      threadMeta: { id: "claude-t1", quotaLimited: true, capabilities: { compact: true } },
    },
  );
  assert.equal(runtimeView.primaryAction, "send", "纯 [定时发送]+[压缩] 在执行/压缩中主按钮须切换为发送而非停止");
  assert.equal(runtimeView.viewModel.sendDisabled, false, "正在压缩 + 额度耗尽下定时压缩发送按钮不可禁用");
  assert.equal(runtimeView.viewModel.blockedBy, "");

  const sendControls = guardsMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: false,
    hasSubmittableContent: true,
    compacting: true,
    compactionQueueSendSupported: false,
    scheduledAtMs: futureSendAtMs,
    supportsScheduled: true,
    quotaLimited: true,
    quotaLimitedReason: "You've hit your 5-hour limit",
    connected: true,
    readOnly: false,
  });
  assert.equal(sendControls.primaryButtonAction, "send");
  assert.equal(sendControls.sendDisabled, false, "resolvePromptComposerSendControls 在定时态下不得被 compacting 或 quotaLimited 锁死");
  assert.equal(sendControls.blockedBy, "");

  const preSubmitGuard = guardsMod.evaluatePromptComposerPreSubmitGuard({
    backend: "claude",
    text: " ",
    scheduledAtMs: futureSendAtMs,
    supportsScheduled: true,
    quotaLimited: true,
    quotaLimitedReason: "You've hit your 5-hour limit",
    hasSubmittableContent: true,
    connected: true,
    readOnly: false,
  });
  assert.equal(preSubmitGuard.allowed, true, "evaluatePromptComposerPreSubmitGuard 在定时态下须放行 quotaLimited 会话");

  // 5) 提交载荷、旧服务降级拦截、列表展示与撤回回填完整闭环
  const calls = [];
  const notices = [];
  const stores = authCtrlMod.createWorkspaceRuntimeStores();
  stores.session.getState().setSelectedThread("claude-t1");
  const submitCtrl = composerCtrlMod.createComposerController({
    stores,
    transport: {
      callJson: async (apiPath, body) => {
        calls.push({ apiPath, body });
        return { ok: true, state: "completed", threadId: "claude-t1", messageId: "sm-compact-1" };
      },
      isReadOnly: () => false,
    },
    onNotice: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
  });

  // 旧服务显式声明 scheduledCompaction === false 时拦截并提示升级
  const blockedOldServer = await submitCtrl.submitMessage({
    creating: false,
    threadId: "claude-t1",
    backend: "claude",
    capabilities: { scheduledMessages: true, scheduledCompaction: false, queuedDraftEditing: true },
    quotaLimited: true,
    draft: pureScheduledCompactDraft,
  });
  assert.equal(blockedOldServer.status, "cancelled");
  assert.equal(calls.length, 0);
  assert.ok(notices.some(n => n.msg.includes("尚不支持定时压缩上下文") && n.isError));

  // 新服务正常提交纯定时压缩（含 quotaLimited=true）
  const submitOutcome = await submitCtrl.submitMessage({
    creating: false,
    threadId: "claude-t1",
    backend: "claude",
    capabilities: { scheduledMessages: true, scheduledCompaction: true, queuedDraftEditing: true },
    quotaLimited: true,
    draft: pureScheduledCompactDraft,
  });
  assert.equal(submitOutcome.status, "completed");
  assert.equal(submitOutcome.action, "createScheduledMessage");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].apiPath, "/api/action/createScheduledMessage");
  assert.equal(calls[0].body.compact, true, "定时压缩提交载荷须携带顶层 compact: true");
  assert.equal(calls[0].body.composerDraft?.compact, true, "定时压缩 composerDraft 须持久化 compact: true 供撤回还原");
  assert.ok(
    notices.some(n => n.msg.startsWith("已设置定时压缩") && !n.isError),
    "创建成功后须提示「已设置定时压缩」",
  );

  // 列表展示：纯定时压缩展示「压缩上下文」，带后续正文展示「压缩上下文 · ...」
  const normalizedPure = schedCtrlMod.normalizeScheduledMessageRow({
    id: "sm-c1",
    threadId: "claude-t1",
    prompt: "",
    compact: true,
    sendAtMs: futureSendAtMs,
    status: "pending",
    canEdit: true,
  });
  const normalizedCombo = schedCtrlMod.normalizeScheduledMessageRow({
    id: "sm-c2",
    threadId: "claude-t1",
    prompt: "  压缩后继续执行测试 ",
    compact: true,
    sendAtMs: futureSendAtMs,
    status: "pending",
    canEdit: true,
  });
  assert.equal(normalizedPure?.compact, true);
  const compactListHtml = renderToStaticMarkup(
    React.createElement(auxPartsMod.ScheduledMessagesListBar, {
      items: [normalizedPure, normalizedCombo],
      embedded: true,
      onEditScheduled() {},
      onCancelScheduled() {},
    }),
  );
  assert.match(compactListHtml, />压缩上下文</, "纯定时压缩列表项须展示「压缩上下文」");
  assert.match(compactListHtml, /压缩上下文 · 压缩后继续执行测试/, "定时压缩+正文列表项须展示「压缩上下文 · 正文」");
  assert.doesNotMatch(compactListHtml, /（仅附件）/, "纯定时压缩严禁误显「（仅附件）」");

  // 撤回编辑（withdrawScheduledMessage）完整还原 scheduledAtMs + compactMode
  let appliedDraft = null;
  const withdrawApplied = await rootAuxMod.executeScheduledMessageWithdrawToDraft({
    item: normalizedPure,
    scheduledMsgCtrl: {
      withdrawScheduledMessageForEdit: async () => ({
        ok: true,
        draft: schedCtrlMod.buildScheduledWithdrawalDraft(
          {
            sendAtMs: futureSendAtMs,
            draft: {
              threadId: "claude-t1",
              prompt: "",
              compact: true,
              composerDraft: { text: "", skills: [], compact: true },
            },
          },
          "wd-compact-1",
        ),
      }),
    },
    getCurrentDraft: () => ({
      text: "",
      skills: [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    }),
    isDraftEmpty: composerCtrlMod.isComposerDraftEmpty,
    onApplyDraft: next => {
      appliedDraft = next;
    },
  });
  assert.equal(withdrawApplied.ok, true);
  assert.equal(appliedDraft?.scheduledAtMs, futureSendAtMs);
  assert.equal(appliedDraft?.compactMode, true, "撤回定时压缩任务后须还原编辑区 compactMode: true");
  assert.equal(appliedDraft?.text, " ");
});

test("定时发送叠加「压缩」标签后去除编辑区后方占位描述信息，取消压缩恢复且禁用/断连保留提示", async () => {
  const pmPromptMod = await import("../assets/harness/features/composer/prosemirror-prompt.js");
  const placeholder = "给 Claude 发送消息，输入 / 选择命令…";
  const futureSendAtMs = Date.now() + 60 * 60 * 1000;

  const inspectDecorations = (doc, isDisabled = false) => {
    const plugin = pmPromptMod.createDecorationPlugin(
      () => placeholder,
      () => isDisabled,
    );
    const decoSet = plugin.props.decorations({ doc, selection: { empty: true } });
    const inlinePh = decoSet.find(undefined, undefined, spec => String(spec?.key || "").startsWith("lead-ph:"));
    const firstPara = doc.child(0);
    const paraAttrs = decoSet
      .find(0, firstPara.nodeSize)
      .filter(deco => deco.from === 0 && deco.to === firstPara.nodeSize && deco.type?.attrs?.["data-placeholder"]);
    return { inlinePh, paraAttrs };
  };

  // 1) 仅定时发送（无压缩）：保持显示占位描述信息
  const scheduledOnlyDoc = pmPromptMod.buildDocFromParts(" ", [], false, futureSendAtMs, [], [], false);
  const scheduledOnly = inspectDecorations(scheduledOnlyDoc, false);
  assert.equal(scheduledOnly.paraAttrs.length, 1, "仅定时发送应保留 data-placeholder");
  assert.equal(scheduledOnly.inlinePh.length, 1, "仅定时发送应渲染同行占位 widget");
  assert.equal(scheduledOnly.inlinePh[0].from, 3, "仅定时发送占位应紧随 scheduledBadge + 空格之后");

  // 2) 定时发送 + 压缩（正常可编辑态，含单空格与空正文）：去除 data-placeholder 与同行占位 widget
  for (const text of [" ", ""]) {
    const doc = pmPromptMod.buildDocFromParts(text, [], false, futureSendAtMs, [], [], true);
    const res = inspectDecorations(doc, false);
    assert.equal(res.paraAttrs.length, 0, `定时压缩（text=${JSON.stringify(text)}）不得挂载 data-placeholder`);
    assert.equal(res.inlinePh.length, 0, `定时压缩（text=${JSON.stringify(text)}）不得渲染同行占位 widget`);
  }

  // 3) 定时发送 + 压缩（禁用/断连提示态）：保留提示且插在 compactBadge + 空格之后
  const disabledDoc = pmPromptMod.buildDocFromParts(" ", [], false, futureSendAtMs, [], [], true);
  const disabledRes = inspectDecorations(disabledDoc, true);
  assert.equal(disabledRes.paraAttrs.length, 1, "禁用/断连态应保留阻断提示 data-placeholder");
  assert.equal(disabledRes.inlinePh.length, 1, "禁用/断连态应保留阻断提示 widget");
  assert.equal(disabledRes.inlinePh[0].from, 4, "禁用/断连态提示应位于 scheduledBadge + compactBadge + 空格之后");

  // 4) ComposerEditorSurface 与 PromptComposerControls：回退 textarea 与 pmHost aria-placeholder 同步抑制
  const controlsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx"), "utf8");
  assert.match(controlsSrc, /suppressPlaceholder:\s*hasScheduledCompact\s*&&\s*!isDisabled/);

  const bodyPartsMod = await loadWorkspaceSsrModule("/src/workspace/conversation/ComposerBodyParts.tsx");
  const baseEditorProps = {
    pmHostRef: { current: null },
    placeholder,
    compactForDock: false,
    text: " ",
    isDisabled: false,
    lineCount: 1,
    onTextChange() {},
    onCaretPosChange() {},
    onTextareaKeyDown() {},
  };

  const hiddenTextareaHtml = renderToStaticMarkup(
    React.createElement(bodyPartsMod.ComposerEditorSurface, {
      ...baseEditorProps,
      suppressPlaceholder: true,
    }),
  );
  assert.match(hiddenTextareaHtml, /placeholder=""/, "回退 textarea 在定时压缩态应隐藏占位文案");

  const visibleTextareaHtml = renderToStaticMarkup(
    React.createElement(bodyPartsMod.ComposerEditorSurface, {
      ...baseEditorProps,
      suppressPlaceholder: false,
    }),
  );
  assert.match(visibleTextareaHtml, new RegExp(`placeholder="${placeholder}"`), "普通或取消压缩后回退 textarea 应恢复占位文案");

  const hiddenPmHostHtml = renderToStaticMarkup(
    React.createElement(bodyPartsMod.ComposerEditorSurface, {
      ...baseEditorProps,
      createPromptEditor: () => ({ destroy() {} }),
      suppressPlaceholder: true,
    }),
  );
  assert.match(hiddenPmHostHtml, /aria-placeholder=""/, "ProseMirror 宿主在定时压缩态应清空 aria-placeholder");
  assert.match(hiddenPmHostHtml, new RegExp(`data-placeholder="${placeholder}"`), "ProseMirror 宿主应保留 data-placeholder 供删标签同帧恢复");
});

test("UI-040 同步：workspace/conversation/index.ts 与 ComposerAuxBarsParts 已移除旧 GoalStatusBar 导出并保留 ScheduledMessagesListBar", async () => {
  const [indexMod, auxMod, auxPartsMod] = await Promise.all([
    loadWorkspaceSsrModule("/src/workspace/conversation/index.ts"),
    loadWorkspaceSsrModule("/src/workspace/conversation/ComposerAuxBars.tsx"),
    loadWorkspaceSsrModule("/src/workspace/conversation/ComposerAuxBarsParts.tsx"),
  ]);
  assert.equal("GoalStatusBar" in indexMod, false, "index.ts 不得继续导出旧 GoalStatusBar");
  assert.equal("GoalStatusBar" in auxMod, false, "ComposerAuxBars.tsx 不得继续导出旧 GoalStatusBar");
  assert.equal("GoalStatusBar" in auxPartsMod, false, "ComposerAuxBarsParts.tsx 须删除旧 GoalStatusBar 实现");
  assert.equal(typeof auxPartsMod.ScheduledMessagesListBar, "function");
});
