import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const {
  LAYOUT_MOTION_FREEZE_CLASS,
  LAYOUT_MOTION_FROZEN_ATTR,
  LAYOUT_MOTION_VISIBLE_CLASS,
  alignCenterReadingAnchor,
  captureCenterReadingAnchor,
  computeCenterlineOuterEdgeLayout,
  consumeStagedLayoutMotionTarget,
  createOffscreenFreezeController,
  findVisibleItemRange,
  isElementOffscreenFrozen,
  resolveMainTranscriptElements,
  stageNextLayoutMotionTarget,
} = await importWorkspaceModule("apps/elves-workspace/src/engines/panel/offscreenFreeze.ts");

const { createPanelPushController } = await importWorkspaceModule("apps/elves-workspace/src/engines/panel/panelPushController.ts");
const { createPanelMotionAnchorOrchestrator } = await importWorkspaceModule("apps/elves-workspace/src/engines/panel/panelMotionAnchorOrchestrator.ts");
const { createScrollAnchorController } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");

function createFakeElement({ tagName = "DIV", top = 0, bottom = 100, left = 0, width = 950, attrs = {}, classes = [] } = {}) {
  const classSet = new Set(classes);
  const attrMap = new Map(Object.entries(attrs));
  const styleProps = new Map();
  const children = [];
  const el = {
    tagName,
    nodeType: 1,
    isConnected: true,
    parentElement: null,
    children,
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 600,
    clientWidth: width,
    style: {
      containIntrinsicBlockSize: "",
      setProperty(k, v) {
        styleProps.set(k, String(v));
      },
      removeProperty(k) {
        styleProps.delete(k);
      },
      getPropertyValue(k) {
        return styleProps.get(k) ?? "";
      },
    },
    classList: {
      add(...names) {
        for (const n of names) classSet.add(n);
      },
      remove(...names) {
        for (const n of names) classSet.delete(n);
      },
      contains(name) {
        return classSet.has(name);
      },
      toArray() {
        return [...classSet];
      },
    },
    hasAttribute(name) {
      return attrMap.has(name);
    },
    getAttribute(name) {
      return attrMap.get(name) ?? null;
    },
    setAttribute(name, value) {
      attrMap.set(name, String(value));
    },
    removeAttribute(name) {
      attrMap.delete(name);
    },
    appendChild(child) {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    },
    getBoundingClientRect() {
      return {
        top,
        bottom,
        left,
        right: left + width,
        width,
        height: Math.max(0, bottom - top),
      };
    },
    querySelectorAll() {
      return [];
    },
    querySelector(selector) {
      if (selector === '#messages [role="log"]' || selector === ".conversation-messages-scroller--main") {
        return el._scrollEl ?? null;
      }
      if (selector === '[data-role="virtual-transcript-list"]') {
        return el._listEl ?? null;
      }
      return null;
    },
  };
  // 让 instanceof HTMLElement 兼容纯 Node mock 环境
  return el;
}

test("OPT-025 测试 1：中线 + 对称外边线统一公式在 1920/1440/1366/1280/1024 及独立会话窗下严格可逆且 0 误差", () => {
  // 1a. 1920px 宽屏：restCenter = 1920/2 - 52 - 280 = 628，outerEdgeX = 1256，对应触发移动的标签宽 = 1588 - 1256 = 332px
  const rest1920 = computeCenterlineOuterEdgeLayout({ viewportWidth: 1920, readerWidth: 0 });
  assert.equal(rest1920.restCenter, 628);
  assert.equal(rest1920.outerEdgeX, 1256);
  assert.equal(rest1920.paddingStart, 153);
  assert.equal(rest1920.contentWidth, 950);
  assert.equal(rest1920.phase, "pinned-rest");
  // 验证全局整窗居中：52 + 280 + 153 + 475 = 960 = 1920 / 2
  assert.equal(52 + 280 + rest1920.paddingStart + rest1920.contentWidth / 2, 960);

  // 1b. 未触碰对称外边线（标签宽 0 -> 332px）：主会话左缘纹丝不动（0.00px 偏移）、宽度恒为 950px
  for (const w of [0, 100, 220, 332]) {
    const lay = computeCenterlineOuterEdgeLayout({ viewportWidth: 1920, readerWidth: w });
    assert.equal(lay.paddingStart, rest1920.paddingStart, `标签宽 ${w}px 未触碰外边线时主会话必须纹丝不动`);
    assert.equal(lay.contentWidth, 950, `标签宽 ${w}px 时正文宽度必须保持 950px`);
    assert.equal(lay.phase, "pinned-rest");
    assert.equal(lay.scrollToBottomLeftPx, lay.paddingStart + lay.contentWidth / 2, "回到底部按钮必须与内容中轴共线");
  }

  // 1c. 越过对称外边线但未达最小边距（332px < W <= 590px）：剩余主列内严格对称居中（paddingStart === paddingEnd），宽仍 950px
  for (const w of [400, 480, 560, 590]) {
    const lay = computeCenterlineOuterEdgeLayout({ viewportWidth: 1920, readerWidth: w });
    assert.equal(Math.abs(lay.paddingStart - lay.paddingEnd), 0, `标签宽 ${w}px 居中段左右留白差值必须为 0`);
    assert.equal(lay.contentWidth, 950, `标签宽 ${w}px 居中段正文宽必须保持 950px`);
    assert.equal(lay.phase, "centered-shift");
    assert.equal(lay.scrollToBottomLeftPx, lay.columnWidth / 2);
  }

  // 1d. 最小边距收窄段（W > 590px，如 720px / 880px）：左右边距锁 24px，内容宽 = colW - 48
  for (const w of [720, 880]) {
    const lay = computeCenterlineOuterEdgeLayout({ viewportWidth: 1920, readerWidth: w });
    assert.equal(lay.paddingStart, 24);
    assert.equal(lay.paddingEnd, 24);
    assert.equal(lay.contentWidth, lay.columnWidth - 48);
    assert.equal(lay.phase, "shrinking");
    assert.equal(lay.scrollToBottomLeftPx, lay.columnWidth / 2);
  }

  // 1e. 展开 -> 收起 100% 镜像可逆（同宽度采样结果逐字段严格全等）
  const forwardSamples = [0, 160, 332, 480, 590, 720, 880];
  const backwardSamples = [...forwardSamples].reverse();
  const forwardMap = new Map(forwardSamples.map(w => [w, computeCenterlineOuterEdgeLayout({ viewportWidth: 1920, readerWidth: w })]));
  for (const w of backwardSamples) {
    assert.deepEqual(computeCenterlineOuterEdgeLayout({ viewportWidth: 1920, readerWidth: w }), forwardMap.get(w));
  }

  // 1f. 1366px 经典基线校验（主导航 52 + 侧栏 280 -> 左 24 / 右 60 / 正文 950）
  const base1366 = computeCenterlineOuterEdgeLayout({ viewportWidth: 1366, readerWidth: 0 });
  assert.equal(base1366.paddingStart, 24);
  assert.equal(base1366.paddingEnd, 60);
  assert.equal(base1366.contentWidth, 950);

  // 1g. 1440px / 1280px / 1024px 侧栏收起与独立会话窗口（mainNavWidth=0, sidebarWidth=0）平滑退化
  for (const vw of [1440, 1280, 1024]) {
    const standaloneClosed = computeCenterlineOuterEdgeLayout({ viewportWidth: vw, mainNavWidth: 0, sidebarWidth: 0, readerWidth: 0 });
    assert.equal(Math.abs(standaloneClosed.paddingStart - standaloneClosed.paddingEnd), 0, `独立会话窗 ${vw}px 未开标签时须居中对称`);
    const standaloneOpen = computeCenterlineOuterEdgeLayout({ viewportWidth: vw, mainNavWidth: 0, sidebarWidth: 0, readerWidth: 480 });
    assert.equal(Math.abs(standaloneOpen.paddingStart - standaloneOpen.paddingEnd), 0, `独立会话窗 ${vw}px 开标签后须连续对称`);
  }
});

test("OPT-025 测试 2：O(log N) 二分可见集查找（500 项列表步数 <= 10）与离屏严格冻结/解冻幂等清理", () => {
  // 2a. 500 张 200px 卡片，视口位于 [25000, 25800]（第 125~128 张）
  const virtualCards = Array.from({ length: 500 }, (_, i) => ({ top: i * 200, bottom: (i + 1) * 200 }));
  const range = findVisibleItemRange(virtualCards, card => card, 25000, 25800, { bufferPx: 40, pad: 3 });
  assert.ok(range.binarySteps <= 10, `500 项二分查找步数应 <= 10，实测 ${range.binarySteps}`);
  assert.equal(range.first, 121);
  assert.equal(range.last, 133);
  assert.ok(range.last - range.first + 1 <= 14, "屏内 + ±3 缓冲活跃卡片数应严格受控在 ~10~14 张内");

  // 2b. 离屏冻结控制器只冻结消息项（data-index / .message-turn-item），不误伤哨兵节点，解冻后 0 残留
  const prevHtmlElement = globalThis.HTMLElement;
  globalThis.HTMLElement = Object;
  try {
    const scrollEl = createFakeElement({ top: 1000, bottom: 1600, width: 950 });
    const listEl = createFakeElement({ top: 0, bottom: 20000, width: 950 });
    const sentinel = createFakeElement({ top: 0, bottom: 20, attrs: { "data-role": "top-sentinel" } });
    const topSpacer = createFakeElement({ top: 0, bottom: 40, attrs: { "data-role": "transcript-spacer", "data-edge": "top" } });
    listEl.appendChild(sentinel);
    listEl.appendChild(topSpacer);

    const cards = [];
    for (let i = 0; i < 60; i += 1) {
      const card = createFakeElement({
        top: i * 100.5,
        bottom: (i + 1) * 100.5,
        attrs: { "data-index": String(i) },
        classes: ["message-turn-item"],
      });
      listEl.appendChild(card);
      cards.push(card);
    }

    const freezer = createOffscreenFreezeController();
    const anchorCard = cards[0];
    const stats = freezer.freeze(listEl, scrollEl, { anchorEl: anchorCard, pad: 3 });

    assert.equal(freezer.isFrozen(), true);
    assert.equal(listEl.classList.contains(LAYOUT_MOTION_FREEZE_CLASS), true);
    assert.equal(stats.totalCount, 60);
    assert.ok(stats.frozenCount >= 40, `应冻结绝大多数离屏消息项，实测 frozen=${stats.frozenCount}`);
    assert.equal(sentinel.classList.contains(LAYOUT_MOTION_VISIBLE_CLASS), false, "非消息哨兵节点不应被误标记");
    assert.equal(topSpacer.hasAttribute(LAYOUT_MOTION_FROZEN_ATTR), false, "上下占位块不得被离屏冻结");
    assert.equal(anchorCard.classList.contains(LAYOUT_MOTION_VISIBLE_CLASS), true, "阅读锚点所在消息项必须保持可见保护");
    assert.equal(cards[12].classList.contains(LAYOUT_MOTION_VISIBLE_CLASS), true, "视口中心项必须保持 visible");
    assert.equal(cards[55].classList.contains(LAYOUT_MOTION_VISIBLE_CLASS), false, "远端离屏项必须进入冻结集合");
    // 补充 Bug 3 + UI-021 A4 长期回归：离屏冻结项按实测浮点高度直接锁高（不再取整）并标记 frozen 属性
    assert.equal(cards[55].getAttribute(LAYOUT_MOTION_FROZEN_ATTR), "true");
    assert.equal(cards[55].style.containIntrinsicBlockSize, "100.5px");
    assert.equal(isElementOffscreenFrozen(cards[55]), true);
    assert.equal(isElementOffscreenFrozen(cards[12]), false);

    // 模拟冻结期间虚拟列表新挂载一项并自动补标 visible，解冻必须一并清空（0 残留）
    const lateMounted = createFakeElement({
      top: 1250,
      bottom: 1350,
      attrs: { "data-index": "60" },
      classes: ["message-turn-item", LAYOUT_MOTION_VISIBLE_CLASS],
    });
    listEl.appendChild(lateMounted);

    // 快速连续打断再次 freeze，再 unfreeze 必须 0 残留
    freezer.freeze(listEl, scrollEl, { pad: 2 });
    freezer.unfreeze();
    assert.equal(freezer.isFrozen(), false);
    assert.equal(listEl.classList.contains(LAYOUT_MOTION_FREEZE_CLASS), false);
    assert.equal(lateMounted.classList.contains(LAYOUT_MOTION_VISIBLE_CLASS), false, "解冻后新挂载项也不得残留 layout-motion-visible");
    for (const card of cards) {
      assert.equal(card.classList.contains(LAYOUT_MOTION_VISIBLE_CLASS), false, "解冻后不得残留 layout-motion-visible 类");
      assert.equal(card.hasAttribute(LAYOUT_MOTION_FROZEN_ATTR), false, "解冻后不得残留 data-layout-motion-frozen 属性");
      assert.equal(card.style.containIntrinsicBlockSize, "", "解冻后必须清空 containIntrinsicBlockSize");
    }
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
  }
});

test("OPT-025 测试 3：视口正中心阅读锚定（贴顶锁 0、贴底吸底、中段块纵比回写、扣减停靠留白）与 panelPushController 订阅同步", async () => {
  const prevHtmlElement = globalThis.HTMLElement;
  globalThis.HTMLElement = Object;
  try {
    const scrollAnchor = createScrollAnchorController({ initialAutoFollow: false });
    const scrollEl = createFakeElement({ top: 0, bottom: 600, width: 950 });
    const listEl = createFakeElement({ top: 0, bottom: 3000, width: 950 });

    // 3a. 贴顶锁 0（scrollTop <= 2px）
    scrollEl.scrollTop = 1.5;
    const topAnchor = captureCenterReadingAnchor(scrollEl, listEl, { isAutoFollowing: false });
    assert.equal(topAnchor?.mode, "top");
    scrollEl.scrollTop = 40;
    alignCenterReadingAnchor(scrollEl, topAnchor, scrollAnchor);
    assert.equal(scrollEl.scrollTop, 0);

    // 3b. 贴底自动跟随（距底 <= 4px 或 autoFollow）
    scrollEl.scrollHeight = 2600;
    scrollEl.clientHeight = 600;
    scrollEl.scrollTop = 1998;
    const bottomAnchor = captureCenterReadingAnchor(scrollEl, listEl, { isAutoFollowing: true });
    assert.equal(bottomAnchor?.mode, "bottom");
    scrollEl.scrollHeight = 2900; // 宽度缩窄导致折行增高 300px
    alignCenterReadingAnchor(scrollEl, bottomAnchor, scrollAnchor);
    assert.equal(scrollEl.scrollTop, 2300);

    // 3c. 中段块级纵比锚定（宽度变化后子块在文档流下移 180px，scrollTop 经 2-pass 精准补偿 +180px 并收敛）
    let cardDocTop = 1000;
    scrollEl.scrollTop = 800;
    const midCard = {
      ...createFakeElement({ top: 200, bottom: 400, attrs: { "data-index": "5" }, classes: ["message-turn-item"] }),
      getBoundingClientRect() {
        const visualTop = cardDocTop - scrollEl.scrollTop;
        return { top: visualTop, bottom: visualTop + 200, left: 0, right: 950, width: 950, height: 200 };
      },
    };
    listEl.appendChild(midCard);
    const blockAnchor = captureCenterReadingAnchor(scrollEl, listEl, { isAutoFollowing: false });
    assert.equal(blockAnchor?.mode, "block");
    assert.equal(blockAnchor?.ratio, 0.5);

    // 模拟重排导致目标块在文档中下移 180px（视口中表现为下移 180px）
    cardDocTop = 1180;
    const prevTop = scrollEl.scrollTop;
    alignCenterReadingAnchor(scrollEl, blockAnchor, scrollAnchor);
    assert.equal(scrollEl.scrollTop, prevTop + 180);

    // 3c-reserve（OPT-042 5.2）：存在停靠留白 160px 时，可视区中心由 300px 上移至 (600-160)/2 = 220px，捕获与对齐均须扣掉留白
    const { writeDockReservePx } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/dockReserve.ts");
    const reserveScrollEl = createFakeElement({ top: 0, bottom: 600, width: 950 });
    reserveScrollEl.scrollHeight = 2900;
    reserveScrollEl.clientHeight = 600;
    reserveScrollEl.scrollTop = 800;
    writeDockReservePx(reserveScrollEl, 160);
    const reserveListEl = createFakeElement({ top: 0, bottom: 2900, width: 950 });
    let upperDocTop = 920; // visual [120, 280]，覆盖扣留白后的中心 y=220（ratio = 100/160 = 0.625）
    const upperCard = {
      ...createFakeElement({ top: 120, bottom: 280, attrs: { "data-index": "4" }, classes: ["message-turn-item"] }),
      getBoundingClientRect() {
        const visualTop = upperDocTop - reserveScrollEl.scrollTop;
        return { top: visualTop, bottom: visualTop + 160, left: 0, right: 950, width: 950, height: 160 };
      },
    };
    const lowerCard = {
      ...createFakeElement({ top: 280, bottom: 480, attrs: { "data-index": "5" }, classes: ["message-turn-item"] }),
      getBoundingClientRect() {
        const visualTop = 1080 - reserveScrollEl.scrollTop;
        return { top: visualTop, bottom: visualTop + 200, left: 0, right: 950, width: 950, height: 200 };
      },
    };
    reserveListEl.appendChild(upperCard);
    reserveListEl.appendChild(lowerCard);
    const reserveAnchor = captureCenterReadingAnchor(reserveScrollEl, reserveListEl, { isAutoFollowing: false });
    assert.equal(reserveAnchor?.mode, "block");
    assert.equal(reserveAnchor?.el, upperCard, "扣掉 160px 留白后，中心参照行应命中 y=220 处的 upperCard 而非 y=300 处的 lowerCard");
    assert.equal(reserveAnchor?.ratio, 0.625);
    upperDocTop += 140;
    alignCenterReadingAnchor(reserveScrollEl, reserveAnchor, scrollAnchor);
    assert.equal(reserveScrollEl.scrollTop, 940, "alignCenterReadingAnchor 对齐时同样必须扣掉留白并精准补偿 +140px");
    writeDockReservePx(reserveScrollEl, 0);

    // 3d. resolveMainTranscriptElements 优先命中真实滚动容器而非外层 #messages 外壳
    const root = createFakeElement();
    root._scrollEl = scrollEl;
    scrollEl._listEl = listEl;
    const resolved = resolveMainTranscriptElements(root);
    assert.equal(resolved.scrollEl, scrollEl);
    assert.equal(resolved.listEl, listEl);

    // 3e. createPanelMotionAnchorOrchestrator 通过 scrollAnchor.layoutMotion 按 W2 顺序锁定与解锁，无 rAF 与自定义事件派发
    const callOrder = [];
    const addedEvents = [];
    scrollEl.addEventListener = (type, fn) => addedEvents.push({ type, fn });
    scrollEl.removeEventListener = () => {};
    scrollAnchor.layoutMotion = {
      beginLayoutMotion: () => {
        callOrder.push("begin");
        return { anchorEl: midCard };
      },
      alignLayoutMotion: () => callOrder.push("align"),
      endLayoutMotion: () => callOrder.push("end"),
      cancelLayoutMotion: () => callOrder.push("cancel"),
    };
    const orchestrator = createPanelMotionAnchorOrchestrator({
      workspaceStageRef: { current: root },
      conversationScrollAnchorRef: { current: scrollAnchor },
    });
    orchestrator.onLockAnchor(1);
    assert.deepEqual(callOrder, ["begin", "align"]);
    assert.equal(listEl.classList.contains(LAYOUT_MOTION_FREEZE_CLASS), true);
    assert.deepEqual(
      addedEvents.map(e => e.type),
      ["wheel", "pointerdown"],
    );
    orchestrator.onUnlockAnchor(1);
    assert.deepEqual(callOrder, ["begin", "align", "end"]);
    assert.equal(listEl.classList.contains(LAYOUT_MOTION_FREEZE_CLASS), false);
    orchestrator.dispose();
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
  }

  // 3e. panelPushController subscribe 订阅与取消订阅同步验证
  const ctrl = createPanelPushController({ initialLeftOpen: true, initialRightOpen: false });
  const observed = [];
  const unsubscribe = ctrl.subscribe(state => observed.push({ left: state.left.phase, right: state.right.phase }));
  const enterSnap = ctrl.transition({ side: "right", open: true, reason: "toggle", twoPhase: true });
  ctrl.commitTransitionFrame("right", enterSnap.anchorToken);
  ctrl.completeTransition("right", enterSnap.anchorToken);
  unsubscribe();
  ctrl.transition({ side: "left", open: false, reason: "toggle" });

  assert.equal(observed.length, 3);
  assert.equal(observed[0].right, "entering");
  assert.equal(observed[2].right, "idle-open");
});

test("OPT-025 测试 4：PostCSS 样式契约与组件架构守卫（零 !important、@property 真宽轨道、移除旧硬切与离流覆盖、唯一共享图标）", () => {
  const sheet = loadHarnessCss();
  const appSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  const readerSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8");
  const sidebarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");

  // 1. 经 PostCSS 解析后的样式表必须包含 @property 轨道声明
  const propNames = new Set(sheet._properties.map(p => p.name));
  assert.ok(propNames.has("--workspace-reader-track"), "必须声明 @property --workspace-reader-track");
  assert.ok(propNames.has("--sidebar-layout-width"), "必须声明 @property --sidebar-layout-width");

  // 2. 统一中线 + 对称外边线纯 CSS 公式存在，且彻底移除旧 .workspace.workspace-reader-open .conversation 硬切跳变
  const convDecls = sheet.getDeclarations(".workspace .conversation");
  assert.ok(convDecls.has("--content-rest-center"), "必须定义 --content-rest-center");
  assert.match(convDecls.get("--content-center") ?? "", /min\(\s*var\(--content-rest-center\)\s*,\s*50%\s*\)/);
  assert.equal(
    sheet.findRules(".workspace.workspace-reader-open .conversation", { exact: true }).length,
    0,
    "严禁保留旧的 .workspace.workspace-reader-open .conversation 强切居中规则",
  );

  // 3. OPT-025 离屏冻结与过渡期右上角固定阅读器开关规则严格零 !important；左侧栏开关已按用户要求（2026-12-18 13:04）对齐原基线主会话顶栏 #open-sidebar，不再渲染 sidebar-toggle-floater
  const freezeEntries = sheet.getDeclarationEntries(".layout-motion-freeze-offscreen > .message-turn-item:not(.layout-motion-visible)");
  assert.ok(freezeEntries.some(e => e.prop === "content-visibility" && e.value === "hidden" && e.important === false));
  const visibleEntries = sheet.getDeclarationEntries(".layout-motion-freeze-offscreen > .layout-motion-visible");
  assert.ok(visibleEntries.some(e => e.prop === "content-visibility" && e.value === "visible" && e.important === false));
  assert.equal(
    sheet.findRules(".workspace.workspace-desktop-grid .sidebar-toggle-floater", { exact: true }).length,
    0,
    "左侧会话列表触发按钮已按原基线对齐至主会话顶栏 #open-sidebar，不得残留 sidebar-toggle-floater 规则",
  );
  const pinnedEntries = sheet.getDeclarationEntries(".workspace.workspace-desktop-grid .workspace-reader-toggle-pinned");
  assert.ok(pinnedEntries.some(e => e.prop === "position" && e.value === "absolute" && e.important === false));

  // 4. WorkspaceReader 必须留在文档流内（彻底移除旧离流收起叠层）
  assert.doesNotMatch(readerSource, /absolute inset-y-0 right-0 z-\[12\]/, "OPT-025 严禁保留旧离流收起覆盖定位");
  assert.match(readerSource, /desktopGridManaged/);
  assert.match(readerSource, /data-role="workspace-reader-inner"/);

  // 5. WorkspaceApp 接入三列网格、推栏锚定协调器、主会话顶栏 #open-sidebar 基线开关与过渡期右上角固定阅读器开关
  const orchestratorSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/panel/panelMotionAnchorOrchestrator.ts"), "utf8");
  const executorSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/transcriptAnchorExecutor.ts"), "utf8");
  assert.match(appSource, /workspace-desktop-grid/);
  assert.match(appSource, /createPanelMotionAnchorOrchestrator/);
  assert.match(orchestratorSource, /createOffscreenFreezeController/);
  assert.match(executorSource, /captureCenterReadingAnchor/);
  assert.match(executorSource, /alignCenterReadingAnchor/);
  assert.doesNotMatch(appSource, /data-slot="sidebar-toggle-floater"/);
  assert.match(appSource, /id="open-sidebar"/);
  assert.match(appSource, /const showHeaderSidebarButton = !navigation\.isSessionWindow;/);
  const bridgeSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceReaderStageBridge.tsx"), "utf8");
  assert.match(appSource, /ConnectedPinnedReaderToggle/);
  assert.match(bridgeSource, /data-slot="workspace-reader-toggle-pinned"/);
  assert.match(appSource, /propertyName === "--workspace-reader-track"/);
  assert.match(appSource, /propertyName === "--sidebar-layout-width"/);

  // 6. WorkspaceSidebar 接入内层锁宽容器，顶栏右侧按原基线仅保留三图标组（不预留 sidebar-toggle-slot）
  assert.doesNotMatch(sidebarSource, /data-slot="sidebar-toggle-slot"/);
  assert.match(sidebarSource, /data-role="workspace-sidebar-inner"/);
});

test('UI-050: MessageChannel 单槽推栏目标登记生命周期（跨微任务存活、消费即清、下一宏任务首拍自清、旧代次防串清）与 { mode: "target" } 2-pass 对齐', async () => {
  const prevHtmlElement = globalThis.HTMLElement;
  globalThis.HTMLElement = Object;
  try {
    const scrollAnchor = createScrollAnchorController({ initialAutoFollow: true });
    const scrollEl = createFakeElement({ top: 40, bottom: 640, width: 950 });
    scrollEl.scrollHeight = 2400;
    scrollEl.clientHeight = 600;
    scrollEl.scrollTop = 600;
    const listEl = createFakeElement({ top: 40, bottom: 2440, width: 950 });
    const msgRow = createFakeElement({ top: 180, bottom: 380, attrs: { "data-index": "3", "data-row-id": "row-chip" }, classes: ["message-turn-item"] });
    let chipDocTop = 820; // 初始视口 top = 40 + (820 - 600) = 260，viewportOffsetY = 220
    const chipEl = Object.assign(createFakeElement({ tagName: "A", top: 260, bottom: 282, width: 264, classes: ["message-file-reference"] }), {
      getClientRects: () => {
        const y = 40 + chipDocTop - scrollEl.scrollTop;
        return [{ top: y, bottom: y + 22, left: 24, right: 288, width: 264, height: 22 }];
      },
      getBoundingClientRect() {
        return this.getClientRects()[0];
      },
    });
    msgRow.appendChild(chipEl);
    listEl.appendChild(msgRow);

    // 1) 跨微任务存活（模拟 React 19 useSyncExternalStore 微任务 commit 延迟）、非归属列表先查不误吞（F5）+ 归属列表消费即清
    stageNextLayoutMotionTarget(chipEl);
    await Promise.resolve();
    await Promise.resolve();
    const otherListEl = createFakeElement({ top: 40, bottom: 1200, width: 480 });
    assert.equal(consumeStagedLayoutMotionTarget(scrollEl, otherListEl), null, "UI-050(F5): 非目标所属列表先调用时不得误吞单槽");
    const consumed = consumeStagedLayoutMotionTarget(scrollEl, listEl);
    assert.equal(consumed?.mode, "target", "UI-050: 跨微任务后消费单槽目标必须命中 { mode: 'target' }");
    assert.equal(consumed?.el, chipEl);
    assert.equal(consumed?.viewportOffsetY, 220);
    assert.equal(consumed?.msgEl, msgRow);
    assert.equal(consumeStagedLayoutMotionTarget(scrollEl, listEl), null, "UI-050: 单槽目标消费后必须立即清零");

    // 2) 面板已展开未触发消费时，等待 MessageChannel 下一宏任务首拍后自动清零零残留
    stageNextLayoutMotionTarget(chipEl);
    await new Promise(resolve => {
      const probeCh = new MessageChannel();
      probeCh.port1.onmessage = () => {
        probeCh.port1.close();
        probeCh.port2.close();
        resolve();
      };
      probeCh.port2.postMessage(0);
    });
    assert.equal(consumeStagedLayoutMotionTarget(scrollEl, listEl), null, "UI-050: 未消费目标必须在下一宏任务首拍自动清零");

    // 3) 连续登记新目标仅保留最新代次，旧代次 onmessage 绝不误清最新代次
    const prevMessageChannel = globalThis.MessageChannel;
    const postedGens = [];
    let portHandler = null;
    globalThis.MessageChannel = class ControlledMessageChannel {
      constructor() {
        this.port1 = {
          set onmessage(fn) {
            portHandler = fn;
          },
          get onmessage() {
            return portHandler;
          },
        };
        this.port2 = {
          postMessage(data) {
            postedGens.push(data);
          },
        };
      }
    };
    try {
      const chipOther = {
        ...createFakeElement({ tagName: "A", top: 310, bottom: 332, width: 180, classes: ["message-file-reference"] }),
        getClientRects: () => [{ top: 310, bottom: 332, left: 24, right: 204, width: 180, height: 22 }],
      };
      msgRow.appendChild(chipOther);
      stageNextLayoutMotionTarget(chipEl);
      stageNextLayoutMotionTarget(chipOther);
      assert.equal(postedGens.length, 2);
      // 先触发旧代次 onmessage：不得清空最新登记的 chipOther
      portHandler?.({ data: postedGens[0] });
      const latestHit = consumeStagedLayoutMotionTarget(scrollEl, listEl);
      assert.equal(latestHit?.mode, "target");
      assert.equal(latestHit?.el, chipOther, "UI-050: 旧代次 MessageChannel 回调不得误清最新登记目标");
    } finally {
      globalThis.MessageChannel = prevMessageChannel;
    }

    // 4) 推栏折行导致芯片上方内容增高 +70px 时，alignCenterReadingAnchor 执行 2-pass 夹紧写入 [0, maxScrollTop]，误差 <= 0.5px
    chipDocTop = 890; // +70px
    scrollEl.scrollHeight = 2620;
    alignCenterReadingAnchor(scrollEl, consumed, scrollAnchor);
    const settledChipTop = chipEl.getClientRects()[0].top - 40;
    assert.ok(
      Math.abs(settledChipTop - consumed.viewportOffsetY) <= 0.5,
      `UI-050: 2-pass 目标对齐误差须 <= 0.5px，实测 ${Math.abs(settledChipTop - consumed.viewportOffsetY)}`,
    );
    assert.equal(scrollEl.scrollTop, 670);

    // 5) 静态守卫：layoutMotionTarget.ts 与 offscreenFreeze.ts 仅用 MessageChannel 自清，零定时器、零毫秒窗口、零 queueMicrotask
    const targetSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/panel/layoutMotionTarget.ts"), "utf8");
    const freezeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/panel/offscreenFreeze.ts"), "utf8");
    assert.match(targetSrc, /MessageChannel/);
    assert.doesNotMatch(`${targetSrc}\n${freezeSrc}`, /setTimeout|requestAnimationFrame|Date\.now|performance\.now|queueMicrotask/);
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
  }
});
