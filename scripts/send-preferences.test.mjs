// OPT-003（设置中切换会话发送方式）+ OPT-010（发送快捷键切换）单元测试与真实无头 Chromium 端到端验收。
import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { canSteerRunningTurn } from "../assets/harness/core/action-guards.js";
import { mountSettingsIslandInBrowser } from "./extension-settings-test-helper.mjs";
import { createSharedWorkspaceIslandBrowser, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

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
const { buildEditorShortcutEntries } = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/sharedSettingsModel.ts");

let sharedBrowser = null;

test.before(async () => {
  sharedBrowser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-opt003-010-" });
});

test.after(async () => {
  await sharedBrowser?.close();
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

  // 3) ctrl_enter 模式按键仲裁
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true }, { mode: "ctrl_enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter", metaKey: true }, { mode: "ctrl_enter" }), "send");
  assert.equal(resolveSendShortcutAction({ key: "Enter" }, { mode: "ctrl_enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", shiftKey: true }, { mode: "ctrl_enter" }), "newline");
  assert.equal(resolveSendShortcutAction({ key: "Enter", ctrlKey: true, shiftKey: true }, { mode: "ctrl_enter" }), "none");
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
  assert.equal(winEnterEntries.length, 7);
  assert.equal(winEnterEntries[0].keys, "Enter");
  assert.equal(winEnterEntries[1].keys, "Ctrl + Enter / Shift + Enter");

  const macCtrlEntries = buildEditorShortcutEntries("ctrl_enter", { isMac: true });
  assert.equal(macCtrlEntries[0].keys, "⌘ + Enter");
  assert.equal(macCtrlEntries[1].keys, "Enter");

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
  await mountSettingsIslandInBrowser(sharedBrowser, {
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
  assert.ok(settingsMetrics.modeRowText.includes("执行中发消息时的处理方式"), "第二行应显示说明文案");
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
    return steerTab?.getAttribute("aria-selected") === "true" && steerTab?.disabled === false;
  })()`);

  // 切到快捷键页，校验发送/换行两行键帽已同步更新
  await sharedBrowser.cdp.eval(`document.querySelector('[data-testid="settings-nav-shortcuts"]')?.click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-shortcuts"]'))`);
  const shortcutRows = await sharedBrowser.cdp.eval(`({
    send: document.querySelector('[data-shortcut-row="send"] kbd')?.textContent?.trim(),
    newline: document.querySelector('[data-shortcut-row="newline"] kbd')?.textContent?.trim(),
  })`);
  assert.equal(shortcutRows.send, "Enter");
  assert.match(shortcutRows.newline, /Enter \/ Shift \+ Enter$/);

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
