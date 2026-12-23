import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import "./harness-test-safety.mjs";
import { createModalTestDom } from "./extension-settings-test-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const desktopUpdateMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/desktopUpdateModel.ts");
const {
  UPDATE_RING_CIRCUMFERENCE,
  computeRingDashOffset,
  formatDesktopUpdateBadge,
  formatDesktopUpdateTooltip,
  formatDesktopUpdateVersionLabel,
  formatDownloadProgressDetail,
  isSameVersionPatchUpdate,
  mountDesktopUpdateControl,
  shouldShowDesktopUpdateButton,
} = desktopUpdateMod;

function matchesSimpleSelector(node, selector) {
  if (!node || typeof node !== "object") return false;
  if (selector.startsWith(".")) {
    return node.classList?.contains?.(selector.slice(1)) === true;
  }
  if (selector.startsWith("#")) {
    return node.id === selector.slice(1);
  }
  return String(node.tagName || "").toLowerCase() === selector.toLowerCase();
}

function enhanceMiniDomNode(node) {
  if (!node || typeof node !== "object") return node;
  if (typeof node.insertBefore !== "function") {
    node.insertBefore = (child, ref) => {
      if (child.parentElement) child.remove();
      const idx = ref ? node.children.indexOf(ref) : -1;
      if (idx >= 0) node.children.splice(idx, 0, child);
      else node.children.push(child);
      child.parentElement = node;
      return child;
    };
  }
  if (typeof node.prepend !== "function") {
    node.prepend = (...nodes) => {
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        node.insertBefore(nodes[i], node.children[0] ?? null);
      }
    };
  }
  if (typeof node.querySelector !== "function") {
    node.querySelector = selector => {
      for (const child of node.children ?? []) {
        if (matchesSimpleSelector(child, selector)) return child;
        const found = child.querySelector?.(selector);
        if (found) return found;
      }
      return null;
    };
  }
  if (typeof node.dispatch !== "function") {
    node.dispatch = (type, extra = {}) => {
      const ev = typeof type === "string" ? { type, target: node, currentTarget: node, ...extra } : type;
      const list = [...(node.listeners?.get?.(ev.type) ?? [])];
      for (const fn of list) fn(ev);
      return ev;
    };
  }
  return node;
}

function createDomEnv() {
  const restore = createModalTestDom({
    defaultRect: { left: 8, top: 600, right: 44, bottom: 636, width: 36, height: 36 },
  });
  restore.doc.documentElement.dataset.inputModality = "keyboard";
  const rawCreateElement = restore.doc.createElement.bind(restore.doc);
  restore.doc.createElement = tag => enhanceMiniDomNode(rawCreateElement(tag));
  const rawCreateElementNS = restore.doc.createElementNS?.bind(restore.doc);
  restore.doc.createElementNS = (ns, tag) => enhanceMiniDomNode(rawCreateElementNS ? rawCreateElementNS(ns, tag) : rawCreateElement(tag));
  enhanceMiniDomNode(restore.doc.body);
  return {
    body: restore.doc.body,
    documentElement: restore.doc.documentElement,
    win: restore.win,
    createEl: tag => restore.doc.createElement(tag),
    restore,
  };
}

test("自动更新显隐策略、进度文案与圆环偏移纯函数准确", () => {
  assert.equal(shouldShowDesktopUpdateButton({ status: "idle" }), false);
  assert.equal(shouldShowDesktopUpdateButton({ status: "checking" }), false);
  assert.equal(shouldShowDesktopUpdateButton({ status: "error", visibleOnError: false }), false);
  assert.equal(shouldShowDesktopUpdateButton({ status: "error", visibleOnError: true }), true);
  for (const status of ["available", "downloading", "verifying", "ready", "launching"]) {
    assert.equal(shouldShowDesktopUpdateButton({ status }), true);
  }

  assert.equal(computeRingDashOffset(0).toFixed(2), UPDATE_RING_CIRCUMFERENCE.toFixed(2));
  assert.equal(computeRingDashOffset(100).toFixed(2), "0.00");

  const detail = formatDownloadProgressDetail({
    latestVersion: "0.2.0",
    progressPercent: 64,
    downloadedBytes: 28 * 1024 * 1024,
    totalBytes: 44 * 1024 * 1024,
    bytesPerSecond: 6 * 1024 * 1024,
  });
  assert.match(detail, /v0\.2\.0/);
  assert.match(detail, /64%/);
  assert.match(detail, /6\.0 MB\/s/);

  assert.match(formatDesktopUpdateTooltip({ status: "ready", latestVersion: "0.2.0" }), /点击直接安装/);

  // 同版本热修（PC build > currentBuild）：微胶囊显示「补丁」，Tooltip 明确标出 build 编号
  const patchSnap = {
    status: "available",
    currentVersion: "0.1.3",
    currentBuild: 1,
    latestVersion: "0.1.3",
    latestBuild: 2,
    totalBytes: 45 * 1024 * 1024,
  };
  assert.equal(isSameVersionPatchUpdate(patchSnap), true);
  assert.equal(formatDesktopUpdateBadge(patchSnap), "补丁");
  assert.equal(formatDesktopUpdateVersionLabel("0.1.3", 1), "v0.1.3");
  assert.equal(formatDesktopUpdateVersionLabel("0.1.3", 2), "v0.1.3 (build 2)");
  assert.match(formatDesktopUpdateTooltip(patchSnap), /发现补丁更新 v0\.1\.3 \(build 2\)/);
  assert.match(formatDesktopUpdateTooltip({ ...patchSnap, status: "ready" }), /v0\.1\.3 \(build 2\) 补丁安装包已下载/);
  assert.match(formatDesktopUpdateTooltip({ status: "idle", currentVersion: "0.1.3", currentBuild: 2 }), /Elves v0\.1\.3 \(build 2\)（已是最新）/);
  // 跨更高版本（即使 build > 1）仍显示版本号角标
  assert.equal(formatDesktopUpdateBadge({ currentVersion: "0.1.2", currentBuild: 1, latestVersion: "0.1.3", latestBuild: 2 }), "0.1.3");
});

test("主导航更新按钮插入设置上方、持久 SVG 零重建、按状态无弹窗直触且下载中点击防误取消", async () => {
  const env = createDomEnv();
  try {
    const settingsArea = env.createEl("div");
    const settingsBtn = env.createEl("button");
    settingsBtn.id = "appearance-button";
    settingsArea.append(settingsBtn);
    env.body.append(settingsArea);

    const notices = [];
    let actionCalls = 0;
    const bridge = {
      getUpdateState: async () => ({
        status: "idle",
        currentVersion: "0.1.0",
        noticeSeq: 1,
        noticeMessage: "刷新前旧提示不应重复弹出",
        noticeIsError: false,
        visibleOnError: false,
      }),
      triggerUpdateAction: async () => {
        actionCalls += 1;
        return null;
      },
    };

    const dispose = mountDesktopUpdateControl({
      container: settingsArea,
      beforeNode: settingsBtn,
      bridge,
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
      targetWindow: env.win,
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(settingsArea.children.length, 2);
    const updateBtn = settingsArea.children[0];
    assert.equal(updateBtn.id, "desktop-update-button");
    assert.equal(settingsArea.children[1], settingsBtn);
    // 平时无新版本隐藏且不重播旧 noticeSeq
    assert.equal(updateBtn.hidden, true);
    assert.equal(notices.length, 0);

    const initialSvg = updateBtn.querySelector(".upd-icon-svg");
    const initialArc = updateBtn.querySelector(".upd-ring-arc");
    const badge = updateBtn.querySelector(".upd-ver-badge");
    const pct = updateBtn.querySelector(".upd-glyph-pct");

    // 1. 收到发现新版本事件 -> 按钮显现并展示版本号角标 0.2.0
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: {
        status: "available",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        totalBytes: 44 * 1024 * 1024,
        progressPercent: 0,
        noticeSeq: 1,
      },
    });
    assert.equal(updateBtn.hidden, false);
    assert.equal(updateBtn.dataset.state, "available");
    assert.equal(badge.textContent, "0.2.0");

    // 单击触发下载（直接调用 bridge.triggerUpdateAction，无弹窗）
    updateBtn.dispatch("click");
    await Promise.resolve();
    assert.equal(actionCalls, 1);

    // 2. 下载中事件 -> 持久 SVG 与圆环节点为同一实例（零重建），显示 0~99 两位数字
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: {
        status: "downloading",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        downloadedBytes: 28 * 1024 * 1024,
        totalBytes: 44 * 1024 * 1024,
        bytesPerSecond: 5 * 1024 * 1024,
        progressPercent: 64,
        noticeSeq: 2,
        noticeMessage: "开始下载 Elves v0.2.0…",
        noticeIsError: false,
      },
    });
    assert.strictEqual(updateBtn.querySelector(".upd-icon-svg"), initialSvg);
    assert.strictEqual(updateBtn.querySelector(".upd-ring-arc"), initialArc);
    assert.equal(pct.textContent, "64");
    // 正常态更新提示（noticeIsError=false）不弹出顶部轻提示
    assert.equal(notices.length, 0);

    // 下载中再次单击不触发 bridge.triggerUpdateAction（防误取消），也不弹正常态进度轻提示
    updateBtn.dispatch("click");
    await Promise.resolve();
    assert.equal(actionCalls, 1);
    assert.equal(notices.length, 0);

    // 3. 100% 校验态 -> 两位数字上限钳制 99，随后进入 ready 态再次点击直接触发打开安装包
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: {
        status: "verifying",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        progressPercent: 100,
        noticeSeq: 2,
      },
    });
    assert.equal(pct.textContent, "99");

    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: {
        status: "ready",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        progressPercent: 100,
        noticeSeq: 3,
        noticeMessage: "v0.2.0 下载完成，正在打开安装程序…",
        noticeIsError: false,
      },
    });
    assert.equal(updateBtn.dataset.state, "ready");
    assert.equal(badge.textContent, "0.2.0");
    assert.equal(notices.length, 0);

    // 异常态更新提示（noticeIsError=true）必须保留弹出
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: {
        status: "error",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        visibleOnError: true,
        error: "下载连接超时",
        noticeSeq: 4,
        noticeMessage: "更新下载失败：下载连接超时",
        noticeIsError: true,
      },
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].isErr, true);
    assert.match(notices[0].msg, /下载连接超时/);

    // 恢复 ready 后再次点击直接触发打开安装包
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: {
        status: "ready",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        progressPercent: 100,
        noticeSeq: 4,
      },
    });
    updateBtn.dispatch("click");
    await Promise.resolve();
    assert.equal(actionCalls, 2);

    // 4. 键盘聚焦立即显示主题 Tooltip，window blur 收起；卸载时完整清理 DOM 与 Tooltip
    updateBtn.dispatch("focus");
    assert.ok(env.body.querySelector(".desktop-update-tooltip"));
    env.win.dispatchEvent({ type: "blur" });
    assert.equal(env.body.querySelector(".desktop-update-tooltip"), null);

    // 鼠标 pointerdown→focus 不瞬闪 Tooltip
    updateBtn.dispatch("pointerdown");
    updateBtn.dispatch("focus");
    assert.equal(env.body.querySelector(".desktop-update-tooltip"), null);
    updateBtn.dispatch("pointerup");

    dispose();
    assert.equal(settingsArea.children.length, 1);
    assert.equal(env.body.querySelector(".desktop-update-tooltip"), null);
  } finally {
    env.restore();
  }
});

test("迟到的初始 getUpdateState 不覆盖已先到的实时事件，且按 stateSeq 忽略乱序旧帧", async () => {
  const env = createDomEnv();
  try {
    const settingsArea = env.createEl("div");
    const settingsBtn = env.createEl("button");
    settingsArea.append(settingsBtn);
    env.body.append(settingsArea);

    let resolveInitial;
    const bridge = {
      getUpdateState: () =>
        new Promise(resolve => {
          resolveInitial = resolve;
        }),
      triggerUpdateAction: async () => null,
    };

    const dispose = mountDesktopUpdateControl({
      container: settingsArea,
      beforeNode: settingsBtn,
      bridge,
      onNotice: () => {},
      targetWindow: env.win,
    });
    const updateBtn = settingsArea.children[0];

    // 先收到实时事件（stateSeq=3, available）
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: { stateSeq: 3, status: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", progressPercent: 0, noticeSeq: 0 },
    });
    assert.equal(updateBtn.hidden, false);
    assert.equal(updateBtn.dataset.state, "available");

    // 之后旧的初始 getUpdateState 返回（stateSeq=0, idle）：绝不能把按钮回退为隐藏
    resolveInitial({ stateSeq: 0, status: "idle", currentVersion: "0.1.0", noticeSeq: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(updateBtn.hidden, false);
    assert.equal(updateBtn.dataset.state, "available");

    // 乱序更旧的 stateSeq=2 事件也被忽略
    env.win.dispatchEvent({
      type: "elves:desktop-update",
      detail: { stateSeq: 2, status: "idle", currentVersion: "0.1.0", noticeSeq: 0 },
    });
    assert.equal(updateBtn.dataset.state, "available");
    dispose();
  } finally {
    env.restore();
  }
});

let sharedSsrServer = null;
async function getDesktopUpdateSsrServer() {
  if (!sharedSsrServer) {
    const { createServer } = await import("vite");
    sharedSsrServer = await createServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
    });
  }
  return sharedSsrServer;
}

after(async () => {
  if (sharedSsrServer) {
    await sharedSsrServer.close();
    sharedSsrServer = null;
  }
});

// LP-0593（旧用例对照：ref/scripts/desktop-update.test.mjs:77,260 & ref/assets/harness/features/desktop-update.js:262-368）
test("[LP-0593] 生产桌面更新控制器统一处理 initialFetch/stateSeq/checking 拦截与 triggerAction 返回快照错误通知", async () => {
  assert.equal(typeof desktopUpdateMod.canTriggerDesktopUpdateAction, "function", "desktopUpdateModel 须导出 canTriggerDesktopUpdateAction");
  assert.equal(typeof desktopUpdateMod.createDesktopUpdateController, "function", "desktopUpdateModel 须导出 createDesktopUpdateController");

  // 1) checking / downloading / verifying / launching 均拦截点击；available / ready / error / idle 允许触发
  for (const busyStatus of ["checking", "downloading", "verifying", "launching"]) {
    assert.equal(desktopUpdateMod.canTriggerDesktopUpdateAction({ status: busyStatus }), false, `${busyStatus} 态不得触发更新动作`);
  }
  for (const actionableStatus of ["available", "ready", "error", "idle"]) {
    assert.equal(desktopUpdateMod.canTriggerDesktopUpdateAction({ status: actionableStatus }), true, `${actionableStatus} 态应允许触发更新动作`);
  }

  // 2) 迟到 initialFetch 不覆盖实时状态，乱序旧 stateSeq 被丢弃，triggerAction 返回快照经 applySnapshot 处理错误提示
  const snapshots = [];
  const notices = [];
  let resolveInitial;
  let triggerCalls = 0;
  let nextTriggerResult = null;
  let triggerError = null;
  let subscribedListener = null;
  const controller = desktopUpdateMod.createDesktopUpdateController({
    bridge: {
      getState: () =>
        new Promise(resolve => {
          resolveInitial = resolve;
        }),
      triggerAction: async () => {
        triggerCalls += 1;
        if (triggerError) throw triggerError;
        return nextTriggerResult;
      },
      subscribe: listener => {
        subscribedListener = listener;
        return () => {
          subscribedListener = null;
        };
      },
    },
    onSnapshot: snap => snapshots.push(snap),
    onNotice: (msg, isError) => notices.push({ msg, isError }),
    targetWindow: null,
  });

  try {
    // 实时事件先于初始 getState 到达（stateSeq=3, available）
    subscribedListener?.({ stateSeq: 3, status: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", noticeSeq: 1 });
    assert.equal(controller.getSnapshot().status, "available");

    // 迟到的初始 getState 返回（stateSeq=0, idle）：不得回退覆盖实时事件
    resolveInitial({ stateSeq: 0, status: "idle", currentVersion: "0.1.0", noticeSeq: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(controller.getSnapshot().status, "available", "迟到初始 getState 不得覆盖已先到的实时状态");

    // 乱序更旧 stateSeq=2 被忽略
    subscribedListener?.({ stateSeq: 2, status: "idle", currentVersion: "0.1.0", noticeSeq: 0 });
    assert.equal(controller.getSnapshot().status, "available", "乱序更旧 stateSeq 必须丢弃");

    // checking / downloading / verifying / launching 状态下 triggerAction 均被拦截
    for (const [idx, busyStatus] of ["checking", "downloading", "verifying", "launching"].entries()) {
      subscribedListener?.({ stateSeq: 4 + idx, status: busyStatus, currentVersion: "0.1.0", latestVersion: "0.2.0", noticeSeq: 1 });
      await controller.triggerAction();
    }
    assert.equal(triggerCalls, 0, "checking/downloading/verifying/launching 均不得调用 bridge.triggerAction");
    assert.equal(notices.length, 0);

    // available 状态点击触发：bridge 返回带 noticeIsError=true 的快照，必须经 applySnapshot 弹出错误通知
    subscribedListener?.({ stateSeq: 8, status: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", noticeSeq: 1 });
    nextTriggerResult = {
      stateSeq: 9,
      status: "error",
      visibleOnError: true,
      error: "校验失败",
      noticeSeq: 2,
      noticeMessage: "安装包校验失败：SHA256 不匹配",
      noticeIsError: true,
    };
    await controller.triggerAction();
    assert.equal(triggerCalls, 1);
    assert.equal(controller.getSnapshot().status, "error");
    assert.deepEqual(notices, [{ msg: "安装包校验失败：SHA256 不匹配", isError: true }]);

    // error 状态重试点击：返回正常态 noticeIsError=false 不弹正常轻提示
    nextTriggerResult = {
      stateSeq: 10,
      status: "downloading",
      latestVersion: "0.2.0",
      progressPercent: 12,
      noticeSeq: 3,
      noticeMessage: "开始下载新版本",
      noticeIsError: false,
    };
    await controller.triggerAction();
    assert.equal(triggerCalls, 2);
    assert.equal(controller.getSnapshot().status, "downloading");
    assert.equal(notices.length, 1, "正常态 noticeIsError=false 不得弹出轻提示");

    // ready 状态触发抛空异常时提示默认错误文案
    subscribedListener?.({ stateSeq: 11, status: "ready", latestVersion: "0.2.0", noticeSeq: 3 });
    triggerError = new Error("");
    await controller.triggerAction();
    assert.equal(triggerCalls, 3);
    assert.equal(notices.length, 2);
    assert.deepEqual(notices[1], { msg: "更新操作失败，请稍后重试", isError: true });
    assert.ok(snapshots.length >= 4);
  } finally {
    controller.dispose();
  }

  // 3) 校验生产 React 组件（MainNavigation.tsx）与运行时（useWorkspaceRuntime.ts）已接入单源控制器与 checking 拦截
  const navSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/MainNavigation.tsx"), "utf8");
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(navSrc, /canTriggerDesktopUpdateAction\s*\(\s*snapshot\s*\)/, "MainNavigation.tsx 必须复用 canTriggerDesktopUpdateAction 拦截 checking 等忙态");
  assert.match(runtimeSrc, /createDesktopUpdateController\s*\(/, "useWorkspaceRuntime.ts 必须经 createDesktopUpdateController 单源管理更新状态与通知");
  assert.doesNotMatch(
    runtimeSrc,
    /triggerDesktopUpdate\s*:\s*async[\s\S]{0,160}setDesktopUpdate\s*\(\s*next\s*\)/,
    "triggerDesktopUpdate 不得绕过 applySnapshot 直接 setDesktopUpdate(next)",
  );

  // 4) 平台分支核验：仅 desktop 主窗口挂载更新按钮，web / pwa / android / 独立会话窗口均不挂载
  const server = await getDesktopUpdateSsrServer();
  const [ReactMod, { renderToStaticMarkup }, { MainNavigation }, { TooltipProvider }] = await Promise.all([
    import("react"),
    import("react-dom/server"),
    server.ssrLoadModule("/src/workspace/shell/MainNavigation.tsx"),
    server.ssrLoadModule("@elves/ui"),
  ]);
  const React = ReactMod.default;
  const renderNav = props =>
    renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(MainNavigation, {
          activeRoute: "sessions",
          onSelectRoute: () => {},
          desktopUpdate: { status: "available", currentVersion: "0.1.0", latestVersion: "0.2.0" },
          autoSwitchMobile: false,
          ...props,
        }),
      ),
    );
  assert.ok(renderNav({ platform: "desktop", isSessionWindow: false }).includes('id="desktop-update-button"'), "桌面主窗口须挂载更新按钮");
  assert.equal(renderNav({ platform: "desktop", isSessionWindow: true }).includes('id="desktop-update-button"'), false, "独立会话窗口不得挂载更新按钮");
  for (const nonDesktop of ["web", "pwa", "android"]) {
    assert.equal(renderNav({ platform: nonDesktop }).includes('id="desktop-update-button"'), false, `${nonDesktop} 端不得挂载桌面更新按钮`);
  }
});

// OPT-035（取代旧 LP-0593 报错弹窗行为）：点击未加载历史补载失败/不支持/目标已删完全静默中止，不调用全局 protocolNotice 弹报错 Toast
test("[LP-0593] OPT-035 远端导航补载失败/目标缺失完全静默中止，不触发全局 protocolNotice 报错 Toast", async () => {
  const server = await getDesktopUpdateSsrServer();
  const [navMod, hooksMod] = await Promise.all([
    server.ssrLoadModule("/src/workspace/conversation/UserMessageNavRail.tsx"),
    server.ssrLoadModule("/src/protocol/ui/host-hooks.ts"),
  ]);
  const notices = [];
  hooksMod.registerProtocolUiHooks({
    notice: (msg, isError) => notices.push({ msg, isError: Boolean(isError) }),
  });
  try {
    const entry = {
      id: "turn-remote-1",
      ordinal: 1,
      messageId: "msg-remote-1",
      turnId: "turn-remote-1",
      turnSeq: 1,
      userPreview: "远端历史消息",
      replyPreview: "",
      loaded: false,
      bookmarkKey: "turn-remote-1",
    };
    const ac = new AbortController();

    const r1 = await navMod.runRemoteNavEntryJump({ entry, signal: ac.signal });
    assert.equal(r1.ok, false);

    const r2 = await navMod.runRemoteNavEntryJump({
      entry,
      signal: ac.signal,
      onJumpToRemoteTurn: async () => ({ ok: true, found: false }),
    });
    assert.equal(r2.ok, false);

    const r3 = await navMod.runRemoteNavEntryJump({
      entry,
      signal: ac.signal,
      onJumpToRemoteTurn: async () => {
        throw new Error("网络断开");
      },
    });
    assert.equal(r3.ok, false);
    assert.equal(notices.length, 0, "OPT-035：远端导航补载失败必须完全静默中止，严禁触发 protocolNotice 报错 Toast");
  } finally {
    hooksMod.registerProtocolUiHooks({ notice: undefined });
  }
});

// 回归 ①：useWorkspaceRuntime.ts 冷启动 sharedSettings snapshot.ready === false 不得将默认 Codex 实例判为 enabled: false
test("[回归] useWorkspaceRuntime 冷启动 sharedSettings.ready === false 时保留默认 Codex 实例且不自动开启 AGY", async () => {
  const server = await getDesktopUpdateSsrServer();
  const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.equal(typeof runtimeMod.projectCatalogInstances, "function", "useWorkspaceRuntime 须导出 projectCatalogInstances");

  const catalog = [
    {
      id: "codex:local",
      backend: "codex",
      label: "Codex 本机",
      ready: true,
      installed: true,
      legacyDefault: true,
      distribution: "",
      connectionMode: "account",
    },
    {
      id: "claude:local",
      backend: "claude",
      label: "Claude 本机",
      ready: true,
      installed: true,
      legacyDefault: false,
      distribution: "",
      connectionMode: "account",
    },
    {
      id: "antigravity:local",
      backend: "antigravity",
      label: "Antigravity 本机",
      ready: true,
      installed: true,
      legacyDefault: false,
      distribution: "",
      connectionMode: "account",
    },
  ];

  // 1) 冷启动 sharedSettings.ready === false：Codex legacyDefault 保持启用，AGY / Claude 不自动启用
  const cold = runtimeMod.projectCatalogInstances(catalog, { ready: false, settings: {} });
  assert.deepEqual(
    cold.map(item => [item.id, item.enabled]),
    [
      ["codex:local", true],
      ["claude:local", false],
      ["antigravity:local", false],
    ],
  );

  // 2) 只安装 AGY 且 sharedSettings.ready === false：AGY 仍默认关闭，绝不自动开启检测到的 AGY
  const agyOnly = runtimeMod.projectCatalogInstances([catalog[2]], { ready: false, settings: {} });
  assert.deepEqual(
    agyOnly.map(item => [item.id, item.enabled]),
    [["antigravity:local", false]],
  );

  // 3) sharedSettings.ready === true：严格按服务端 sessionInstances 偏好裁决
  const hydrated = runtimeMod.projectCatalogInstances(catalog, {
    ready: true,
    settings: { sessionInstances: { "codex:local": false, "antigravity:local": true } },
  });
  assert.deepEqual(
    hydrated.map(item => [item.id, item.enabled]),
    [
      ["codex:local", false],
      ["claude:local", false],
      ["antigravity:local", true],
    ],
  );
});

test("[回归] createInstanceCatalog 冷启动遭遇 AbortError 时静默自动重试恢复，且 reset 清理挂起定时器", async () => {
  const server = await getDesktopUpdateSsrServer();
  const runtimeMod = await server.ssrLoadModule("/src/workspace/runtime/useWorkspaceRuntime.ts");
  assert.equal(typeof runtimeMod.createInstanceCatalog, "function", "useWorkspaceRuntime 须导出 createInstanceCatalog");

  let callCount = 0;
  let authEpoch = 1;
  const timers = [];
  const cleared = [];
  const syncedHistory = [];
  const notices = [];
  let sidebarReloads = 0;
  let currentEnabledIds = ["codex:local"];

  const transport = {
    getAuthEpoch: () => authEpoch,
    getEnabledInstanceIds: () => currentEnabledIds,
    request: async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new DOMException("授权已更新", "AbortError");
      }
      currentEnabledIds = ["antigravity:local", "codex:local"];
      return {
        instances: [
          { id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true, legacyDefault: true },
          { id: "antigravity:local", backend: "antigravity", label: "Antigravity", installed: true, ready: true, legacyDefault: false },
        ],
        environments: [],
      };
    },
  };
  const settings = {
    getSnapshot: () => ({
      ready: true,
      settings: { sessionInstances: { "codex:local": true, "antigravity:local": true } },
    }),
    subscribe: () => () => {},
  };
  const sidebar = {
    loadSidebar: async () => {
      sidebarReloads += 1;
      return null;
    },
  };

  const catalog = runtimeMod.createInstanceCatalog(transport, settings, sidebar, {
    retryDelaysMs: [100, 200],
    setTimer: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cancelled: false });
      return id;
    },
    clearTimer: id => {
      cleared.push(id);
      const entry = timers.find(item => item.id === id);
      if (entry) entry.cancelled = true;
    },
    onInstancesSynced: (instances, loaded) => {
      syncedHistory.push({ instances, loaded });
    },
  });

  await catalog.refreshOnConnect({
    sameIdentity: false,
    initialEnabledKey: JSON.stringify(["codex:local"]),
    onErrorNotice: msg => notices.push(msg),
  });
  assert.equal(callCount, 1);
  assert.equal(catalog.hasLoaded(), false);
  assert.equal(notices.length, 0, "首次遭遇 AbortError 进入自动重试时不得误弹错误提示");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 100);

  // 触发首次自动重试：应成功拉回完整目录、同步 instancesLoaded=true 并按启用集合变化刷新侧栏
  timers[0].fn();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(callCount, 2);
  assert.equal(catalog.hasLoaded(), true);
  assert.equal(syncedHistory.length, 1);
  assert.equal(syncedHistory[0].loaded, true);
  assert.deepEqual(
    syncedHistory[0].instances.map(item => [item.id, item.enabled]),
    [
      ["codex:local", true],
      ["antigravity:local", true],
    ],
  );
  assert.equal(sidebarReloads, 1);
  assert.equal(notices.length, 0);

  // 1.5) 在途非强制刷新去重：并发两次 refresh(false) 只发出 1 次 /api/settings/environments
  let concurrentCalls = 0;
  let releaseConcurrent;
  const concurrentCatalog = runtimeMod.createInstanceCatalog(
    {
      getAuthEpoch: () => authEpoch,
      request: async () => {
        concurrentCalls += 1;
        await new Promise(resolve => {
          releaseConcurrent = resolve;
        });
        return {
          instances: [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", installed: true, ready: true, legacyDefault: false }],
          environments: [],
        };
      },
    },
    settings,
    sidebar,
    { onInstancesSynced: () => {} },
  );
  const p1 = concurrentCatalog.refresh(false);
  const p2 = concurrentCatalog.refresh(false);
  assert.equal(p1, p2, "同 authEpoch 并发非强制 refresh(false) 须复用同一在途 Promise");
  releaseConcurrent();
  await p1;
  assert.equal(concurrentCalls, 1);

  // 2) 重置场景：失败后挂起重试定时器，在触发前执行 reset() 须立即清理定时器且切换 authEpoch 后不误刷
  let secondAttemptCalls = 0;
  const failingCatalog = runtimeMod.createInstanceCatalog(
    {
      getAuthEpoch: () => authEpoch,
      request: async () => {
        secondAttemptCalls += 1;
        throw new DOMException("授权已更新", "AbortError");
      },
    },
    settings,
    sidebar,
    {
      retryDelaysMs: [100],
      setTimer: (fn, ms) => {
        const id = timers.length + 1;
        timers.push({ id, fn, ms, cancelled: false });
        return id;
      },
      clearTimer: id => {
        cleared.push(id);
        const entry = timers.find(item => item.id === id);
        if (entry) entry.cancelled = true;
      },
      onInstancesSynced: () => {},
    },
  );
  await failingCatalog.refreshOnConnect({
    sameIdentity: false,
    initialEnabledKey: "__unset__",
    onErrorNotice: msg => notices.push(msg),
  });
  const pendingTimerId = timers[timers.length - 1].id;
  authEpoch += 1;
  failingCatalog.reset();
  assert.ok(cleared.includes(pendingTimerId), "reset() 必须取消挂起的实例目录重试定时器");
  assert.equal(secondAttemptCalls, 1);
  assert.equal(notices.length, 0);
});
