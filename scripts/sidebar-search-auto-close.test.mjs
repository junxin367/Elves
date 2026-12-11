import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { readFile } from "node:fs/promises";
import {
  createSidebarSearchAutoClose,
  SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS
} from "../assets/harness/features/sidebar/search-auto-close.js";

function normalizeCapture(options) {
  return Boolean(typeof options === "object" && options !== null ? options.capture : options);
}

function createEventTarget(extra = {}) {
  const listeners = new Map();
  const children = new Set();
  const node = {
    nodeType: 1,
    ...extra,
    addEventListener(type, fn, options = false) {
      const key = `${type}:${normalizeCapture(options)}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, options = false) {
      const key = `${type}:${normalizeCapture(options)}`;
      listeners.get(key)?.delete(fn);
    },
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      for (const fn of [...(listeners.get(key) || [])]) fn(event);
    },
    appendChild(child) {
      children.add(child);
      child.parentNode = node;
      child.parentElement = node.nodeType === 1 ? node : node.parentElement || null;
      return child;
    },
    contains(target) {
      if (!target) return false;
      if (target === node) return true;
      for (const child of children) {
        if (child === target || child.contains?.(target)) return true;
      }
      return false;
    },
    closest(selector) {
      if (node.matchesSelector === selector) return node;
      return node.parentNode?.closest?.(selector) || null;
    }
  };
  return node;
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();
  return {
    get now() { return now; },
    setTimer(callback, ms) {
      const id = nextId++;
      tasks.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let ready = null;
        for (const [id, task] of tasks) {
          if (task.at <= now && (!ready || task.at < ready.task.at)) {
            ready = { id, task };
          }
        }
        if (!ready) break;
        tasks.delete(ready.id);
        ready.task.callback();
      }
    }
  };
}

function createFixture({ delayMs = SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS } = {}) {
  const clock = createFakeClock();
  const doc = createEventTarget({ activeElement: null });
  const win = createEventTarget();
  const searchControl = createEventTarget({ hidden: false, isConnected: true, matchesSelector: "#sidebar-search-control" });
  const searchInput = createEventTarget({ value: "" });
  const clearBtn = createEventTarget();
  searchControl.appendChild(searchInput);
  searchControl.appendChild(clearBtn);
  const searchToggle = createEventTarget();
  const typeFilter = createEventTarget();
  const viewToggle = createEventTarget();
  const typePopup = createEventTarget({ matchesSelector: ".sidebar-type-popup" });
  const typePopupOption = createEventTarget();
  const typePopupText = createEventTarget({ nodeType: 3, closest: undefined });
  typePopupOption.appendChild(typePopupText);
  typePopup.appendChild(typePopupOption);
  const messageNode = createEventTarget();
  const threadRow = createEventTarget();
  const composerNode = createEventTarget();

  // 模拟 ui/text-context-menu.js 的合成上下文锚点（anchor !== searchInput，但 closest 代理到 hostElement）
  let activePopup = null;
  const searchContextMenuNode = createEventTarget();
  const searchContextPasteItem = createEventTarget();
  searchContextMenuNode.appendChild(searchContextPasteItem);
  const searchContextAnchor = {
    closest: selector => searchInput.closest(selector),
    contains: () => false,
  };

  let autoCloseCount = 0;
  const isSearchRelatedPopup = () => Boolean(
    activePopup
    && (activePopup.trigger === typeFilter
      || activePopup.trigger === searchInput
      || activePopup.trigger?.closest?.("#sidebar-search-control") === searchControl)
  );
  const controller = createSidebarSearchAutoClose({
    doc,
    win,
    searchControl,
    searchInput,
    searchToggle,
    relatedContainers: [typeFilter, viewToggle],
    isRelatedPopupTarget: target => {
      const el = target?.nodeType === 1 ? target : target?.parentElement;
      return Boolean(
        el?.closest?.(".sidebar-type-popup")
        || (isSearchRelatedPopup()
          && (activePopup.node?.contains?.(target) || activePopup.submenu?.node?.contains?.(target)))
      );
    },
    hasRelatedPopupOpen: isSearchRelatedPopup,
    isOpen: () => !searchControl.hidden,
    isEmpty: () => !searchInput.value,
    onAutoClose: () => {
      autoCloseCount += 1;
      searchControl.hidden = true;
    },
    delayMs,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  return {
    clock, doc, win, searchControl, searchInput, clearBtn, searchToggle,
    typeFilter, viewToggle, typePopupOption, typePopupText, messageNode, threadRow, composerNode,
    searchContextMenuNode, searchContextPasteItem, searchContextAnchor,
    setActivePopup: value => { activePopup = value; },
    controller,
    get autoCloseCount() { return autoCloseCount; }
  };
}

test("空搜索框点击页面其他区域时延迟收起，期间回到搜索框或焦点回到搜索框可取消收起", () => {
  const f = createFixture();
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 0, pointerId: 1, isPrimary: true }, true);
  assert.equal(f.controller.hasPendingTimer(), false, "主按键按下期间暂不启动倒计时，避免拖选半途收起");
  f.clock.advance(10_000);
  assert.equal(f.autoCloseCount, 0, "拖选未松手时无论多久都不收起");

  f.doc.dispatch("pointerup", { target: f.messageNode, button: 0, pointerId: 1, isPrimary: true }, true);
  assert.equal(f.controller.hasPendingTimer(), true, "松手后启动延迟收起");
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS - 1);
  assert.equal(f.autoCloseCount, 0, "未到延迟时间不能提前收起");

  // 延迟到期前点回搜索框，取消收起
  f.doc.dispatch("pointerdown", { target: f.searchInput, button: 0, pointerId: 2, isPrimary: true }, true);
  assert.equal(f.controller.hasPendingTimer(), false);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 2);
  assert.equal(f.autoCloseCount, 0, "回到搜索框后必须取消自动收起");

  // 到期瞬间若 doc.activeElement 仍在搜索框内，同样不得收起
  f.doc.activeElement = f.searchInput;
  f.doc.dispatch("pointerdown", { target: f.threadRow, button: 0, pointerId: 3, isPrimary: true }, true);
  f.doc.dispatch("pointerup", { target: f.threadRow, button: 0, pointerId: 3, isPrimary: true }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS);
  assert.equal(f.autoCloseCount, 0, "焦点仍在搜索框内时到期不收起");

  // 焦点真正离开后等待满延迟，正常收起
  f.doc.activeElement = f.threadRow;
  f.doc.dispatch("pointerdown", { target: f.threadRow, button: 0, pointerId: 4, isPrimary: true }, true);
  f.doc.dispatch("pointerup", { target: f.threadRow, button: 0, pointerId: 4, isPrimary: true }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS);
  assert.equal(f.autoCloseCount, 1);
  assert.equal(f.searchControl.hidden, true);
});

test("空搜索框离开去正文划词复制（原生 copy、应用内 elves-copy 与右键菜单）会刷新延迟窗口", () => {
  const f = createFixture();
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 0, pointerId: 1, isPrimary: true }, true);
  f.doc.dispatch("pointerup", { target: f.messageNode, button: 0, pointerId: 1, isPrimary: true }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS - 500);
  assert.equal(f.autoCloseCount, 0);

  // 原生 Ctrl+C 复制
  f.doc.dispatch("copy", { target: f.messageNode }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS - 500);
  assert.equal(f.autoCloseCount, 0, "原生 copy 后应刷新完整延迟窗口");

  // 应用内键盘触发自定义复制按钮（走 navigator.clipboard，派发 elves-copy）
  f.doc.dispatch("elves-copy", { target: f.doc }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS - 500);
  assert.equal(f.autoCloseCount, 0, "应用内 elves-copy 后应刷新完整延迟窗口");

  // 右键菜单弹出后仍未切回，满延迟后自动收起
  f.doc.dispatch("contextmenu", { target: f.messageNode }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS - 1);
  assert.equal(f.autoCloseCount, 0);
  f.clock.advance(1);
  assert.equal(f.autoCloseCount, 1);
});

test("搜索框自身合成右键/键盘上下文菜单不触发自动收起，切外部窗口不触发收起", () => {
  const f = createFixture();
  f.setActivePopup({ trigger: f.searchContextAnchor, node: f.searchContextMenuNode, submenu: null });
  f.doc.activeElement = f.searchContextPasteItem;
  f.doc.dispatch("focusin", { target: f.searchContextPasteItem }, true);
  f.doc.dispatch("pointerdown", { target: f.searchContextPasteItem, button: 0, pointerId: 1, isPrimary: true }, true);
  f.doc.dispatch("pointerup", { target: f.searchContextPasteItem, button: 0, pointerId: 1, isPrimary: true }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 3);
  assert.equal(f.autoCloseCount, 0, "搜索框合成右键菜单内聚焦或点击不能误判为外部区域");

  // 切去外部窗口（window blur）不触发自动收起
  f.win.dispatch("blur", {}, false);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 3);
  assert.equal(f.autoCloseCount, 0, "切到外部应用/标签页不触发自动收起");

  // 迟到的 elves-copy 在焦点已回搜索框，或无焦点展开搜索框右键菜单时，不得误重启倒计时或收起
  f.setActivePopup(null);
  f.doc.activeElement = f.searchInput;
  f.doc.dispatch("elves-copy", { target: f.doc }, true);
  assert.equal(f.controller.hasPendingTimer(), false, "焦点已回搜索框时迟到 elves-copy 不得重挂定时器");

  f.doc.activeElement = f.messageNode;
  f.setActivePopup({ trigger: f.searchContextAnchor, node: f.searchContextMenuNode, submenu: null });
  f.doc.dispatch("elves-copy", { target: f.doc }, true);
  assert.equal(f.controller.hasPendingTimer(), false, "无焦点展开搜索框右键菜单时迟到 elves-copy 不得重挂定时器");
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 2);
  assert.equal(f.autoCloseCount, 0);
});

test("主按键拖出窗口松手与窗口失焦不会让拖拽态永久卡死，多指与辅助键不污染主拖拽", () => {
  const f = createFixture();
  // 1. 拖出窗口后松手再移回窗口（pointermove buttons === 0 兜底结算）
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 0, pointerId: 10, isPrimary: true }, true);
  // 期间误触第二根手指或右键，不得打断主拖拽
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 0, pointerId: 11, isPrimary: false }, true);
  f.doc.dispatch("pointerup", { target: f.messageNode, button: 0, pointerId: 11, isPrimary: false }, true);
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 2, pointerId: 10, isPrimary: true }, true);
  assert.equal(f.controller.hasPendingTimer(), false, "次指针或主拖拽期间辅助键不得提前启动计时");

  f.doc.dispatch("pointermove", { target: f.messageNode, pointerType: "mouse", pointerId: 10, buttons: 0 }, true);
  assert.equal(f.controller.hasPendingTimer(), true, "鼠标在窗口外松手移回后应自动恢复延迟计时");
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS);
  assert.equal(f.autoCloseCount, 1);

  // 2. 按住左键期间 Alt+Tab 切窗（window blur），切回后键盘 Tab 移焦不能被永久卡死
  f.searchControl.hidden = false;
  f.controller.onOpenStateChange(true);
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 0, pointerId: 20, isPrimary: true }, true);
  f.win.dispatch("blur", {}, false);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 2);
  assert.equal(f.autoCloseCount, 1, "窗口失焦复位拖拽态本身不立即触发收起");

  f.doc.activeElement = f.composerNode;
  f.doc.dispatch("focusin", { target: f.composerNode }, true);
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS);
  assert.equal(f.autoCloseCount, 2, "切回应用后焦点移出可正常延迟收起，未被拖拽态卡死");
});

test("搜索框有关键词（含纯空格）或处于输入法组词中时一律保留；组词中点正文松手前结束组词可正常延迟收起", () => {
  const f = createFixture();
  for (const val of ["proxy", "   "]) {
    f.searchInput.value = val;
    f.doc.dispatch("pointerdown", { target: f.composerNode, button: 0, pointerId: 1, isPrimary: true }, true);
    f.doc.dispatch("pointerup", { target: f.composerNode, button: 0, pointerId: 1, isPrimary: true }, true);
    f.doc.dispatch("focusin", { target: f.composerNode }, true);
    f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 3);
    assert.equal(f.autoCloseCount, 0, `输入框值为 ${JSON.stringify(val)} 时一律保留`);
    assert.equal(f.controller.closeNowIfEmpty(), false);
  }

  // 清空后进入 IME 组词状态，点正文 -> 失焦结束组词（仍为空） -> pointerup
  f.searchInput.value = "";
  f.searchInput.dispatch("compositionstart");
  f.doc.dispatch("pointerdown", { target: f.messageNode, button: 0, pointerId: 2, isPrimary: true }, true);
  f.searchInput.dispatch("compositionend");
  f.doc.dispatch("pointerup", { target: f.messageNode, button: 0, pointerId: 2, isPrimary: true }, true);
  assert.equal(f.controller.hasPendingTimer(), true, "组词在 pointerdown-pointerup 间结束且为空时须启动延迟收起");
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS);
  assert.equal(f.autoCloseCount, 1);
});

test("点击搜索配套按钮（实例筛选/弹层文本节点、视图切换、清除按钮、放大镜）不会触发自动收起", () => {
  const f = createFixture();
  for (const target of [f.typeFilter, f.typePopupOption, f.typePopupText, f.viewToggle, f.clearBtn, f.searchToggle]) {
    f.doc.dispatch("pointerdown", { target, button: 0, pointerId: 1, isPrimary: true }, true);
    f.doc.dispatch("pointerup", { target, button: 0, pointerId: 1, isPrimary: true }, true);
    f.doc.dispatch("focusin", { target }, true);
    f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 2);
    assert.equal(f.autoCloseCount, 0, "搜索配套交互不能误关搜索框");
  }
});

test("侧栏隐藏或主导航切离会话页时，空搜索框立即收起；卸载 dispose 后不再触发", () => {
  const f = createFixture();
  assert.equal(f.controller.closeNowIfEmpty(), true);
  assert.equal(f.autoCloseCount, 1);
  assert.equal(f.searchControl.hidden, true);

  // 重新打开后安排延迟，再调用 dispose 应彻底取消
  f.searchControl.hidden = false;
  f.controller.onOpenStateChange(true);
  f.doc.dispatch("focusin", { target: f.composerNode }, true);
  assert.equal(f.controller.hasPendingTimer(), true);
  f.controller.dispose();
  f.clock.advance(SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS * 2);
  assert.equal(f.autoCloseCount, 1, "dispose 后旧定时器不得继续触发");
});

test("shell.js 与 clipboard.js 接线契约完整", async () => {
  const shellSrc = await readFile(new URL("../assets/harness/features/shell.js", import.meta.url), "utf8");
  const clipboardSrc = await readFile(new URL("../assets/harness/ui/clipboard.js", import.meta.url), "utf8");
  assert.match(shellSrc, /createSidebarSearchAutoClose\(/, "shell.js 必须接入 createSidebarSearchAutoClose");
  assert.match(shellSrc, /activePopup\.trigger\?\.closest\?\.\("#sidebar-search-control"\)\s*===\s*searchControl/,
    "shell.js 必须识别经 text-context-menu 合成锚点打开的搜索框右键菜单");
  assert.match(shellSrc, /onAutoClose:\s*\(\)\s*=>\s*setSidebarSearchOpen\(false,\s*\{\s*restoreFocus:\s*false,\s*closePopups:\s*false\s*\}\)/,
    "自动收起不得抢回焦点或误关刚点开的弹出菜单");
  assert.match(shellSrc, /searchControl\.onkeydown\s*=/,
    "Escape 监听须挂在 searchControl 以同时覆盖输入框与清除按钮");
  assert.match(shellSrc, /if\s*\(mobileOverlay\s*\|\|\s*!open\)\s*onSidebarHidden\?\.\(\);/,
    "侧栏收起、抽屉关闭或全屏覆盖时须即时收起空搜索框");
  assert.match(shellSrc, /if\s*\(visible\s*===\s*false\)\s*\{\s*sidebarSearchAutoClose\.closeNowIfEmpty\(\);/,
    "主导航切离会话页时须即时收起空搜索框");
  assert.match(shellSrc, /onSidebarLayoutDispose\?\.\(\);/,
    "shell 清理时须同步 dispose 搜索自动收起监听器");
  const logoutBody = shellSrc.match(/const logout = async \(\) => \{[\s\S]*?\n  \};/)?.[0] || "";
  assert.doesNotMatch(logoutBody, /sidebarSearchAutoClose|setSidebarSearchOpen/,
    "退出流程不需要单独处理搜索框收起");
  assert.match(shellSrc, /hasRelatedPopupOpen:\s*isSearchRelatedPopup/,
    "shell.js 须同步提供搜索相关弹层展开状态，防止无焦点右键菜单期间被迟到事件或到期回调收起");
  assert.match(clipboardSrc, /new EventCtor\("elves-copy"\)/,
    "ui/clipboard.js 复制成功后须派发 elves-copy 以便刷新空搜索框延迟收起窗口");
});
