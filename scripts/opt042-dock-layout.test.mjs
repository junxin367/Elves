import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

function makeStyleBox() {
  const props = new Map();
  return {
    props,
    pointerEvents: "",
    setProperty(name, value) {
      props.set(name, String(value));
    },
    removeProperty(name) {
      props.delete(name);
    },
    getPropertyValue(name) {
      return props.get(name) ?? "";
    },
  };
}

function makeScrollElement({ scrollTop = 0, scrollHeight = 2000, clientHeight = 600 } = {}) {
  const style = makeStyleBox();
  let top = scrollTop;
  let height = scrollHeight;
  let viewport = clientHeight;
  return {
    style,
    get scrollHeight() {
      return height;
    },
    set scrollHeight(value) {
      height = value;
    },
    get clientHeight() {
      return viewport;
    },
    set clientHeight(value) {
      viewport = value;
    },
    get scrollTop() {
      return top;
    },
    set scrollTop(value) {
      const maxTop = Math.max(0, height - viewport);
      top = Math.max(0, Math.min(maxTop, value));
    },
  };
}

test("OPT-042 5.2：dockReserve 读写留白、注册同步并在唯一写入函数夹取前先更新留白", async () => {
  const dockMod = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/dockReserve.ts");
  const writerMod = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptScrollWriter.ts");
  const virtualIndexSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/index.ts"), "utf8");

  assert.equal(dockMod.COMPOSER_DOCK_RESERVE_CSS_VAR, "--composer-dock-reserve");
  for (const sym of [
    "COMPOSER_DOCK_RESERVE_CSS_VAR",
    "readDockReservePx",
    "writeDockReservePx",
    "registerDockReserveSync",
    "syncDockReserveForScrollElement",
  ]) {
    assert.match(virtualIndexSrc, new RegExp(`\\b${sym}\\b`), `engines/virtual/index.ts 必须重导出 ${sym}`);
  }

  assert.equal(dockMod.readDockReservePx(null), 0);
  assert.equal(dockMod.readDockReservePx(undefined), 0);

  const el = makeScrollElement({ scrollTop: 0, scrollHeight: 1500, clientHeight: 600 });
  assert.equal(dockMod.readDockReservePx(el), 0);

  // 写入取整留白并回读
  dockMod.writeDockReservePx(el, 132.4);
  assert.equal(dockMod.readDockReservePx(el), 132);
  assert.equal(el.style.getPropertyValue("--composer-dock-reserve"), "132px");

  // 置零或非法值归零并清理
  dockMod.writeDockReservePx(el, 0);
  assert.equal(dockMod.readDockReservePx(el), 0);
  dockMod.writeDockReservePx(el, Number.NaN);
  assert.equal(dockMod.readDockReservePx(el), 0);

  // 唯一写入函数在读取 maxScrollTop 与写入 scrollTop 之前先同步留白（阶段 3.5 第 1 节）
  let syncCalls = 0;
  const unregister = dockMod.registerDockReserveSync(el, () => {
    syncCalls += 1;
    if (dockMod.readDockReservePx(el) !== 140) {
      dockMod.writeDockReservePx(el, 140);
      el.scrollHeight += 140;
    }
  });
  try {
    const res = writerMod.writeTranscriptScrollTop(el, 1600, { force: true, source: "follow" });
    assert.ok(syncCalls >= 1, "writeTranscriptScrollTop 必须在写滚动位置前同步留白");
    assert.equal(dockMod.readDockReservePx(el), 140);
    // 1500 + 140 - 600 = 1040（若未先同步留白，则会被提前夹到 900）
    assert.equal(res.actualTop, 1040, "先同步留白后贴底应落到含留白的新底部 1040");
    assert.equal(el.scrollTop, 1040);

    const beforeDirectSync = syncCalls;
    dockMod.syncDockReserveForScrollElement(el);
    assert.equal(syncCalls, beforeDirectSync + 1);
  } finally {
    unregister?.();
  }
  const afterDispose = syncCalls;
  dockMod.syncDockReserveForScrollElement(el);
  assert.equal(syncCalls, afterDispose, "注销留白同步回调后不得再触发");
});

test("OPT-042 5.3：measureUserScrollDelta 隔离列表改写/程序跳转/贴底回夹，仅按用户实际位移与 userInitiated 写入计一次", async () => {
  const writerMod = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptScrollWriter.ts");
  const { createScrollAnchorController } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");
  const virtualIndexSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/index.ts"), "utf8");

  assert.equal(typeof writerMod.measureUserScrollDelta, "function", "transcriptScrollWriter 必须导出 measureUserScrollDelta");
  assert.match(virtualIndexSrc, /\bmeasureUserScrollDelta\b/, "engines/virtual/index.ts 必须重导出 measureUserScrollDelta");

  const { measureUserScrollDelta, writeTranscriptScrollTop } = writerMod;
  const el = makeScrollElement({ scrollTop: 600, scrollHeight: 2000, clientHeight: 600 });

  // 1) 无前序基线返回 0
  assert.equal(measureUserScrollDelta(el, { scrollTop: 600, scrollHeight: 2000, clientHeight: 600 }), 0);

  // 2) 用户真实向上/向下滚动按实际位移计算；<= 0.5px 噪声归零
  assert.equal(measureUserScrollDelta(el, { scrollTop: 520, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 600 }), -80);
  assert.equal(measureUserScrollDelta(el, { scrollTop: 600, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 520 }), 80);
  assert.equal(measureUserScrollDelta(el, { scrollTop: 599.5, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 600 }), 0);
  assert.equal(measureUserScrollDelta(el, { scrollTop: 600.4, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 600 }), 0);
  assert.ok(Math.abs(measureUserScrollDelta(el, { scrollTop: 599.4, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 600 }) - -0.6) < 1e-6);

  // 3) 程序跳转期间返回 0
  assert.equal(measureUserScrollDelta(el, { scrollTop: 1200, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 600, programmaticNavActive: true }), 0);

  // 4) 贴底回夹（scrollHeight 缩小导致浏览器把 scrollTop 从 1400 夹到 1250）：先夹 lastScrollTop 到新上限 -> 0；叠加用户上滑才计真实差值
  assert.equal(measureUserScrollDelta(el, { scrollTop: 1250, scrollHeight: 1850, clientHeight: 600, lastScrollTop: 1400 }), 0);
  assert.equal(measureUserScrollDelta(el, { scrollTop: 1200, scrollHeight: 1850, clientHeight: 600, lastScrollTop: 1400 }), -50);

  // 5) 列表改写（虚拟器测量回写 267px，userInitiated=false）：无论 controller 是否已 syncScrollTop，均返回 0
  const ctrl = createScrollAnchorController({ initialAutoFollow: false });
  el.scrollTop = 600;
  ctrl.syncScrollTop(600);
  writeTranscriptScrollTop(el, 867, { controller: ctrl, source: "virtualizer" });
  assert.equal(
    measureUserScrollDelta(el, { scrollTop: el.scrollTop, scrollHeight: 2000, clientHeight: 600, lastScrollTop: ctrl.getLastScrollTop() }),
    0,
    "带 controller 的列表改写不得计为用户位移",
  );
  // 未传 controller（lastScrollTop 仍停留在改写前 600）时同样必须按写入落点归零
  const elNoCtrl = makeScrollElement({ scrollTop: 600, scrollHeight: 2000, clientHeight: 600 });
  writeTranscriptScrollTop(elNoCtrl, 867, { source: "virtualizer" });
  assert.equal(
    measureUserScrollDelta(elNoCtrl, { scrollTop: elNoCtrl.scrollTop, scrollHeight: 2000, clientHeight: 600, lastScrollTop: 600 }),
    0,
    "未同步 lastScrollTop 的程序列表改写也必须按写入落点算 0",
  );

  // 6) userInitiated=true（如任务清单越界交接）按实际位移计一次，不重复计
  const elHandoff = makeScrollElement({ scrollTop: 500, scrollHeight: 1400, clientHeight: 400 });
  writeTranscriptScrollTop(elHandoff, 440, { force: true, userInitiated: true, source: "task-plan-handoff" });
  assert.equal(
    measureUserScrollDelta(elHandoff, { scrollTop: 440, scrollHeight: 1400, clientHeight: 400, lastScrollTop: 500 }),
    -60,
    "userInitiated=true 写入应计入实际位移 -60",
  );
  assert.equal(
    measureUserScrollDelta(elHandoff, { scrollTop: 440, scrollHeight: 1400, clientHeight: 400, lastScrollTop: 440 }),
    0,
    "已消费的 userInitiated 写入不得在同位置重复计入",
  );

  // 若 userInitiated=true 同时传入 controller（syncScrollTop 已把 lastScrollTop 更新为 440），首次读取仍须计一次 -60，二次读取归零
  const elHandoffWithCtrl = makeScrollElement({ scrollTop: 500, scrollHeight: 1400, clientHeight: 400 });
  const handoffCtrl = createScrollAnchorController({ initialAutoFollow: false });
  handoffCtrl.syncScrollTop(500);
  writeTranscriptScrollTop(elHandoffWithCtrl, 440, { controller: handoffCtrl, force: true, userInitiated: true, source: "task-plan-handoff" });
  assert.equal(
    measureUserScrollDelta(elHandoffWithCtrl, {
      scrollTop: 440,
      scrollHeight: 1400,
      clientHeight: 400,
      lastScrollTop: handoffCtrl.getLastScrollTop(),
    }),
    -60,
    "带 controller 的 userInitiated=true 写入首次仍须计入一次 -60",
  );
  assert.equal(
    measureUserScrollDelta(elHandoffWithCtrl, {
      scrollTop: 440,
      scrollHeight: 1400,
      clientHeight: 400,
      lastScrollTop: handoffCtrl.getLastScrollTop(),
    }),
    0,
    "带 controller 的 userInitiated=true 写入二次读取必须归零",
  );
});

test("OPT-042 5.5 / 5.6：resolvePaneDockLayout 全端设备、面板、停靠内容与编辑态组合全覆盖", async () => {
  const { resolvePaneDockLayout } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/paneDockLayout.ts");
  assert.equal(typeof resolvePaneDockLayout, "function", "paneDockLayout 必须导出 resolvePaneDockLayout");

  const base = {
    paneKind: "main",
    isNarrowViewport: false,
    isTouchDevice: false,
    isDesktopClient: false,
    isAndroidContainer: false,
    hasThread: true,
    creating: false,
    editingMessage: false,
    editingQueued: false,
    hasActiveDock: false,
    hasTemporaryBanner: false,
    isCardReplaced: false,
    hasAuxBars: false,
  };

  // 1) 5.5 设备、窗口宽度与面板矩阵（对应验收表 A8）
  const deviceCases = [
    [
      "桌面客户端宽屏",
      { isDesktopClient: true, isNarrowViewport: false, isTouchDevice: false },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    [
      "桌面客户端拉窄<=760",
      { isDesktopClient: true, isNarrowViewport: true, isTouchDevice: false },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    [
      "桌面客户端触摸屏拉窄<=760",
      { isDesktopClient: true, isNarrowViewport: true, isTouchDevice: true },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    [
      "电脑浏览器宽屏",
      { isDesktopClient: false, isNarrowViewport: false, isTouchDevice: false },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    [
      "电脑浏览器拉窄<=760",
      { isDesktopClient: false, isNarrowViewport: true, isTouchDevice: false },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    [
      "电脑侧边会话",
      { paneKind: "side", isDesktopClient: true, isNarrowViewport: false, isTouchDevice: false },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    [
      "手机侧边会话",
      { paneKind: "side", isNarrowViewport: true, isTouchDevice: true, isAndroidContainer: true },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    ["平板竖屏>760", { isNarrowViewport: false, isTouchDevice: true }, { isPhonePortraitMain: false, overlay: true, collapse: false }],
    [
      "横屏手机>760",
      { isNarrowViewport: false, isTouchDevice: true, isAndroidContainer: true },
      { isPhonePortraitMain: false, overlay: true, collapse: false },
    ],
    ["子智能体会话", { paneKind: "subagent", isNarrowViewport: true, isTouchDevice: true }, { isPhonePortraitMain: false, overlay: false, collapse: false }],
    [
      "手机网页竖屏主会话",
      { isNarrowViewport: true, isTouchDevice: true, isAndroidContainer: false },
      { isPhonePortraitMain: true, overlay: true, collapse: true },
    ],
    [
      "Android 客户端竖屏主会话",
      { isNarrowViewport: true, isTouchDevice: false, isAndroidContainer: true },
      { isPhonePortraitMain: true, overlay: true, collapse: true },
    ],
  ];
  for (const [label, override, expected] of deviceCases) {
    const actual = resolvePaneDockLayout({ ...base, ...override });
    assert.deepEqual(
      actual,
      {
        ...expected,
        dockOverlayAttr: expected.overlay ? "true" : "false",
        scrollCollapseAttr: expected.collapse ? "enabled" : "locked",
      },
      `5.5 组合 [${label}] 判定错误`,
    );
  }

  // 2) 5.6 停靠内容 × 面板类型矩阵
  const phoneMain = { ...base, isNarrowViewport: true, isTouchDevice: true };
  const pcMain = { ...base, isDesktopClient: true };
  const sidePane = { ...base, paneKind: "side", isNarrowViewport: true, isTouchDevice: true };

  // 附属条：手机竖屏主会话保持叠层且可收放；其他端（PC 主会话、侧边、平板/横屏）切回上下排列
  assert.deepEqual(resolvePaneDockLayout({ ...phoneMain, hasAuxBars: true }), {
    isPhonePortraitMain: true,
    overlay: true,
    collapse: true,
    dockOverlayAttr: "true",
    scrollCollapseAttr: "enabled",
  });
  for (const [label, ctx] of [
    ["电脑主会话有附属条", pcMain],
    ["侧边会话有附属条", sidePane],
    ["平板/横屏主会话有附属条", { ...base, isTouchDevice: true, isNarrowViewport: false }],
  ]) {
    const res = resolvePaneDockLayout({ ...ctx, hasAuxBars: true });
    assert.equal(res.overlay, false, `${label} 必须切回上下排列`);
    assert.equal(res.dockOverlayAttr, "false");
    assert.equal(res.collapse, false);
    assert.equal(res.scrollCollapseAttr, "locked");
  }

  // 五种临时横幅 / 审批问答 / 外部占用与过期替代：所有端均切回上下排列并锁定收放
  for (const flag of ["hasTemporaryBanner", "hasActiveDock", "isCardReplaced"]) {
    for (const [label, ctx] of [
      ["手机竖屏主会话", phoneMain],
      ["电脑主会话", pcMain],
      ["侧边会话", sidePane],
    ]) {
      const res = resolvePaneDockLayout({ ...ctx, [flag]: true });
      assert.equal(res.overlay, false, `${label} [${flag}] 必须切回上下排列`);
      assert.equal(res.dockOverlayAttr, "false");
      assert.equal(res.collapse, false);
      assert.equal(res.scrollCollapseAttr, "locked");
    }
  }

  // 3) 5.5 手机竖屏主会话锁定态（无会话 / 新建 / 编辑消息 / 编辑排队消息）：保持叠层但锁定收放
  for (const [label, override] of [
    ["无会话", { hasThread: false }],
    ["新建会话", { creating: true }],
    ["编辑历史消息", { editingMessage: true }],
    ["编辑排队消息", { editingQueued: true }],
  ]) {
    const res = resolvePaneDockLayout({ ...phoneMain, ...override });
    assert.equal(res.isPhonePortraitMain, true, `${label} 仍属手机竖屏主会话`);
    assert.equal(res.overlay, true, `${label} 仅输入卡片时应保持叠层`);
    assert.equal(res.dockOverlayAttr, "true");
    assert.equal(res.collapse, false, `${label} 必须锁定收放`);
    assert.equal(res.scrollCollapseAttr, "locked");
  }

  // 4) 验收回归（Neon #3）：手机整页通过主面板承载侧边会话（isSideThreadView=true）不属于手机竖屏主会话，
  // 必须锁定编辑框收放，且有附属条时按锁定端规则切回上下排列。
  const phoneSideView = resolvePaneDockLayout({ ...phoneMain, isSideThreadView: true });
  assert.equal(phoneSideView.isPhonePortraitMain, false, "手机整页侧边会话不得判为手机竖屏主会话");
  assert.equal(phoneSideView.overlay, true, "手机整页侧边会话单输入卡片态保持叠层");
  assert.equal(phoneSideView.collapse, false, "手机整页侧边会话必须锁定收放");
  assert.equal(phoneSideView.scrollCollapseAttr, "locked");
  const phoneSideViewWithAux = resolvePaneDockLayout({ ...phoneMain, isSideThreadView: true, hasAuxBars: true });
  assert.equal(phoneSideViewWithAux.overlay, false, "手机整页侧边会话出现附属条时必须切回上下排列");
  assert.equal(phoneSideViewWithAux.dockOverlayAttr, "false");
  assert.equal(phoneSideViewWithAux.scrollCollapseAttr, "locked");

  // 5) 验收回归（Carbon #3）：子组件 useLayoutEffect 先于父组件运行时，以 DOM 已提交的 data-dock-overlay 为真相源，不读陈旧 overlayRef
  const { resolveCommittedOverlay, resolvePaneDockContentFlags } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/conversation/paneDockLayout.ts",
  );
  assert.equal(typeof resolveCommittedOverlay, "function", "paneDockLayout 必须导出 resolveCommittedOverlay");
  assert.equal(resolveCommittedOverlay({ dataset: { dockOverlay: "true" } }, false), true, "DOM 已提交 data-dock-overlay=true 时不得回读旧 fallback false");
  assert.equal(resolveCommittedOverlay({ dataset: { dockOverlay: "false" } }, true), false, "DOM 已提交 data-dock-overlay=false 时不得回读旧 fallback true");
  assert.equal(resolveCommittedOverlay(null, true), true, "无 DOM 节点时回退 fallbackOverlay");

  // 6) 阶段 3.5+3.6 联合返工（A9/A13 pc/side 回归）：侧边会话含 activeGoal 时底部 .composer-context 仍不渲染（C-P1），
  // 但 hasAuxBars 必须为 true，确保 pc/side 按 OPT-042 契约切回上下排列（data-dock-overlay="false"）。
  const sideGoalFlags = resolvePaneDockContentFlags({
    props: { pane: { paneKind: "side", backend: "codex" }, activeGoal: { id: "g1", status: "active" } },
    scheduledCount: 0,
    hasGoalBannerSlot: false,
  });
  assert.equal(sideGoalFlags.hasComposerContextContent, false, "侧边仅 activeGoal 时不得凭空撑开底部 .composer-context");
  assert.equal(sideGoalFlags.hasAuxBars, true, "侧边含 activeGoal 时 hasAuxBars 必须为 true 以切回上下排列");
});

test("OPT-042 5.4 & 5.8：第 3 种变量写法、@property 不继承声明与迁移自旧手势挂件的点击聚焦/跨断点恢复", async () => {
  const mobileScrollMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/useMobileComposerScroll.ts");

  // 1) 5.8：旧独立手势挂载函数已删除；popup 拦截选择器不误伤常驻侧栏裸 [role="listbox"]
  assert.equal(
    Object.keys(mobileScrollMod).some(k => k.startsWith("mount") && k.endsWith("ComposerScroll")),
    false,
    "5.8 要求删除未在生产调用的旧独立手势挂载函数",
  );
  assert.equal(
    /(^|,\s*)\[role="listbox"\]/.test(mobileScrollMod.MOBILE_COMPOSER_POPUP_SELECTOR),
    false,
    'MOBILE_COMPOSER_POPUP_SELECTOR 不得包含裸 [role="listbox"]',
  );

  // 2) 5.4 第 3 种写法：工具栏间距只写到 .composer-toolbar，不写内联 pointer-events，完全展开清空全部 3 个变量
  const inputStyle = makeStyleBox();
  const toolbarStyle = makeStyleBox();
  const formStyle = makeStyleBox();
  const inputEl = {
    style: inputStyle,
    firstElementChild: { offsetHeight: 80, scrollHeight: 80 },
    querySelector: () => ({ offsetHeight: 80, scrollHeight: 80, style: { height: "80px" } }),
  };
  const toolbarEl = { style: toolbarStyle };
  const formEl = {
    style: formStyle,
    querySelector: sel => (sel === ".composer-toolbar" ? toolbarEl : null),
  };

  mobileScrollMod.applyMobileComposerRevealStyle(inputEl, formEl, 0.5);
  assert.equal(inputStyle.getPropertyValue("--composer-rows"), "40px");
  assert.equal(inputStyle.getPropertyValue("--composer-reveal"), "0.5");
  assert.equal(toolbarStyle.getPropertyValue("--composer-toolbar-gap"), "3px", "--composer-toolbar-gap 必须写在 .composer-toolbar 上");
  assert.equal(formStyle.props.has("--composer-toolbar-gap"), false, "--composer-toolbar-gap 不得写在 form.composer 上");
  assert.equal(inputStyle.pointerEvents, "", "不得写入内联 pointer-events");

  mobileScrollMod.applyMobileComposerRevealStyle(inputEl, formEl, 0);
  assert.equal(inputStyle.pointerEvents, "", "即使完全收起（reveal=0）也严禁写入内联 pointer-events");

  // 3) 迁移有效行为：跨 760px 切回桌面恢复展开、清空 3 个变量并触发 recheckFollowAtBottom；折叠态点击表单展开并聚焦
  let isNarrow = true;
  let recheckCalls = 0;
  let focusCalls = 0;
  const ctrl = mobileScrollMod.createComposerScrollController({
    enabled: true,
    isNarrowViewport: () => isNarrow,
    canCollapseNow: () => true,
    getInputHeight: () => 80,
    onApplyRevealStyle: (reveal, opts) => mobileScrollMod.applyMobileComposerRevealStyle(inputEl, formEl, reveal, opts),
    onRecheckFollowAtBottom: () => {
      recheckCalls += 1;
    },
  });

  ctrl.scrollConversation(-160, { scrollTop: 300, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(ctrl.isCollapsed(), true);
  // 模拟点击收起的输入卡片空白处：展开并聚焦编辑框
  if (ctrl.getReveal() < 1) {
    ctrl.expand({ animated: false });
    focusCalls += 1;
  }
  assert.equal(ctrl.isCollapsed(), false);
  assert.equal(focusCalls, 1);
  assert.equal(recheckCalls, 1);
  assert.equal(inputStyle.props.has("--composer-rows"), false, "完全展开后必须移除 --composer-rows");
  assert.equal(inputStyle.props.has("--composer-reveal"), false, "完全展开后必须移除 --composer-reveal");
  assert.equal(toolbarStyle.props.has("--composer-toolbar-gap"), false, "完全展开后必须移除 --composer-toolbar-gap");

  // 再次折叠后跨 760px 切回宽屏：清空全部变量并触发 recheckFollowAtBottom
  ctrl.scrollConversation(-160, { scrollTop: 300, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(ctrl.isCollapsed(), true);
  isNarrow = false;
  ctrl.handleViewportChange(false);
  assert.equal(ctrl.getReveal(), 1);
  assert.equal(ctrl.isCollapsed(), false);
  assert.equal(recheckCalls, 2, "跨 760px 从折叠态恢复必须触发 recheckFollowAtBottom");
  assert.equal(inputStyle.props.has("--composer-rows"), false);
  assert.equal(inputStyle.props.has("--composer-reveal"), false);
  assert.equal(toolbarStyle.props.has("--composer-toolbar-gap"), false);

  // 3.5) 验收回归（Carbon #2）：scroll 事件滚到顶部（scrollTop=0，如按 Home / PageUp 或短会话一滑到顶）时不得吞掉该笔上滑位移；
  // 无 source:"scroll" 且本来就在顶部（scrollTop=0）的旧契约保持不折叠。
  isNarrow = true;
  ctrl.scrollConversation(-160, { scrollTop: 0, scrollHeight: 1200, clientHeight: 600 });
  assert.equal(ctrl.getReveal(), 1, "无 source=scroll 且已在顶部时保持不折叠");
  ctrl.scrollConversation(-160, { scrollTop: 0, scrollHeight: 1200, clientHeight: 600, source: "scroll" });
  assert.equal(ctrl.getReveal(), 0, "scroll 事件从上文一步滚到顶（scrollTop=0）时必须完整计入上滑位移并收起编辑框");
  ctrl.expand({ animated: false });
  ctrl.scrollConversation(-100, { scrollTop: 0, scrollHeight: 760, clientHeight: 600, source: "scroll" });
  assert.ok(Math.abs(ctrl.getReveal() - (1 - 100 / 160)) < 1e-6, "短会话滑到顶部（scrollTop=0）时不得丢弃到达顶部那一帧的位移");
  ctrl.expand({ animated: false });

  // 4) 5.4 CSS @property 不向下继承声明核对（经 PostCSS helper 解析，不直接正则读样式源码）
  const appSheet = loadUiStylesheet("app-workspace");
  for (const propName of ["--composer-rows", "--composer-reveal", "--composer-toolbar-gap", "--composer-dock-reserve"]) {
    const prop = appSheet.getProperties(propName)[0];
    assert.ok(prop, `workspace-app.css 必须注册 @property ${propName}`);
    assert.equal(prop.layer.length, 0, `@property ${propName} 必须置于顶层，不可包裹在 @layer 内`);
    assert.equal(prop.declarations.get("inherits"), "false", `@property ${propName} 必须声明 inherits: false`);
    if (propName === "--composer-dock-reserve") {
      assert.match(prop.declarations.get("syntax") ?? "", /^["']<length>["']$/, "--composer-dock-reserve 必须声明 syntax: '<length>'");
      assert.equal(prop.declarations.get("initial-value"), "0px", "--composer-dock-reserve 必须声明 initial-value: 0px");
    }
  }
});

test("阶段 3.5+3.6 联合返工（R35-1 / S35-1）：scrollTranscriptElementIntoView 先同步留白再量矩形，usePaneDockOverlaySync 支持 sessionKey 同高强制对齐", async () => {
  const [writerMod, dockReserveMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptScrollWriter.ts"),
    importWorkspaceModule("apps/elves-workspace/src/engines/virtual/dockReserve.ts"),
  ]);

  // S35-1：syncDockReserveForScrollElement 必须早于 getBoundingClientRect 执行，避免旧留白污染定位矩形
  const callOrder = [];
  const scrollEl = makeScrollElement({ scrollTop: 300, scrollHeight: 2400, clientHeight: 600 });
  scrollEl.getBoundingClientRect = () => {
    callOrder.push("boxRect");
    return { top: 0, height: 600 };
  };
  const targetEl = {
    getBoundingClientRect: () => {
      callOrder.push("nodeRect");
      return { top: 450, height: 60 };
    },
  };
  const unreg = dockReserveMod.registerDockReserveSync(scrollEl, () => {
    callOrder.push("syncDockReserve");
    dockReserveMod.writeDockReservePx(scrollEl, 120);
  });
  try {
    writerMod.scrollTranscriptElementIntoView(scrollEl, targetEl, { block: "center" });
    assert.equal(callOrder[0], "syncDockReserve", `S35-1：syncDockReserve 必须早于 getBoundingClientRect 执行，实际顺序：${callOrder.join(" -> ")}`);
    assert.ok(callOrder.indexOf("nodeRect") > 0 && callOrder.indexOf("boxRect") > 0);
  } finally {
    unreg();
  }

  // R35-1：usePaneDockOverlaySync 必须接收 sessionKey 并在 sessionKey 切换同帧（即便 cutChanged/reserveChanged 均为 false）强制触发 reconcileTranscriptDockChange
  const dockLayoutSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/paneDockLayout.ts"), "utf8");
  assert.match(dockLayoutSrc, /readonly sessionKey:\s*string/, "R35-1：usePaneDockOverlaySync 必须接收 readonly sessionKey: string");
  assert.match(
    dockLayoutSrc,
    /reconcileTranscriptDockChange\(scrollEl,\s*\{\s*cutChanged:\s*res\.cutChanged,\s*reserveChanged:\s*res\.reserveChanged\s*\}\)/,
    "R35-1：usePaneDockOverlaySync 必须调用 reconcileTranscriptDockChange",
  );
  const convPaneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  assert.match(convPaneSrc, /usePaneDockOverlaySync\(\{[\s\S]{0,260}sessionKey,/, "R35-1：ConversationPane 必须向 usePaneDockOverlaySync 传入 sessionKey");

  // 验收加固（Carbon #4 / Neon P4）+ 阶段 3.6 补修（B4）：超 K=4 驱逐重挂回草稿变短的离底会话时，仅在已缓存真实 itemSizes
  //（(savedItemSizesRef.current?.size ?? 0) > 0）且首帧未 settle 时置 reactivatedRestorePendingRef.current = true，
  // 既让同帧 reconcileTranscriptDockChange 清理残留 pendingRestoreRef，又避免无 itemSizes 外部初始快照首帧被提前误清。
  const vtSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  const sessionEffectsStart = vtSrc.indexOf("function useTranscriptSessionEffects(");
  assert.ok(sessionEffectsStart > 0, "VirtualizedTranscript.tsx 必须定义 useTranscriptSessionEffects");
  const sessionEffectsSlice = vtSrc.slice(sessionEffectsStart, sessionEffectsStart + 5600);
  assert.equal(
    /if\s*\(settled\)\s*\{\s*pendingRestoreRef\.current\s*=\s*null;\s*reactivatedRestorePendingRef\.current\s*=\s*false;\s*anchorExecutor\.syncBaseline\(\);\s*\}\s*else\s+if\s*\(\(savedItemSizesRef\.current\?\.size\s*\?\?\s*0\)\s*>\s*0\)\s*\{\s*reactivatedRestorePendingRef\.current\s*=\s*true;\s*\}/.test(
      sessionEffectsSlice,
    ),
    true,
    "B4：仅当 (savedItemSizesRef.current?.size ?? 0) > 0 且首帧未 settle 时才标记 reactivatedRestorePendingRef=true，保护无 itemSizes 冷快照",
  );
  const restorePos = sessionEffectsSlice.indexOf("applyDetachedScrollRestore");
  assert.ok(restorePos > 0, "useTranscriptSessionEffects 必须调用 applyDetachedScrollRestore");
  const depsStart = sessionEffectsSlice.indexOf("}, [", restorePos);
  assert.ok(depsStart > 0, "useTranscriptSessionEffects 必须有会话恢复 useLayoutEffect 依赖数组");
  const depsSlice = sessionEffectsSlice.slice(depsStart, depsStart + 600);
  assert.equal(
    depsSlice.includes("reactivatedRestorePendingRef") && depsSlice.includes("savedItemSizesRef"),
    true,
    "Neon P4 / B4：useTranscriptSessionEffects 的 useLayoutEffect 依赖数组须同时包含 reactivatedRestorePendingRef 与 savedItemSizesRef",
  );

  // R35-2 实测根修回归：流式拆包/虚拟行卸载导致 touchend 丢失时，点击“回到底部”恢复跟随（!prevAutoFollow && nextState.autoFollow）
  // 在 touchDir <= 0 分支必须同步清空 isTouchActiveRef/touchMovedVertically，避免永久阻断 scrollFollowToEnd 卡在 follow=true 且离底 >1000px。
  const unsubPos = vtSrc.indexOf("const unsubscribeFollow = controller.subscribe(");
  assert.ok(unsubPos > 0, "VirtualizedTranscript.tsx 必须定义 unsubscribeFollow");
  const unsubSlice = vtSrc.slice(unsubPos, unsubPos + 700);
  assert.equal(
    /if\s*\(touchDir\s*<=\s*0\)\s*\{[\s\S]{0,220}isTouchActiveRef\.current\s*=\s*false;[\s\S]{0,120}touchMovedVertically\s*=\s*false;/.test(unsubSlice),
    true,
    "R35-2：恢复跟随时若 touchDir <= 0 必须同步清理陈旧 isTouchActiveRef 与 touchMovedVertically",
  );
});
