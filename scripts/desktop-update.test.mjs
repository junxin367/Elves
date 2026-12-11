import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";

import {
  UPDATE_RING_CIRCUMFERENCE,
  computeRingDashOffset,
  formatDesktopUpdateBadge,
  formatDesktopUpdateTooltip,
  formatDesktopUpdateVersionLabel,
  formatDownloadProgressDetail,
  isSameVersionPatchUpdate,
  mountDesktopUpdateControl,
  shouldShowDesktopUpdateButton,
} from "../assets/harness/features/desktop-update.js";

function createDomEnv() {
  class MiniNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = {};
      this.className = "";
      this.textContent = "";
      this.hidden = false;
      this.id = "";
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
    prepend(node) {
      if (!node) return;
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
    insertBefore(node, ref) {
      if (!node) return;
      if (node.parentElement) node.remove();
      const idx = this.children.indexOf(ref);
      node.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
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
      if (name === "class") this.className = String(value);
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
      const event = { target: this, ...extra };
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    }
    getBoundingClientRect() {
      return { left: 8, top: 600, right: 44, bottom: 636, width: 36, height: 36 };
    }
    querySelectorAll(cls) {
      const target = cls.startsWith(".") ? cls.slice(1) : cls;
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          const classes = String(child.className || "").split(/\s+/);
          if (classes.includes(target) || child.tagName.toLowerCase() === target) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(cls) {
      return this.querySelectorAll(cls)[0] || null;
    }
  }

  const body = new MiniNode("body");
  const documentElement = new MiniNode("html");
  documentElement.dataset.inputModality = "keyboard";
  const winListeners = new Map();
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) || [])]) fn(event);
    },
  };
  const doc = {
    body,
    documentElement,
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = win;
  return {
    body,
    documentElement,
    win,
    createEl: tag => new MiniNode(tag),
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    },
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

  assert.match(
    formatDesktopUpdateTooltip({ status: "ready", latestVersion: "0.2.0" }),
    /点击直接安装/,
  );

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
  assert.match(
    formatDesktopUpdateTooltip({ ...patchSnap, status: "ready" }),
    /v0\.1\.3 \(build 2\) 补丁安装包已下载/,
  );
  assert.match(
    formatDesktopUpdateTooltip({ status: "idle", currentVersion: "0.1.3", currentBuild: 2 }),
    /Elves v0\.1\.3 \(build 2\)（已是最新）/,
  );
  // 跨更高版本（即使 build > 1）仍显示版本号角标
  assert.equal(
    formatDesktopUpdateBadge({ currentVersion: "0.1.2", currentBuild: 1, latestVersion: "0.1.3", latestBuild: 2 }),
    "0.1.3",
  );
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
    restoreEnv(env);
  }
});

function restoreEnv(env) {
  env.restore();
}

test("迟到的初始 getUpdateState 不覆盖已先到的实时事件，且按 stateSeq 忽略乱序旧帧", async () => {
  const env = createDomEnv();
  try {
    const settingsArea = env.createEl("div");
    const settingsBtn = env.createEl("button");
    settingsArea.append(settingsBtn);
    env.body.append(settingsArea);

    let resolveInitial;
    const bridge = {
      getUpdateState: () => new Promise(resolve => { resolveInitial = resolve; }),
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
