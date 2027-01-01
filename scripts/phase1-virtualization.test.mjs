import "./harness-test-safety.mjs";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  getJsxAttr,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp as getObjectProp,
  hasAstNode,
  jsxNameOf,
  parseTsxFile,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import {
  BOTTOM_SNAP_THRESHOLD_PX,
  canNestedVerticalScrollConsume,
  computeShrinkBufferCapPx,
  createScrollAnchorController,
  installTranscriptVisibilityWakeListener,
  MAX_SCROLL_SHRINK_BUFFER_PX,
  MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO,
  SCROLL_BUTTON_SHOW_THRESHOLD_PX,
  shouldWriteScrollTop,
} from "../apps/elves-workspace/src/engines/virtual/scrollAnchor.ts";
import { flattenSidebarTree } from "../apps/elves-workspace/src/engines/virtual/sidebarTree.ts";
import { Virtualizer } from "@tanstack/virtual-core";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const {
  captureFirstVisibleRowAnchor,
  computeAbsorbableStreamingShrinkPx,
  computeCenteredScrollTopForElement,
  createTranscriptAnchorExecutor,
  decideShrinkBufferPolicy,
} = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptAnchorExecutor.ts");
const {
  anchorVirtualizerToEstimatedBottom,
  buildTranscriptFollowOptions,
  createTranscriptFollowController,
  createTranscriptVirtualizerScrollToFn,
  resolveStartFromBottomScrollOffset,
} = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptFollowVirtualizer.ts");
const { createTranscriptFollowGlide } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptFollowGlide.ts");
const { getLastTranscriptScrollWrite, getLastWrittenTranscriptScrollTop, scrollTranscriptElementIntoView, writeTranscriptScrollTop } =
  await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptScrollWriter.ts");
const { createUserScrollInteractionTracker, isPointAboveVerticalScrollbarThumb, isVerticalScrollbarPointerDown, shouldClearUpwardMomentum } =
  await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/userScrollInteraction.ts");
const { hasVisibleStreamingAnswerText } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/activityStreamModel.ts");

const PHASE1_REPO_ROOT = path.resolve(import.meta.dirname, "..");
const loadPhase1Ast = relPath => {
  const parsed = parseTsxFile(path.join(PHASE1_REPO_ROOT, relPath));
  return { source: parsed.sourceText, program: parsed.program, comments: parsed.comments };
};
const getMemberChain = node => {
  const p = getMemberPath(node);
  return p ? p.split(".") : null;
};
const getJsxTagName = opening => jsxNameOf(opening?.name);
const getJsxAttrChain = (opening, attrName) => {
  const attr = getJsxAttr(opening, attrName);
  return attr?.value?.type === "JSXExpressionContainer" ? getMemberPath(attr.value.expression) : null;
};
const getJsxAttrString = (opening, attrName) => (getJsxAttr(opening, attrName)?.value ? getJsxStaticAttrText(opening, attrName) : null);
function getArrayIdentifierNames(node) {
  const arr = unwrapTsExpr(node);
  if (!arr || arr.type !== "ArrayExpression") return null;
  return arr.elements.map(el => (el?.type === "Identifier" ? el.name : el?.type === "Literal" ? String(el.value) : null)).filter(Boolean);
}
const hasAstCall = (root, expectedChain) => hasAstNode(root, node => node.type === "CallExpression" && getMemberPath(node.callee) === expectedChain);

function findFunctionDeclaration(program, fnName) {
  let matched = null;
  walkAst(program, node => {
    if (!matched && node.type === "FunctionDeclaration" && node.id?.name === fnName) matched = node;
  });
  return matched;
}

function hasInterfaceProperty(program, interfaceName, propName) {
  let found = false;
  walkAst(program, node => {
    if (found || node.type !== "TSInterfaceDeclaration" || node.id?.name !== interfaceName) return;
    for (const member of node.body?.body ?? []) {
      if (member.type === "TSPropertySignature" && !member.computed && member.key?.type === "Identifier" && member.key.name === propName) {
        found = true;
      }
    }
  });
  return found;
}

function attachLibraryFollowHarness({ scrollEl, controller, anchorExecutor, getItemHeights }) {
  let offsetCb = null;
  let rectCb = null;
  const buildOpts = (followActive, count = getItemHeights().length) => ({
    count,
    getScrollElement: () => scrollEl,
    estimateSize: idx => getItemHeights()[idx] ?? 120,
    getItemKey: idx => `msg-${idx}`,
    initialOffset: scrollEl.scrollTop,
    observeElementRect: (_inst, cb) => {
      rectCb = cb;
      cb({ width: scrollEl.clientWidth, height: scrollEl.clientHeight });
      return () => {
        rectCb = null;
      };
    },
    observeElementOffset: (_inst, cb) => {
      offsetCb = cb;
      return () => {
        offsetCb = null;
      };
    },
    scrollToFn: createTranscriptVirtualizerScrollToFn({
      controller,
      anchorExecutor,
      getScrollElement: () => scrollEl,
    }),
    ...buildTranscriptFollowOptions(followActive),
  });
  const virtualizer = new Virtualizer(buildOpts(controller.getState().autoFollow));
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
  const unmount = virtualizer._didMount();
  virtualizer._willUpdate();
  const followCtrl = createTranscriptFollowController({
    virtualizer,
    controller,
    anchorExecutor,
    getScrollElement: () => scrollEl,
    isActive: () => true,
  });
  const unsub = controller.subscribe(state => followCtrl.syncFollowOptions(state.autoFollow));
  getItemHeights().forEach((h, i) => virtualizer.resizeItem(i, h));
  return {
    virtualizer,
    followCtrl,
    buildOpts,
    emitRect: () => rectCb?.({ width: scrollEl.clientWidth, height: scrollEl.clientHeight }),
    emitOffset: (offset, isScrolling = true) => offsetCb?.(offset, isScrolling),
    dispose: () => {
      unsub();
      unmount();
    },
  };
}

test("scrollAnchor: 导出阈值常量与 Elves 产品规范真源 100% 一致", () => {
  assert.equal(MAX_SCROLL_SHRINK_BUFFER_PX, 160);
  assert.equal(MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO, 0.35);
  assert.equal(BOTTOM_SNAP_THRESHOLD_PX, 24);
  assert.equal(SCROLL_BUTTON_SHOW_THRESHOLD_PX, 100);
  assert.equal(computeShrinkBufferCapPx(300), 105);
  assert.equal(computeShrinkBufferCapPx(351), 122);
  assert.equal(computeShrinkBufferCapPx(800), 160);
  assert.equal(computeShrinkBufferCapPx(0), 0);
});

test("scrollAnchor: 滚轮/触控/按键上滑立即解除跟随并清零程序滚动回声态（零时间窗口）", async () => {
  const scrollAnchorMod = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/scrollAnchor.ts");
  const exportedMsConstants = Object.keys(scrollAnchorMod)
    .filter(name => name.endsWith("_MS"))
    .sort();
  assert.deepEqual(
    exportedMsConstants,
    ["WHEEL_CONTINUITY_WINDOW_MS"],
    "阶段 3.5（OPT-042 5.8）删去展开保护窗口后，scrollAnchor 仅保留 WHEEL_CONTINUITY_WINDOW_MS",
  );

  const controller = createScrollAnchorController({ initialAutoFollow: true });
  assert.equal("programmaticScrollUntilMs" in controller.getState(), false, "状态快照不再包含程序滚动时间窗口字段");

  // 武装程序滚动回声追踪（如流式输出刚刚写入 scrollTop=500）
  controller.markProgrammaticScroll();
  controller.syncScrollTop(500);
  assert.equal(controller.getState().autoFollow, true);

  // 用户向上滚动：必须秒解除 autoFollow 并立即清除程序滚动回声态
  const afterIntent = controller.onUserScrollIntent("up");
  assert.equal(afterIntent.autoFollow, false);

  // 紧随其后触发的浏览器真实 scroll（无论间隔多短）不得被吞为 programmatic
  const scrollResult = controller.onScroll({
    scrollTop: 480,
    scrollHeight: 1000,
    clientHeight: 500,
    nowMs: 1020,
  });
  assert.equal(scrollResult.isProgrammatic, false);
  assert.equal(scrollResult.state.autoFollow, false);
});

test("scrollAnchor: 100px 回到底部按钮显现阈值与 autoFollow 严格解耦", () => {
  const controller = createScrollAnchorController({ initialAutoFollow: true });

  // 先建立底部基线（scrollHeight=2000, clientHeight=500, maxScrollTop=1500）
  controller.onScroll({ scrollTop: 1500, scrollHeight: 2000, clientHeight: 500, nowMs: 100 });
  assert.equal(controller.getState().autoFollow, true);
  assert.equal(controller.getState().showJumpToBottom, false);

  // 用户向上滚动仅 30px：立即解除 autoFollow，但距底 30px <= 100px，按钮保持隐藏
  controller.onUserScrollIntent("up");
  const at30 = controller.onScroll({ scrollTop: 1470, scrollHeight: 2000, clientHeight: 500, nowMs: 120 });
  assert.equal(at30.distanceFromBottom, 30);
  assert.equal(at30.state.autoFollow, false);
  assert.equal(at30.state.showJumpToBottom, false);

  // 恰好距底 100px：条件为 > 100px，仍不显现
  const at100 = controller.onScroll({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 500, nowMs: 140 });
  assert.equal(at100.distanceFromBottom, 100);
  assert.equal(at100.state.showJumpToBottom, false);

  // 距底 101px：立即显现「回到底部」按钮
  const at101 = controller.onScroll({ scrollTop: 1399, scrollHeight: 2000, clientHeight: 500, nowMs: 160 });
  assert.equal(at101.distanceFromBottom, 101);
  assert.equal(at101.state.showJumpToBottom, true);
  assert.equal(at101.state.autoFollow, false);

  // 向下滚回距底 50px：按钮重新隐藏，但 50px > 24px 仍未恢复 autoFollow
  const backTo50 = controller.onScroll({ scrollTop: 1450, scrollHeight: 2000, clientHeight: 500, nowMs: 180 });
  assert.equal(backTo50.distanceFromBottom, 50);
  assert.equal(backTo50.state.showJumpToBottom, false);
  assert.equal(backTo50.state.autoFollow, false);
});

test("scrollAnchor: 非程序滚动主动向下回到真实底部 <= 24px 恢复跟随并清零缓冲，程序窗口内不误恢复", () => {
  const controller = createScrollAnchorController({ initialAutoFollow: true });

  // 处于贴底态并吸收 60px 收缩缓冲
  controller.onScroll({ scrollTop: 1500, scrollHeight: 2000, clientHeight: 500, nowMs: 100 });
  controller.onContentResize({ beforeContentHeight: 2000, afterContentHeight: 1940, clientHeight: 500, allowAbsorb: true });
  assert.equal(controller.getState().shrinkBufferPx, 60);

  // 滚轮上滑 30px（scrollHeight 仍 2000，其中 60px 为缓冲，真实内容高 1940，maxTop=1500）
  controller.onUserScrollIntent("up");
  controller.onScroll({ scrollTop: 1470, scrollHeight: 2000, clientHeight: 500, nowMs: 120 });
  assert.equal(controller.getState().autoFollow, false);
  assert.equal(controller.getState().shrinkBufferPx, 30);

  // 继续向上滚动至真实内容距底 120px（当前 scrollHeight = 1940 + 30 = 1970, 真实底=1440, scrollTop=1320）
  controller.onScroll({ scrollTop: 1320, scrollHeight: 1970, clientHeight: 500, nowMs: 140 });
  assert.equal(controller.getState().shrinkBufferPx, 0);
  assert.equal(controller.getState().showJumpToBottom, true);

  // 若程序滚动落点匹配（<= 1.5px），即使 scrollTop 落到距底 <= 24px 也不得误恢复 autoFollow（不依赖时间窗口）
  controller.markProgrammaticScroll();
  controller.syncScrollTop(1430);
  const duringProgrammatic = controller.onScroll({ scrollTop: 1430, scrollHeight: 1940, clientHeight: 500, nowMs: 2500 });
  assert.equal(duringProgrammatic.isProgrammatic, true);
  assert.equal(duringProgrammatic.state.autoFollow, false);

  // 真实用户滚动偏离程序目标（即使仅过 5ms）：立即作为非程序滚动结算，在距底 25px（scrollTop = 1415）时不恢复
  controller.onScroll({ scrollTop: 1400, scrollHeight: 1940, clientHeight: 500, nowMs: 2505 });
  const at25 = controller.onScroll({ scrollTop: 1415, scrollHeight: 1940, clientHeight: 500, nowMs: 2520 });
  assert.equal(at25.distanceFromBottom, 25);
  assert.equal(at25.scrollingDown, true);
  assert.equal(at25.state.autoFollow, false);

  // 用户继续主动向下滚至距底 24px（scrollTop = 1416）：立即恢复 autoFollow 并确保缓冲清零
  const at24 = controller.onScroll({ scrollTop: 1416, scrollHeight: 1940, clientHeight: 500, nowMs: 440 });
  assert.equal(at24.distanceFromBottom, 24);
  assert.equal(at24.scrollingDown, true);
  assert.equal(at24.state.autoFollow, true);
  assert.equal(at24.state.shrinkBufferPx, 0);
  assert.equal(at24.state.showJumpToBottom, false);
});

test("scrollAnchor: 同行吐字位移 < 1px 抑制写 scrollTop，防止打断浏览器平滑滚轮动画", () => {
  const controller = createScrollAnchorController();
  assert.equal(shouldWriteScrollTop(320, 320), false);
  assert.equal(shouldWriteScrollTop(320, 320.49), false);
  assert.equal(shouldWriteScrollTop(320, 320.99), false);
  assert.equal(shouldWriteScrollTop(320, 319.01), false);
  assert.equal(shouldWriteScrollTop(320, 321), true);
  assert.equal(shouldWriteScrollTop(320, 319), true);
  assert.equal(shouldWriteScrollTop(Number.NaN, 100), false);
  assert.equal(shouldWriteScrollTop(100, Number.POSITIVE_INFINITY), false);
  assert.equal(controller.shouldWriteScrollTop(500, 500.8), false);
  assert.equal(controller.shouldWriteScrollTop(500, 501.2), true);
});

test("scrollAnchor: ResponseSpacer 收缩吸收上限 min(floor(35%), 160px)、增长单向消费与上滑无感裁减", () => {
  // 1. 矮视口（clientHeight = 300 => 上限 floor(300 * 0.35) = 105px）
  const shortCtrl = createScrollAnchorController({ initialAutoFollow: true });
  const r1 = shortCtrl.onContentResize({ beforeContentHeight: 900, afterContentHeight: 840, clientHeight: 300, allowAbsorb: true });
  assert.equal(r1.shrinkBufferPx, 60);
  assert.equal(r1.bufferChanged, true);

  // 继续收缩 80px：总计 140px，但封顶 105px
  const r2 = shortCtrl.onContentResize({ beforeContentHeight: 840, afterContentHeight: 760, clientHeight: 300, allowAbsorb: true });
  assert.equal(r2.shrinkBufferPx, 105);

  // 2. 高视口（clientHeight = 800 => 35% = 280px，受 160px 绝对上限封顶）
  const tallCtrl = createScrollAnchorController({ initialAutoFollow: true });
  const r3 = tallCtrl.onContentResize({ beforeContentHeight: 2000, afterContentHeight: 1780, clientHeight: 800, allowAbsorb: true });
  assert.equal(r3.shrinkBufferPx, 160);

  // 3. 内容增长先单向消费缓冲：先涨 50px -> 剩余 110px；再涨 150px -> 归零 0px
  const r4 = tallCtrl.onContentResize({ beforeContentHeight: 1780, afterContentHeight: 1830, clientHeight: 800, allowAbsorb: true });
  assert.equal(r4.shrinkBufferPx, 110);
  const r5 = tallCtrl.onContentResize({ beforeContentHeight: 1830, afterContentHeight: 1980, clientHeight: 800, allowAbsorb: true });
  assert.equal(r5.shrinkBufferPx, 0);

  // 4. 上滑无感裁减（含小数 scrollTop 向下取整防多裁 1px）
  const trimCtrl = createScrollAnchorController({ initialAutoFollow: true });
  trimCtrl.onContentResize({ beforeContentHeight: 1200, afterContentHeight: 1120, clientHeight: 500, allowAbsorb: true });
  assert.equal(trimCtrl.getState().shrinkBufferPx, 80);

  // 贴底时 scrollHeight = 1120 + 80 = 1200, scrollTop = 700
  trimCtrl.onScroll({ scrollTop: 700, scrollHeight: 1200, clientHeight: 500, nowMs: 10 });
  // 先模拟用户滚轮/触摸上滑意图，再改滚动位置：上滑 30.7px 到 scrollTop = 669.3 => belowViewport = 30.7 => 向下取整裁减 30px，剩余 50px
  trimCtrl.onUserScrollIntent("up");
  const trimRes = trimCtrl.onScroll({ scrollTop: 669.3, scrollHeight: 1200, clientHeight: 500, nowMs: 20 });
  assert.equal(trimRes.scrollingUp, true);
  assert.equal(trimRes.trimmedBufferPx, 30);
  assert.equal(trimRes.state.shrinkBufferPx, 50);
  assert.equal(trimRes.distanceFromBottom, 0);

  // 继续大幅上滑到 scrollTop = 400（DOM 应用新缓冲后 scrollHeight = 1120 + 50 = 1170）
  const trimAll = trimCtrl.onScroll({ scrollTop: 400, scrollHeight: 1170, clientHeight: 500, nowMs: 30 });
  assert.equal(trimAll.trimmedBufferPx, 50);
  assert.equal(trimAll.state.shrinkBufferPx, 0);
  assert.equal(trimAll.distanceFromBottom, 220);
  assert.equal(trimAll.state.showJumpToBottom, true);

  // 5. 未溢出视口时不吸收且立即清零
  const shortContentCtrl = createScrollAnchorController({ initialAutoFollow: true });
  shortContentCtrl.onContentResize({ beforeContentHeight: 1000, afterContentHeight: 920, clientHeight: 500, allowAbsorb: true });
  assert.equal(shortContentCtrl.getState().shrinkBufferPx, 80);
  shortContentCtrl.onContentResize({ beforeContentHeight: 920, afterContentHeight: 450, clientHeight: 500, allowAbsorb: true });
  assert.equal(shortContentCtrl.getState().shrinkBufferPx, 0);
});

test("scrollAnchor: allowAbsorb=false（切会话/折叠活动分组/Mermaid 切换/调宽/空态）与 jumpToBottom / onUserSendMessage 立即清零", () => {
  const controller = createScrollAnchorController({ initialAutoFollow: true });
  controller.onContentResize({ beforeContentHeight: 1500, afterContentHeight: 1410, clientHeight: 600, allowAbsorb: true });
  assert.equal(controller.getState().shrinkBufferPx, 90);

  // Mermaid 源码/图表切换或活动分组折叠：allowAbsorb = false 立即清零
  const mermaidRes = controller.onContentResize({ beforeContentHeight: 1410, afterContentHeight: 1300, clientHeight: 600, allowAbsorb: false });
  assert.equal(mermaidRes.shrinkBufferPx, 0);
  assert.equal(mermaidRes.bufferChanged, true);

  // 再次累积缓冲后退出跟随，即使在 !autoFollow 下遇到 allowAbsorb=false（如调宽）也必须立即清零
  controller.onContentResize({ beforeContentHeight: 1500, afterContentHeight: 1420, clientHeight: 600, allowAbsorb: true });
  assert.equal(controller.getState().shrinkBufferPx, 80);
  controller.onUserScrollIntent("up");
  assert.equal(controller.getState().autoFollow, false);
  controller.onContentResize({ beforeContentHeight: 1420, afterContentHeight: 1420, clientHeight: 600, allowAbsorb: false });
  assert.equal(controller.getState().shrinkBufferPx, 0);

  // jumpToBottom 与 onUserSendMessage：立即恢复 autoFollow=true、清零缓冲、隐藏回底按钮
  controller.onScroll({ scrollTop: 100, scrollHeight: 1500, clientHeight: 600, nowMs: 100 });
  assert.equal(controller.getState().showJumpToBottom, true);
  const jumped = controller.jumpToBottom();
  assert.equal(jumped.autoFollow, true);
  assert.equal(jumped.shrinkBufferPx, 0);
  assert.equal(jumped.showJumpToBottom, false);

  controller.onUserScrollIntent("up");
  controller.onScroll({ scrollTop: 100, scrollHeight: 1500, clientHeight: 600, nowMs: 200 });
  assert.equal(controller.getState().autoFollow, false);
  assert.equal(controller.getState().showJumpToBottom, true);
  const sent = controller.onUserSendMessage();
  assert.equal(sent.autoFollow, true);
  assert.equal(sent.shrinkBufferPx, 0);
  assert.equal(sent.showJumpToBottom, false);
});

test("scrollAnchor: canNestedVerticalScrollConsume 正确放行内部可滚动代码块/工具输出/任务清单，防止误解锁外层跟底", () => {
  const root = { tagName: "DIV", scrollHeight: 2000, clientHeight: 600, scrollTop: 1400, parentElement: null };
  const preNode = { tagName: "PRE", scrollHeight: 400, clientHeight: 200, scrollTop: 100, parentElement: root };
  const codeText = { tagName: "CODE", scrollHeight: 400, clientHeight: 400, scrollTop: 0, parentElement: preNode };
  const styleResolver = node => (node === preNode ? { overflowY: "auto", overscrollBehaviorY: "auto" } : { overflowY: "visible" });

  // 代码块中间位置：向上与向下均可继续内滚
  assert.equal(canNestedVerticalScrollConsume(codeText, root, -40, styleResolver), true);
  assert.equal(canNestedVerticalScrollConsume(codeText, root, 40, styleResolver), true);

  // 代码块已到顶部：向上滚动无法再消费，冒泡给外层；向下仍可消费
  const preAtTop = { ...preNode, scrollTop: 0 };
  const codeAtTop = { ...codeText, parentElement: preAtTop };
  assert.equal(
    canNestedVerticalScrollConsume(codeAtTop, root, -40, node => (node === preAtTop ? { overflowY: "auto" } : null)),
    false,
  );
  assert.equal(
    canNestedVerticalScrollConsume(codeAtTop, root, 40, node => (node === preAtTop ? { overflowY: "auto" } : null)),
    true,
  );

  // .tool-body / .turn-plan 配置 overscroll-behavior-y: contain 时，即使到顶也阻断链式冒泡
  const toolBody = {
    tagName: "DIV",
    scrollHeight: 300,
    clientHeight: 120,
    scrollTop: 0,
    parentElement: root,
    classList: { contains: cls => cls === "tool-body" },
  };
  assert.equal(
    canNestedVerticalScrollConsume(toolBody, root, -40, node => (node === toolBody ? { overflowY: "auto", overscrollBehaviorY: "contain" } : null)),
    true,
  );
});

test("flattenSidebarTree: 置顶分区顺序、置顶项目优先、折叠项目隐藏子会话与关键词搜索过滤", () => {
  const groups = [
    {
      id: "proj-normal",
      name: "Normal Repo",
      instanceId: "codex:win",
      backend: "codex",
      threads: [
        { id: "t-1", title: "Alpha setup", instanceId: "codex:win", backend: "codex" },
        { id: "t-2", title: "Beta pinned in group", pinned: true, instanceId: "codex:win", backend: "codex" },
      ],
    },
    {
      id: "proj-pinned",
      name: "Pinned Repo",
      pinned: true,
      instanceId: "claude:wsl",
      backend: "claude",
      threads: [
        { id: "t-3", title: "Claude refactor", instanceId: "claude:wsl", backend: "claude" },
        { id: "t-4", title: "Claude tests", instanceId: "claude:wsl", backend: "claude" },
      ],
    },
    {
      id: "proj-empty",
      name: "Empty Repo",
      instanceId: "codex:win",
      backend: "codex",
      threads: [],
    },
  ];

  const pinnedThreads = [{ id: "t-pin-ext", title: "Urgent incident", projectId: "proj-pinned", instanceId: "claude:wsl", backend: "claude" }];

  // 1. 基础展平：置顶分区最前（显式 pinnedThreads 优先，合并组内 pinned: true 并去重）-> 置顶项目 -> 普通项目 -> 空项目保留
  const basic = flattenSidebarTree(groups, { pinnedThreads });
  assert.deepEqual(
    basic.map(item => item.key),
    [
      "section:pinned",
      "pinned:t-pin-ext",
      "pinned:t-2",
      "project:proj-pinned",
      "thread:proj-pinned:t-3",
      "thread:proj-pinned:t-4",
      "project:proj-normal",
      "thread:proj-normal:t-1",
      "project:proj-empty",
    ],
  );
  assert.equal(basic[0]?.kind, "section");
  if (basic[0]?.kind === "section") {
    assert.equal(basic[0].count, 2);
  }
  // 校验置顶会话回填了所属项目名，且 depth 为 0；项目子会话 depth 为 1
  assert.equal(basic[1]?.kind === "thread" ? basic[1].projectName : null, "Pinned Repo");
  assert.equal(basic[1]?.kind === "thread" ? basic[1].depth : -1, 0);
  assert.equal(basic[4]?.kind === "thread" ? basic[4].depth : -1, 1);

  // 2. 折叠项目隐藏子会话，但保留项目标题行与准确可见 threadCount
  const withCollapsed = flattenSidebarTree(groups, {
    pinnedThreads,
    collapsedProjectIds: new Set(["proj-pinned"]),
  });
  assert.deepEqual(
    withCollapsed.map(item => item.key),
    ["section:pinned", "pinned:t-pin-ext", "pinned:t-2", "project:proj-pinned", "project:proj-normal", "thread:proj-normal:t-1", "project:proj-empty"],
  );
  const collapsedRow = withCollapsed.find(item => item.kind === "project" && item.projectId === "proj-pinned");
  assert.ok(collapsedRow && collapsedRow.kind === "project");
  assert.equal(collapsedRow.collapsed, true);
  assert.equal(collapsedRow.threadCount, 2);

  // 3. 搜索过滤（大小写不敏感，仅展示命中项与所属项目，自动隐藏空项目及无命中置顶分区）
  const searched = flattenSidebarTree(groups, {
    pinnedThreads,
    filter: "CLAUDE",
  });
  assert.deepEqual(
    searched.map(item => item.key),
    ["project:proj-pinned", "thread:proj-pinned:t-3", "thread:proj-pinned:t-4"],
  );

  // 4. 搜索命中置顶项时同步保留置顶分组
  const searchedPinned = flattenSidebarTree(groups, {
    pinnedThreads,
    filter: { query: "urgent" },
  });
  assert.deepEqual(
    searchedPinned.map(item => item.key),
    ["section:pinned", "pinned:t-pin-ext"],
  );

  // 5. 实例筛选：只看 claude:wsl
  const filteredByInstance = flattenSidebarTree(groups, {
    pinnedThreads,
    filter: { instanceIds: ["claude:wsl"] },
  });
  assert.deepEqual(
    filteredByInstance.map(item => item.key),
    ["section:pinned", "pinned:t-pin-ext", "project:proj-pinned", "thread:proj-pinned:t-3", "thread:proj-pinned:t-4"],
  );

  // 6. 置顶分区折叠：保留 section:pinned 标题行并准确计数，隐藏其下置顶会话行
  const collapsedPinned = flattenSidebarTree(groups, {
    pinnedThreads,
    pinnedSectionCollapsed: true,
  });
  assert.deepEqual(
    collapsedPinned.map(item => item.key),
    [
      "section:pinned",
      "project:proj-pinned",
      "thread:proj-pinned:t-3",
      "thread:proj-pinned:t-4",
      "project:proj-normal",
      "thread:proj-normal:t-1",
      "project:proj-empty",
    ],
  );
  assert.equal(collapsedPinned[0]?.kind === "section" ? collapsedPinned[0].collapsed : false, true);
  assert.equal(collapsedPinned[0]?.kind === "section" ? collapsedPinned[0].count : 0, 2);
});

test("flattenSidebarTree: 2,000 条会话性能压测（1,000+ < 3ms，2,000 条 < 10ms）与键唯一性校验", t => {
  const buildDataset = (projectCount, threadsPerProject) => {
    const groups = [];
    const pinnedThreads = [];
    for (let p = 0; p < projectCount; p++) {
      const threads = [];
      const projectId = `proj-${p}`;
      for (let t = 0; t < threadsPerProject; t++) {
        const id = `thread-${p}-${t}`;
        const thread = {
          id,
          title: `Session #${p}-${t} feature work ${t % 7 === 0 ? "urgent-fix" : "routine"}`,
          projectId,
          instanceId: p % 2 === 0 ? "codex:win" : "claude:wsl",
          backend: p % 2 === 0 ? "codex" : "claude",
          updatedAtMs: 1_700_000_000_000 + p * 1000 + t,
        };
        threads.push(thread);
        if (p < 3 && t < 5) {
          pinnedThreads.push(thread);
        }
      }
      groups.push({
        id: projectId,
        name: `Project Workspace ${p}`,
        pinned: p < 2,
        instanceId: p % 2 === 0 ? "codex:win" : "claude:wsl",
        backend: p % 2 === 0 ? "codex" : "claude",
        threads,
      });
    }
    return { groups, pinnedThreads };
  };

  const data1200 = buildDataset(24, 50); // 1,200 条会话
  const data2000 = buildDataset(40, 50); // 2,000 条会话
  const collapsed = new Set(["proj-5", "proj-12", "proj-20", "proj-31"]);

  // JIT 预热
  for (let i = 0; i < 5; i++) {
    flattenSidebarTree(data1200.groups, { pinnedThreads: data1200.pinnedThreads });
    flattenSidebarTree(data2000.groups, { pinnedThreads: data2000.pinnedThreads, collapsedProjectIds: collapsed });
  }

  // 1,200 条会话基准（要求 < 3ms）
  const t1Start = performance.now();
  const rows1200 = flattenSidebarTree(data1200.groups, { pinnedThreads: data1200.pinnedThreads });
  const elapsed1200Ms = performance.now() - t1Start;

  // 2,000 条会话全量展开压测（要求 < 10ms）
  const t2Start = performance.now();
  const rows2000Full = flattenSidebarTree(data2000.groups, { pinnedThreads: data2000.pinnedThreads });
  const elapsed2000FullMs = performance.now() - t2Start;

  // 2,000 条会话折叠 + 搜索过滤压测（要求 < 10ms）
  const t3Start = performance.now();
  const rows2000Filtered = flattenSidebarTree(data2000.groups, {
    pinnedThreads: data2000.pinnedThreads,
    collapsedProjectIds: collapsed,
    filter: "urgent-fix",
  });
  const elapsed2000FilteredMs = performance.now() - t3Start;

  // 精确数量校验：1 section + 15 pinned + 40 project + (2000 - 15) thread = 2041 行
  assert.equal(rows2000Full.length, 1 + 40 + 2000);
  assert.equal(rows1200.length, 1 + 24 + 1200);
  assert.ok(rows2000Filtered.length > 0);

  // 确定性与键唯一性校验
  const uniqueKeys = new Set(rows2000Full.map(item => item.key));
  assert.equal(uniqueKeys.size, rows2000Full.length);
  const rerun = flattenSidebarTree(data2000.groups, { pinnedThreads: data2000.pinnedThreads });
  assert.deepEqual(
    rerun.map(item => item.key),
    rows2000Full.map(item => item.key),
  );

  // 性能断言并记录实测诊断数据
  t.diagnostic(
    `flattenSidebarTree 实测耗时: 1,200条=${elapsed1200Ms.toFixed(3)}ms (<3ms), 2,000条全量=${elapsed2000FullMs.toFixed(3)}ms (<10ms), 2,000条折叠+搜索=${elapsed2000FilteredMs.toFixed(3)}ms (<10ms)`,
  );
  assert.ok(elapsed1200Ms < 3, `1,200 条会话扁平化耗时 ${elapsed1200Ms.toFixed(3)}ms，超过 3ms 预算`);
  assert.ok(elapsed2000FullMs < 10, `2,000 条会话全量扁平化耗时 ${elapsed2000FullMs.toFixed(3)}ms，超过 10ms 预算`);
  assert.ok(elapsed2000FilteredMs < 10, `2,000 条会话筛选扁平化耗时 ${elapsed2000FilteredMs.toFixed(3)}ms，超过 10ms 预算`);
});

test("UIP-0124 / UIP-0125 / UIP-0273：切会话隔离虚拟列表防重影与滞留高度，切回离底会话恢复 scrollTop 与回到底部按钮", () => {
  // 1. 行为验证：离底会话重挂载（initialAutoFollow: false）后经程序恢复至 scrollTop=320px，须同步显示回到底部按钮且保持非跟底
  const restoredCtrl = createScrollAnchorController({ initialAutoFollow: false });
  const seenStates = [];
  restoredCtrl.subscribe(next => seenStates.push(next));
  restoredCtrl.markProgrammaticScroll();
  restoredCtrl.syncScrollTop(320);
  const restoreRes = restoredCtrl.onScroll({ scrollTop: 320, scrollHeight: 8500, clientHeight: 700, nowMs: 1010 });
  assert.equal(restoreRes.isProgrammatic, true);
  assert.equal(restoreRes.state.autoFollow, false);
  assert.equal(restoreRes.state.showJumpToBottom, true, "切回离底 320px 会话须立即显现回到底部按钮");
  assert.equal(seenStates.at(-1)?.showJumpToBottom, true);

  // 2. 源码回归守卫：按 sessionKey 重挂载销毁旧测量缓存、会话隔离行键、快照恢复顺序早于首帧绘制与手机 760px 断点
  const vtlSrc = readFileSync(path.resolve(import.meta.dirname, "../apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(
    vtlSrc,
    /<VirtualizedTranscriptCore\s+key=\{props\.sessionKey \?\? "__default__"\}/,
    "切会话须按 sessionKey 销毁重建内部虚拟列表（UIP-0124/0125）",
  );
  assert.match(
    vtlSrc,
    /function buildScopedTranscriptItemKeys[\s\S]*?\$\{sessionKey\}\\u0000/,
    "行键须附带 sessionKey 前缀并消解同会话重名键碰撞（UIP-0124/0125）",
  );
  assert.match(
    vtlSrc,
    /function normalizeTranscriptScrollSnapshotKey[\s\S]*?endsWith\(":\$new"\)/,
    "阅读位置快照键须剥离 :bindingEpoch 并跳过 $new（UIP-0273）",
  );
  assert.match(vtlSrc, /virtualizer\.measure\(\)/, "就地切换 sessionKey 时须清空虚拟列表测量缓存（UIP-0125）");
  assert.match(
    vtlSrc,
    /const \[initialFollowOffset\] = useState\(\(\) => \{\s*if \(hasInitialDetachedRestore\) return Math\.max\(0,\s*resolvedInitialSnapshot\?\.scrollTop \?\? 0\);[\s\S]*?initialOffset:\s*initialFollowOffset/,
    "切回离底会话须以保存的 scrollTop 初始化虚拟列表偏移（UIP-0273）",
  );
  const subIdx = vtlSrc.indexOf("controller.subscribe(syncState)");
  const restoreIdx = vtlSrc.indexOf("applyDetachedScrollRestore(el, controller");
  assert.ok(subIdx > 0 && restoreIdx > subIdx, "controller.subscribe 的 useLayoutEffect 必须早于 applyDetachedScrollRestore，防止首帧按钮状态丢失");
  assert.match(vtlSrc, /syncState\(controller\.getState\(\)\)/, "订阅后须立即同步状态机快照");
  assert.match(vtlSrc, /max-\[760px\]:bottom-\[10px\]/, "手机 <=760px 断点 .scroll-to-bottom 底距须对齐基线 10px（UIP-0273 手机连带）");
});

test("R1-A 回归：VirtualizedTranscript 滚底锁防误破、ResponseSpacer 变量同帧与 VirtualizedSidebarList 无嵌套交互控件", () => {
  // 1) 运行时行为校验 @tanstack/virtual-core 内置跟随选项配置（替代源码选项正则）
  assert.deepEqual(
    buildTranscriptFollowOptions(true),
    { anchorTo: "end", followOnAppend: "auto", scrollEndThreshold: BOTTOM_SNAP_THRESHOLD_PX },
    "阶段 3 第 1 条跟随态必须启用 anchorTo=end、followOnAppend=auto 与 scrollEndThreshold",
  );
  assert.deepEqual(
    buildTranscriptFollowOptions(false),
    { anchorTo: "start", followOnAppend: false, scrollEndThreshold: BOTTOM_SNAP_THRESHOLD_PX },
    "阶段 3 第 1 条非跟随态必须切回 anchorTo=start、followOnAppend=false",
  );

  // 2) AST 边界校验：scrollToFn 唯一写入入口、isAtEnd 复用、无自研遗留跟底、ResponseSpacer 同帧变量
  const transcriptAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx").program;
  const executorAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/transcriptAnchorExecutor.ts").program;
  const followAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/transcriptFollowVirtualizer.ts").program;
  const sidebarListAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/VirtualizedSidebarList.tsx").program;

  let hasCustomScrollToProp = false;
  let hasPinScrollContainerRef = false;
  let hasDirectElementScrollCall = false;
  let hasShrinkBufferStyle = false;
  let hasUnconditionalScrollbarUp = false;
  walkAst(transcriptAst, node => {
    if (node.type === "Property" && node.key?.name === "scrollToFn" && getMemberChain(node.value)?.join(".") === "handleVirtualizerScrollTo") {
      hasCustomScrollToProp = true;
    }
    if (node.type === "Identifier" && node.name === "pinScrollContainerToBottom") {
      hasPinScrollContainerRef = true;
    }
    if (node.type === "CallExpression" && getMemberChain(node.callee)?.join(".") === "elementScroll") {
      hasDirectElementScrollCall = true;
    }
    if (
      node.type === "Property" &&
      node.key?.name === "height" &&
      node.value?.type === "Literal" &&
      node.value.value === "var(--messages-shrink-buffer, 0px)"
    ) {
      hasShrinkBufferStyle = true;
    }
    if (node.type === "IfStatement" && hasAstCall(node.test, "isVerticalScrollbarPointerDown")) {
      walkAst(node.consequent, inner => {
        if (
          inner.type === "CallExpression" &&
          getMemberChain(inner.callee)?.at(-1) === "onUserScrollIntent" &&
          inner.arguments?.[0]?.type === "Literal" &&
          inner.arguments[0].value === "up"
        ) {
          hasUnconditionalScrollbarUp = true;
        }
      });
    }
  });
  assert.equal(hasCustomScrollToProp, true, "VirtualizedTranscript 必须注入自定义 scrollToFn 保护动态高度测量不破 autoFollow");
  assert.equal(
    hasAstCall(transcriptAst, "createTranscriptVirtualizerScrollToFn"),
    true,
    "自定义 scrollToFn 必须经 createTranscriptVirtualizerScrollToFn -> writeTranscriptScrollTop 写入正文 scrollTop",
  );
  assert.equal(hasPinScrollContainerRef, false, "阶段 3 第 1 条替换后必须删除自研 pinScrollContainerToBottom");
  assert.equal(hasDirectElementScrollCall, false, "VirtualizedTranscript 不得绕过唯一写入函数直接调用 elementScroll");
  assert.equal(hasShrinkBufferStyle, true, "ResponseSpacer 必须直接消费 --messages-shrink-buffer 消除 1 帧脱节");
  assert.equal(hasUnconditionalScrollbarUp, false, "点击滚动条不得无条件按上滑解锁");

  let followCallsIsAtEnd = false;
  walkAst(followAst, node => {
    if (node.type === "CallExpression" && getMemberChain(node.callee)?.at(-1) === "isAtEnd") followCallsIsAtEnd = true;
  });
  assert.equal(followCallsIsAtEnd, true, "阶段 3 第 1 条必须使用 @tanstack/virtual-core 内置 isAtEnd()");

  let executorHasFollowSource = false;
  walkAst(executorAst, node => {
    if (
      node.type === "Property" &&
      !node.computed &&
      (node.key?.name === "source" || node.key?.value === "source") &&
      node.value?.type === "Literal" &&
      node.value.value === "follow"
    ) {
      executorHasFollowSource = true;
    }
  });
  assert.equal(executorHasFollowSource, false, "阶段 3 第 1 条替换后 transcriptAnchorExecutor 不得保留自研跟底写入分支");
  assert.equal(hasAstCall(executorAst, "readRealContentHeight"), true, "onContentResize 与 onScroll 必须统一使用 el.scrollHeight 坐标系");

  let optionDivCount = 0;
  let optionButtonCount = 0;
  let hasListBlurHandler = false;
  walkAst(sidebarListAst, node => {
    if (node.type !== "JSXOpeningElement") return;
    if (getJsxAttrString(node, "role") === "option") {
      const tag = getJsxTagName(node);
      if (tag === "button") optionButtonCount += 1;
      if (tag === "div") optionDivCount += 1;
    }
    if (getJsxAttrChain(node, "onBlur") === "handleListBlur") hasListBlurHandler = true;
  });
  assert.equal(optionButtonCount, 0, "侧栏行容器不得使用 <button role=option> 引发嵌套交互控件违规");
  assert.ok(optionDivCount > 0, "侧栏行容器必须使用 <div role=option tabIndex={...}>");
  assert.equal(hasListBlurHandler, true, "列表失焦时必须清除 pendingFocusKeyRef 防止后续滚动劫持焦点");
});

test("UIP-0092 / UIP-0093 回归：项目视图每组 5 条分页（project-load-more）与展开态空项目占位行（empty-project）", async () => {
  const { readFileSync } = await import("node:fs");
  const pathMod = await import("node:path");
  const repoRoot = pathMod.resolve(import.meta.dirname, "..");

  const groups = [
    {
      id: "proj-many",
      name: "sc_code",
      threads: Array.from({ length: 8 }, (_, idx) => ({ id: `t-${idx + 1}`, title: `Thread ${idx + 1}` })),
    },
    { id: "proj-empty", name: "ZeroOne", threads: [] },
  ];

  // 1) 非搜索态默认按 projectThreadLimit=5 截断并追加独立 project-load-more 行；空项目输出 empty-project 行
  const paged = flattenSidebarTree(groups, {
    projectThreadLimit: 5,
    emptyProjectHint: () => "暂无会话",
  });
  assert.deepEqual(
    paged.map(item => item.key),
    [
      "project:proj-many",
      "thread:proj-many:t-1",
      "thread:proj-many:t-2",
      "thread:proj-many:t-3",
      "thread:proj-many:t-4",
      "thread:proj-many:t-5",
      "load-more:proj-many",
      "project:proj-empty",
      "empty:proj-empty",
    ],
  );
  assert.equal(paged.filter(item => item.kind === "thread").length, 5, "project-load-more 与 empty-project 不得污染 thread 行计数");
  const loadMoreRow = paged.find(item => item.kind === "project-load-more");
  assert.ok(loadMoreRow && loadMoreRow.kind === "project-load-more");
  assert.equal(loadMoreRow.hiddenCount, 3);
  assert.equal(loadMoreRow.totalCount, 8);
  const emptyRow = paged.find(item => item.kind === "empty-project");
  assert.ok(emptyRow && emptyRow.kind === "empty-project");
  assert.equal(emptyRow.text, "暂无会话");

  // 2) 展开上限覆盖后撤掉 load-more；折叠态不输出 load-more / empty-project；搜索态不截断
  const expanded = flattenSidebarTree(groups, { projectThreadLimit: 5, expandedProjectLimits: { "proj-many": 10 }, emptyProjectHint: "暂无会话" });
  assert.equal(
    expanded.some(item => item.kind === "project-load-more"),
    false,
  );
  assert.equal(expanded.filter(item => item.kind === "thread").length, 8);

  const collapsed = flattenSidebarTree(groups, {
    projectThreadLimit: 5,
    collapsedProjectIds: ["proj-many", "proj-empty"],
    emptyProjectHint: "暂无会话",
  });
  assert.deepEqual(
    collapsed.map(item => item.key),
    ["project:proj-many", "project:proj-empty"],
  );

  const searched = flattenSidebarTree(groups, { projectThreadLimit: 5, filter: "Thread", emptyProjectHint: "暂无会话" });
  assert.equal(searched.filter(item => item.kind === "thread").length, 8);
  assert.equal(
    searched.some(item => item.kind === "project-load-more" || item.kind === "empty-project"),
    false,
  );

  // 3) VirtualizedSidebarList 结构契约：桌面 24px/12px、手机/无悬停 min-h-[40px] 与非交互 <small class="empty-project">
  const sidebarListSource = readFileSync(pathMod.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedSidebarList.tsx"), "utf8");
  assert.match(sidebarListSource, /if \(item\.kind === "empty-project"\) return false;/, "空项目提示行必须不可交互");
  assert.match(
    sidebarListSource,
    /data-row-kind="empty-project"[\s\S]*?<small className="empty-project[\s\S]*?px-6 py-\[7px\] text-\[0\.78571rem\]/,
    "空项目占位须对齐基线 <small class=empty-project>",
  );
  assert.match(
    sidebarListSource,
    /data-row-kind="project-load-more"[\s\S]*?data-project-expand-more=\{item\.projectId\}[\s\S]*?surface-mobile:min-h-\[40px\]/,
    "项目查看更多须保留独立行类与移动端 40px 触控高度（UI-045 surface-mobile 单一真源）",
  );
});

test("2026-12-18 回归（UI-021）：卡片折叠与 Mermaid 源码/图表切换接入非吸收信号（旧补丁行为已由 T1 场景 G/K 验证）", () => {
  const messageViewsAst = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx").program;
  const messageRowAst = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx").program;
  const paneAst = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx").program;
  const poolAst = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx").program;
  const markdownViewAst = loadPhase1Ast("apps/elves-workspace/src/engines/markdown/MarkdownView.tsx").program;
  const activityGroupAst = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx").program;
  const stepDetailsAst = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ActivityStepItemDetails.tsx").program;

  assert.equal(hasInterfaceProperty(messageViewsAst, "EditedFilesSummaryCardProps", "onToggleOpen"), true, "EditedFilesSummaryCard 须透出 onToggleOpen 回调");
  assert.equal(hasInterfaceProperty(markdownViewAst, "MarkdownViewProps", "onMermaidModeToggle"), true, "MarkdownView 须透出 onMermaidModeToggle 回调");

  const isActivityCallbackWithSource = (opening, attrName, expectedSource, calleePath = "props.onToggleActivity") => {
    const attr = getJsxAttr(opening, attrName);
    const expr = attr?.value?.type === "JSXExpressionContainer" ? unwrapTsExpr(attr.value.expression) : null;
    if (!expr) return false;
    if (getMemberPath(expr) === calleePath) return expectedSource === undefined;
    if (expr.type !== "ArrowFunctionExpression") return false;
    let matched = false;
    walkAst(expr.body, child => {
      if (matched || child.type !== "CallExpression" || getMemberPath(child.callee) !== calleePath) return;
      const arg0 = child.arguments?.[0];
      if (!expectedSource || (arg0?.type === "Literal" && arg0.value === expectedSource)) matched = true;
    });
    return matched;
  };
  let rowSummaryWired = false;
  let rowMarkdownWired = false;
  let rowActivityGroupWired = false;
  walkAst(messageRowAst, node => {
    if (node.type !== "JSXOpeningElement") return;
    const tag = getJsxTagName(node);
    if (tag === "EditedFilesSummaryCard" && isActivityCallbackWithSource(node, "onToggleOpen", "inline-toggle")) rowSummaryWired = true;
    if (tag === "MarkdownView" && isActivityCallbackWithSource(node, "onMermaidModeToggle", "inline-toggle")) rowMarkdownWired = true;
    if (
      tag === "ActivityGroup" &&
      isActivityCallbackWithSource(node, "onToggleOpen", "outer-group") &&
      getJsxAttrChain(node, "onToggleDetailOpen") === "props.onToggleActivityDetail"
    ) {
      rowActivityGroupWired = true;
    }
  });
  assert.equal(rowSummaryWired, true, "EditedFilesSummaryCard 展开/收起须接入 onToggleActivity 非吸收信号");
  assert.equal(rowMarkdownWired, true, "ConversationMessageRow 活动内说明 MarkdownView 须将 Mermaid 切换接入 onToggleActivity");
  assert.equal(rowActivityGroupWired, true, "ConversationMessageRow 须保持第 1 层走 onToggleActivity、第 2/3 层走 onToggleActivityDetail");

  let mermaidToggleInGuard = false;
  walkAst(markdownViewAst, node => {
    if (node.type !== "IfStatement") return;
    const test = unwrapTsExpr(node.test);
    const isAllowShrinkFalse =
      test?.type === "BinaryExpression" &&
      test.operator === "===" &&
      getMemberChain(test.left)?.join(".") === "options.allowShrinkAbsorb" &&
      test.right?.type === "Literal" &&
      test.right.value === false;
    if (isAllowShrinkFalse && hasAstCall(node.consequent, "callbacks.onMermaidModeToggle")) mermaidToggleInGuard = true;
  });
  assert.equal(mermaidToggleInGuard, true, "Mermaid 源码/图表手动切换须触发 onMermaidModeToggle 非吸收信号");

  // OPT-047：围栏代码块单块换行切换复用既有 onMermaidModeToggle（禁增新 prop），覆盖顶层 CodeBlockView 与嵌套 HtmlBlockView
  let codeWrapToggleWired = false;
  let htmlDelegationPassesWrapToggle = false;
  walkAst(markdownViewAst, node => {
    if (node.type === "JSXOpeningElement" && getJsxTagName(node) === "Button") {
      const hasWrapClass = node.attributes?.some(
        attr => attr.type === "JSXAttribute" && attr.name?.name === "className" && String(attr.value?.value ?? "").includes("code-wrap-toggle"),
      );
      if (hasWrapClass) codeWrapToggleWired = true;
    }
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "bindHtmlBlockCodeCopyDelegation") {
      if (node.arguments.length >= 3) htmlDelegationPassesWrapToggle = true;
    }
  });
  assert.equal(codeWrapToggleWired, true, "CodeBlockView 须渲染 code-wrap-toggle 换行按钮");
  assert.equal(htmlDelegationPassesWrapToggle, true, "HtmlBlockView 嵌套代码块委托须透传 onMermaidModeToggle 换行非吸收回调");

  let paneMarkdownWired = false;
  walkAst(paneAst, node => {
    if (
      node.type === "JSXOpeningElement" &&
      getJsxTagName(node) === "MarkdownView" &&
      isActivityCallbackWithSource(node, "onMermaidModeToggle", "inline-toggle", "rowProps.onToggleActivity")
    ) {
      paneMarkdownWired = true;
    }
  });
  assert.equal(paneMarkdownWired, true, "ConversationPane 正文 MarkdownView 须将 Mermaid 切换接入 onToggleActivity");

  // 长期回归：对齐基线 6072e9be6，第 2 层命令组 / 第 3 层工具明细展开收起须走 onToggleActivityDetail + preserveScrollResizeToken
  let activityPassesStepToggle = false;
  let activityPassesGroupToggle = false;
  walkAst(activityGroupAst, node => {
    if (node.type === "Property" && node.key?.name === "onToggleStep" && getMemberChain(node.value)?.join(".") === "detailToggleHandler") {
      activityPassesStepToggle = true;
    }
    if (node.type === "JSXOpeningElement" && getJsxTagName(node) === "CommandGroupBlock" && getJsxAttrChain(node, "onToggle") === "detailToggleHandler") {
      activityPassesGroupToggle = true;
    }
  });
  assert.equal(activityPassesStepToggle, true, "ActivityGroup 须将 detailToggleHandler 传入第 3 层步骤");
  assert.equal(activityPassesGroupToggle, true, "ActivityGroup 须将 detailToggleHandler 传入第 2 层 CommandGroupBlock");

  const toggleStepCalls = [];
  const collectToggleStepCalls = (node, ancestors) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) collectToggleStepCalls(item, ancestors);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.type === "CallExpression") {
      const calleePath = getMemberPath(node.callee);
      if (calleePath === "handlers.onToggleStep" || calleePath === "onToggleStep") {
        const enclosingSetter = ancestors.find(
          entry =>
            entry.node.type === "CallExpression" &&
            entry.viaKey === "arguments" &&
            /^(?:.+\.)?set[A-Z][A-Za-z0-9_]*$/.test(getMemberPath(entry.node.callee) ?? ""),
        );
        toggleStepCalls.push({
          calleePath,
          insideStateSetter: Boolean(enclosingSetter),
          setterName: enclosingSetter ? getMemberPath(enclosingSetter.node.callee) : null,
        });
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "raw" || key === "span") continue;
      ancestors.push({ node, viaKey: key });
      collectToggleStepCalls(node[key], ancestors);
      ancestors.pop();
    }
  };
  collectToggleStepCalls(stepDetailsAst, []);
  assert.ok(toggleStepCalls.length >= 1, "ActivityStepItemDetails 必须至少有一处 onToggleStep 调用");
  assert.equal(
    toggleStepCalls.every(hit => !hit.insideStateSetter),
    true,
    `ActivityStepItemDetails 展开/收起的所有 onToggleStep 调用均不得位于 React state setter 回调内（违规调用：${toggleStepCalls
      .filter(hit => hit.insideStateSetter)
      .map(hit => hit.setterName)
      .join(", ")}）`,
  );

  let poolPassesPreserveToken = false;
  walkAst(poolAst, node => {
    if (
      node.type === "JSXOpeningElement" &&
      getJsxTagName(node) === "VirtualizedTranscript" &&
      getJsxAttrChain(node, "preserveScrollResizeToken") === "state.preserveScrollResizeToken"
    ) {
      poolPassesPreserveToken = true;
    }
  });
  assert.equal(poolPassesPreserveToken, true, "MainTranscriptKeepAlivePool 须向 VirtualizedTranscript 透传 preserveScrollResizeToken");
});

test("长期回归（对齐基线 6072e9be6）：markNonAbsorbingChange({ preserveScroll: true }) 清零收缩缓冲且跳过该次贴底滚动", () => {
  const prevHtmlElement = globalThis.HTMLElement;
  const prevResizeObserver = globalThis.ResizeObserver;
  let roCallback = null;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  try {
    let scrollHeight = 2000;
    let row1Height = 200;
    const scrollEl = {
      isConnected: true,
      scrollTop: 1400,
      get scrollHeight() {
        return scrollHeight;
      },
      clientHeight: 600,
      clientWidth: 900,
      style: { setProperty() {}, removeProperty() {} },
      getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 900, width: 900, height: 600 }),
    };
    const row1 = createStreamingAssistantRow({ getHeight: () => row1Height, getTop: () => 100, getWidth: () => 900 });
    const listEl = { isConnected: true, clientWidth: 900, children: [row1], querySelector: () => null };
    const controller = createScrollAnchorController({ initialAutoFollow: true });
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => scrollEl,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 1, isStreamingOrRunning: true }),
    });
    const followHarness = attachLibraryFollowHarness({
      scrollEl,
      controller,
      anchorExecutor: executor,
      getItemHeights: () => [scrollHeight],
    });

    executor.attach();
    executor.observeRow(row1);
    // 先形成 50px 收缩缓冲（首次测量后，正在输出行真实高度同步缩减 50px）
    scrollHeight = 1950;
    roCallback([{ target: row1 }]);
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    scrollHeight = 1900;
    row1Height = 150;
    roCallback([{ target: row1 }]);
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    assert.equal(controller.getState().shrinkBufferPx, 50);
    const beforeExpandTop = scrollEl.scrollTop;

    // 1) 第 2/3 层展开：清零缓冲 + 保持 autoFollow=true + 跳过本次库自带贴底滚动
    executor.markNonAbsorbingChange({ preserveScroll: true });
    scrollHeight = 2600;
    roCallback([{ target: row1 }]);
    followHarness.virtualizer.resizeItem(0, 2600);
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    assert.equal(controller.getState().shrinkBufferPx, 0, "展开第 2/3 层须立即清零收缩缓冲");
    assert.equal(controller.getState().autoFollow, true, "对齐基线：展开第 2/3 层不得改写 autoFollow");
    assert.equal(scrollEl.scrollTop, beforeExpandTop, "展开第 2/3 层不得跳转到页面最底部");

    // 2) 后续流式新内容到达（未传 preserveScroll）：仍按库自带跟随贴底
    scrollHeight = 2720;
    roCallback([{ target: row1 }]);
    followHarness.virtualizer.resizeItem(0, 2720);
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    assert.equal(scrollEl.scrollTop, 2120, "后续流式内容到达仍须正常跟随贴底");

    // 3) 第 1 层 activity-group 普通 markNonAbsorbingChange()：清缓冲且照常贴底
    executor.markNonAbsorbingChange();
    scrollHeight = 2900;
    roCallback([{ target: row1 }]);
    followHarness.virtualizer.resizeItem(0, 2900);
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    assert.equal(scrollEl.scrollTop, 2300, "未传 preserveScroll 的第 1 层展开仍对齐基线贴底");

    followHarness.dispose();
    executor.dispose();
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
  }
});

const A5_BASE_INPUT = {
  hasItems: true,
  widthChanged: false,
  inLayoutMotion: false,
  isPostLayoutMotionAlign: false,
  nonAbsorbingTokenTriggered: false,
  hasNewlyMeasuredRows: false,
  isStreamingOrRunning: true,
};

test("T2 A5 判定表行 1：滚动容器或列表宽度变化 >= 1px 时不吸收并清零收缩缓冲", () => {
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, widthChanged: true }), "clear");
});

test("T2 A5 判定表行 2：处在推栏模式中或 endLayoutMotion() 对齐时不吸收并清零收缩缓冲", () => {
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, inLayoutMotion: true }), "clear");
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, isPostLayoutMotionAlign: true }), "clear");
});

test("T2 A5 判定表行 3：nonAbsorbingResizeToken 变化后的首次排版（活动分组/任务清单/已编辑文件/Mermaid 切换）不吸收并清零", () => {
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, nonAbsorbingTokenTriggered: true }), "clear");
});

test("T2 A5 判定表行 4：本回调里新挂载行的首次测量差跳过吸收，不把首次测量误差吸收进缓冲", () => {
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, hasNewlyMeasuredRows: true }), "skip_absorb");
});

test("T2 A5 判定表行 5：已测量行在流式输出或执行中变矮允许按原规则吸收，静止历史与空态清零", () => {
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT }), "absorb");
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, isStreamingOrRunning: false }), "clear");
  assert.equal(decideShrinkBufferPolicy({ ...A5_BASE_INPUT, hasItems: false }), "clear");
});

test("T2 锚定执行器：模拟 ResizeObserver 下跟随贴底、阅读锚点稳定、慢帧程序滚动回声保护、留白扣减与宽度变化清零缓冲", async () => {
  const prevHtmlElement = globalThis.HTMLElement;
  const prevResizeObserver = globalThis.ResizeObserver;
  let roCallback = null;
  const observedSet = new Set();

  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe(el) {
      observedSet.add(el);
    }
    unobserve(el) {
      observedSet.delete(el);
    }
    disconnect() {
      observedSet.clear();
    }
  };

  try {
    let scrollHeight = 2000;
    let clientWidth = 900;
    let rowTopDoc = 500;
    let row1Height = 200;
    const appliedBuffers = [];
    const scrollStyleMap = new Map();
    const scrollEl = {
      isConnected: true,
      scrollTop: 1400,
      get scrollHeight() {
        return scrollHeight;
      },
      clientHeight: 600,
      get clientWidth() {
        return clientWidth;
      },
      style: {
        setProperty(k, v) {
          scrollStyleMap.set(k, String(v));
          if (k === "--messages-shrink-buffer") appliedBuffers.push(v);
        },
        removeProperty(k) {
          scrollStyleMap.delete(k);
          if (k === "--messages-shrink-buffer") appliedBuffers.push("");
        },
        getPropertyValue(k) {
          return scrollStyleMap.get(k) ?? "";
        },
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 600, left: 0, right: clientWidth, width: clientWidth, height: 600 };
      },
    };
    const row1 = createStreamingAssistantRow({
      getHeight: () => row1Height,
      getTop: () => rowTopDoc - scrollEl.scrollTop,
      getWidth: () => clientWidth,
    });
    const listEl = {
      isConnected: true,
      get clientWidth() {
        return clientWidth;
      },
      children: [row1],
      querySelector: () => null,
    };

    const controller = createScrollAnchorController({ initialAutoFollow: true });
    let isStreamingOrRunning = true;
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => scrollEl,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 2, isStreamingOrRunning }),
    });
    const followHarness = attachLibraryFollowHarness({
      scrollEl,
      controller,
      anchorExecutor: executor,
      getItemHeights: () => [scrollHeight],
    });

    executor.attach();
    executor.observeRow(row1);
    assert.equal(observedSet.has(scrollEl), true);
    assert.equal(observedSet.has(listEl), true);
    assert.equal(observedSet.has(row1), true);

    // 1) 新挂载行首次测量差回缩：不吸收进收缩缓冲，但库自带跟随保持贴底
    scrollHeight = 1940;
    row1Height = 200;
    roCallback([{ target: row1 }]);
    followHarness.virtualizer.resizeItem(0, 1940);
    assert.equal(controller.getState().shrinkBufferPx, 0, "首次测量行回缩不得吸收进收缩缓冲");
    assert.equal(scrollEl.scrollTop, 1340, "跟随模式下必须同步贴底");

    // 2) 已测量行在流式输出中再次变矮（行真实高度同步缩减 60px）：按规则吸收进收缩缓冲
    scrollHeight = 1880;
    row1Height = 140;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 60, "流式态已测量行变矮应吸收 60px 收缩缓冲");

    // 2.5) OPT-042 5.2：收缩缓冲可见高度与真实正文高度均须扣掉停靠留白
    // clientHeight=600 扣掉 200px 留白后可见高 400px，吸收上限 floor(400 * 0.35) = 140px（而非 160px）；
    // 仅留白缩减（scrollHeight 与 reserve 同降 120px、真实正文高不变）不得误吸收进收缩缓冲。
    const { writeDockReservePx } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/dockReserve.ts");
    controller.jumpToBottom();
    writeDockReservePx(scrollEl, 200);
    scrollHeight = 2200; // 真实正文高 = 2200 - 200 = 2000
    row1Height = 320;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 0);
    // 仅留白减少 120px（200 -> 80），scrollHeight 同步降为 2080，真实正文高仍为 2000：不得吸收收缩缓冲
    writeDockReservePx(scrollEl, 80);
    scrollHeight = 2080;
    roCallback([{ target: scrollEl }]);
    assert.equal(controller.getState().shrinkBufferPx, 0, "留白缩小导致 scrollHeight 变小时不得误吸收为收缩缓冲");
    // 留白恢复 200px 后真实内容骤缩 160px（行高 320 -> 160）：受扣留白后可见高 400px 的 35% 封顶 140px
    writeDockReservePx(scrollEl, 200);
    scrollHeight = 2200;
    roCallback([{ target: scrollEl }]);
    scrollHeight = 2040;
    row1Height = 160;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 140, "扣掉 200px 留白后有效可见高 400px，收缩缓冲上限须为 140px");
    writeDockReservePx(scrollEl, 0);
    scrollHeight = 1880;
    row1Height = 140;

    // 3) 宽度变化 >= 1px：立即清零收缩缓冲并经库自带跟随贴底
    clientWidth = 720;
    scrollHeight = 2050;
    roCallback([{ target: scrollEl }]);
    followHarness.emitRect();
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    assert.equal(controller.getState().shrinkBufferPx, 0, "宽度变化必须立即清零收缩缓冲");
    assert.equal(scrollEl.scrollTop, 1450, "宽度变化增高后跟随模式必须同步贴底");

    // 4) 切为阅读模式并验证阅读锚点捕获、对齐与迟到程序滚动回声不覆写锚点
    controller.onUserScrollIntent("up");
    executor.onUserScrollIntent();
    scrollEl.scrollTop = 420;
    executor.onUserScrollSettled();
    const captured = captureFirstVisibleRowAnchor(scrollEl, listEl);
    assert.deepEqual(captured, { rowId: "row-1", topOffsetPx: 80 });
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-1", topOffsetPx: 80 });

    // 上方内容前插 +120px 导致 row-1 下移至 620 → RO 同步补偿 scrollTop +120 至 540
    rowTopDoc = 620;
    scrollHeight = 2170;
    roCallback([{ target: listEl }]);
    assert.equal(scrollEl.scrollTop, 540, "阅读模式下排版变化必须将锚点行拉回原顶边距离");

    // 模拟慢帧下迟到的程序滚动 scroll 回声（scrollTop 仍为 540，但此时假设下一帧尚未 RO 前 row 已暂时移位）：不得覆写既有锚点
    rowTopDoc = 700;
    executor.onUserScrollSettled();
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-1", topOffsetPx: 80 }, "迟到程序滚动回声不得覆写阅读锚点");

    // 真实用户滚动后应刷新锚点
    executor.onUserScrollIntent();
    scrollEl.scrollTop = 580;
    executor.onUserScrollSettled();
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-1", topOffsetPx: 120 });

    followHarness.dispose();
    executor.unobserveRow(row1);
    assert.equal(observedSet.has(row1), false);
    executor.dispose();
    assert.equal(observedSet.size, 0);
    assert.ok(appliedBuffers.length > 0);
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
  }
});

test("[LP-0149] 非切页 ResizeObserver 容器高度缩至 0 再恢复正常高度时保持原 scrollTop 与阅读锚点", () => {
  let clientHeight = 500;
  withMockAnchorEnv({ width: 680, height: 500, initialTop: 640, initialHeight: 2400, getClientHeight: () => clientHeight }, env => {
    const row1 = {
      ...env.buildNode(1, "row-mid", () => 700, 200),
      getBoundingClientRect: () => ({
        top: clientHeight > 0 ? 700 - env.getTop() : 0,
        bottom: clientHeight > 0 ? 900 - env.getTop() : 0,
        left: 0,
        right: 680,
        width: 680,
        height: clientHeight > 0 ? 200 : 0,
      }),
    };
    const listEl = { isConnected: true, clientWidth: 680, children: [row1], querySelector: () => null };
    const controller = createScrollAnchorController({ initialAutoFollow: false });
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 10, isStreamingOrRunning: false }),
    });

    executor.attach();
    executor.onUserScrollSettled();
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-mid", topOffsetPx: 60 });

    // 非切页隐藏：容器高度缩至 0 且浏览器强制归零 scrollTop
    clientHeight = 0;
    env.setTotalHeight(0);
    env.setTop(0);
    env.triggerResize([{ target: env.scroller }]);
    executor.onUserScrollSettled();
    assert.equal(controller.getState().autoFollow, false, "高度归零期间不得误切回跟底模式");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-mid", topOffsetPx: 60 }, "高度归零期间不得清除阅读锚点");

    // 恢复正常高度：必须还原原 scrollTop=640 并保持阅读态
    clientHeight = 500;
    env.setTotalHeight(2400);
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(env.getTop(), 640, "容器从 0 高度恢复正常高度后必须保持原 scrollTop=640");
    assert.equal(controller.getState().autoFollow, false, "恢复后仍保持阅读态");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-mid", topOffsetPx: 60 });

    // 源码守卫：VirtualizedTranscript handleScroll 同步拦截 clientHeight <= 0
    const vtSrc = readFileSync(path.resolve(import.meta.dirname, "..", "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
    assert.match(vtSrc, /if\s*\(\s*el\.clientHeight\s*<=\s*0\s*\)\s*return;/, "VirtualizedTranscript handleScroll 须忽略零高度触发的归零滚动");

    executor.dispose();
  });
});

test("transcriptAnchorExecutor: 编程式跳转期间禁止陈旧 readingAnchor 拉回，居中计算扣减留白，并支持 syncBaseline 指定目标行锚定", async () => {
  const { writeDockReservePx } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/dockReserve.ts");
  withMockAnchorEnv({ width: 900, height: 800, initialTop: 0, initialHeight: 20000 }, env => {
    let row0TopDoc = 72;
    let targetTopDoc = 14800;
    const row0 = env.buildNode(0, "row-0", () => row0TopDoc, 120);
    const targetRow = env.buildNode(81, "row-target", () => targetTopDoc, 160);
    const listEl = { isConnected: true, clientWidth: 900, children: [row0, targetRow], querySelector: () => null };

    const controller = createScrollAnchorController({ initialAutoFollow: false });
    let resizeHookCalls = 0;
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 90, isStreamingOrRunning: false }),
      onProgrammaticNavResize: () => {
        resizeHookCalls += 1;
        return true;
      },
    });

    executor.attach();
    executor.onUserScrollSettled();
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-0", topOffsetPx: 72 });

    // 验证居中公式与贴顶/贴底钳位，以及 OPT-042 5.2 存在停靠留白时的可见区居中扣减
    assert.equal(computeCenteredScrollTopForElement(env.scroller, targetRow), 14480);
    writeDockReservePx(env.scroller, 160);
    // 可见高 = 800 - 160 = 640，centerPad = (640 - 160) / 2 = 240 => 14800 - 240 = 14560
    assert.equal(computeCenteredScrollTopForElement(env.scroller, targetRow), 14560, "存在 160px 留白时目标居中须扣掉留白落在可见区中心");
    writeDockReservePx(env.scroller, 0);
    targetTopDoc = 40;
    assert.equal(computeCenteredScrollTopForElement(env.scroller, targetRow), 0);
    targetTopDoc = 19950;
    assert.equal(computeCenteredScrollTopForElement(env.scroller, targetRow), 19200);
    targetTopDoc = 14800;

    // 发起编程式跳转：滚到目标消息居中处 14480，即使 row-0 仍留在 DOM，RO 也绝不能把 scrollTop 拽回 0
    controller.beginProgrammaticNavigation({ smooth: false });
    executor.clearReadingAnchor();
    env.scroller.scrollTop = 14480;
    env.setTotalHeight(20500);
    env.triggerResize([{ target: listEl }]);
    assert.equal(resizeHookCalls, 1, "编程式跳转期间 RO 应调用 onProgrammaticNavResize 推进目标收敛");
    assert.equal(env.scroller.scrollTop, 14480, "编程式跳转期间绝不能被陈旧 readingAnchor 拉回原位置 0");
    assert.equal(executor.getReadingAnchor(), null, "未显式 syncBaseline 前不得误抓过渡态第 0 行");

    // 居中完成后锁定目标行本身作为 readingAnchor（即使仍在 160ms 保护期内，RO 也不得清空该目标锚点）；
    // 模拟目标上方未测量 overscan 行变高把文档下移 500px，目标行须在保护期内与保护期后都纹丝不动。
    executor.syncBaseline("row-target");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-target", topOffsetPx: 320 });
    row0TopDoc = 72;
    targetTopDoc = 15300;
    env.setTotalHeight(21000);
    env.triggerResize([{ target: listEl }]);
    assert.equal(env.scroller.scrollTop, 14980, "编程式跳转保护期内上方未测量行变高后须继续维持刚居中的目标行纹丝不动");
    controller.clearProgrammaticNavigation();
    targetTopDoc = 15700;
    env.setTotalHeight(21400);
    env.triggerResize([{ target: listEl }]);
    assert.equal(env.scroller.scrollTop, 15380, "保护期结束后上方行变高仍须维持刚居中的目标行纹丝不动");

    executor.dispose();
  });
});

test("2026-12-21 回归：useTranscriptSessionEffects 显式接收 cancelPendingJumpRef，杜绝发送消息 userSendSignal 递增抛出 ReferenceError 卸载 #root", () => {
  const vtAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx").program;
  const fnNode = findFunctionDeclaration(vtAst, "useTranscriptSessionEffects");
  assert.ok(fnNode, "须能定位顶层 useTranscriptSessionEffects 函数声明");
  const firstParam = fnNode.params?.[0];
  assert.equal(firstParam?.type, "ObjectPattern", "useTranscriptSessionEffects 首参须为解构对象");
  const hasDestructuredProp = (firstParam.properties ?? []).some(prop => prop.type === "Property" && prop.key?.name === "cancelPendingJumpRef");
  assert.equal(hasDestructuredProp, true, "顶层 useTranscriptSessionEffects 必须在解构形参中接收 cancelPendingJumpRef");
  const paramTypeLiteral = firstParam.typeAnnotation?.typeAnnotation;
  assert.equal(paramTypeLiteral?.type, "TSTypeLiteral", "useTranscriptSessionEffects 首参必须具备对象字面量类型签名");
  const cancelRefTypeProp = (paramTypeLiteral.members ?? []).find(
    member => member.type === "TSPropertySignature" && !member.computed && member.key?.type === "Identifier" && member.key.name === "cancelPendingJumpRef",
  );
  assert.ok(cancelRefTypeProp, "useTranscriptSessionEffects 类型签名必须显式声明 cancelPendingJumpRef");
  assert.equal(cancelRefTypeProp.readonly, true, "cancelPendingJumpRef 参数类型属性须为 readonly");
  assert.equal(cancelRefTypeProp.optional, false, "cancelPendingJumpRef 参数类型属性不得为可选");
  const cancelRefValueType = cancelRefTypeProp.typeAnnotation?.typeAnnotation;
  assert.equal(cancelRefValueType?.type, "TSTypeLiteral", "cancelPendingJumpRef 类型须为 { readonly current: (() => void) | null }");
  const currentTypeProp = (cancelRefValueType.members ?? []).find(
    member => member.type === "TSPropertySignature" && !member.computed && member.key?.type === "Identifier" && member.key.name === "current",
  );
  assert.ok(currentTypeProp, "cancelPendingJumpRef 类型须声明 current 属性");
  assert.equal(currentTypeProp.readonly, true, "cancelPendingJumpRef.current 须为 readonly");
  assert.equal(currentTypeProp.optional, false, "cancelPendingJumpRef.current 不得为可选");
  const currentUnionType = currentTypeProp.typeAnnotation?.typeAnnotation;
  assert.equal(currentUnionType?.type, "TSUnionType", "cancelPendingJumpRef.current 须为 (() => void) | null 联合类型");
  const unwrapTsType = typeNode => {
    let cur = typeNode;
    while (cur?.type === "TSParenthesizedType") cur = cur.typeAnnotation;
    return cur;
  };
  const unionMembers = (currentUnionType.types ?? []).map(unwrapTsType);
  assert.equal(unionMembers.length, 2, "cancelPendingJumpRef.current 联合类型须包含 (() => void) 与 null 两项");
  assert.equal(
    unionMembers.some(
      t => t?.type === "TSFunctionType" && (t.params?.length ?? 0) === 0 && unwrapTsType(t.returnType?.typeAnnotation)?.type === "TSVoidKeyword",
    ),
    true,
    "cancelPendingJumpRef.current 须包含 () => void 函数分支",
  );
  assert.equal(
    unionMembers.some(t => t?.type === "TSNullKeyword"),
    true,
    "cancelPendingJumpRef.current 须包含 null 分支",
  );
  assert.equal(hasAstCall(fnNode.body, "cancelPendingJumpRef.current"), true, "useTranscriptSessionEffects 须调用 cancelPendingJumpRef.current");

  let callArgHasProp = false;
  walkAst(vtAst, node => {
    if (node.type === "CallExpression" && getMemberChain(node.callee)?.join(".") === "useTranscriptSessionEffects") {
      if (getObjectProp(node.arguments?.[0], "cancelPendingJumpRef")) callArgHasProp = true;
    }
  });
  assert.equal(callArgHasProp, true, "VirtualizedTranscriptCore 调用 useTranscriptSessionEffects 时必须显式传入 cancelPendingJumpRef");
});

test("2026-12-21 回归（安卓远程会话上滑跳变）：程序滚动抑制仅吸收目标落点回声并放行触屏惯性、上滑脱附即刻捕获锚点、钳制边界同步刷新锚点与移动端输入栏渐进折叠", () => {
  // 1) scrollAnchor: 精确吸收目标回声（含 maxScrollTop 收缩钳制，不依赖 120ms 窗口），但立即放行偏离 >1.5px 的安卓触屏惯性滚动
  const ctrl = createScrollAnchorController({ initialAutoFollow: false });
  ctrl.markProgrammaticScroll();
  ctrl.syncScrollTop(4200);

  const echoRes = ctrl.onScroll({ scrollTop: 4201, scrollHeight: 5000, clientHeight: 800, nowMs: 1500 });
  assert.equal(echoRes.isProgrammatic, true, "<=1.5px 的程序写入回声必须被吸收（即使超过旧 120ms 窗口）");

  // 若真实内容回缩使 maxScrollTop（scrollHeight - clientHeight = 4170）低于原目标 4200，浏览器钳制回声仍视为程序滚动，不误判为用户上滑
  const clampedEchoRes = ctrl.onScroll({ scrollTop: 4170, scrollHeight: 4970, clientHeight: 800, nowMs: 1524 });
  assert.equal(clampedEchoRes.isProgrammatic, true, "maxScrollTop 收缩引发的贴底钳制回声不得误判为用户滚动");

  // 安卓手指离开屏幕后的合成器惯性继续上滑至 4110（偏离 60px > 1.5px），必须立即解除抑制并作为真实用户上滑结算
  const flingRes = ctrl.onScroll({ scrollTop: 4110, scrollHeight: 4970, clientHeight: 800, nowMs: 1536 });
  assert.equal(flingRes.isProgrammatic, false, "触屏惯性偏离程序目标 >1.5px 时必须立即放行以刷新阅读锚点");
  assert.equal(flingRes.scrollingUp, true);

  // 2) transcriptAnchorExecutor: 当目标补偿触发顶部/底部钳制（wasClamped=true）且 scrollTop 已在边界（wrote=false）时，仍须刷新 readingAnchor 清零幽灵债务
  withMockAnchorEnv({ width: 390, height: 800, initialTop: 0, initialHeight: 4000 }, env => {
    let row0DocTop = 0;
    let row1DocTop = 180;
    const row0 = env.buildNode(0, "r0", () => row0DocTop, 180);
    const row1 = env.buildNode(1, "r1", () => row1DocTop, 260);
    const listEl = { isConnected: true, clientWidth: 390, children: [row0, row1], querySelector: () => null };
    const execCtrl = createScrollAnchorController({ initialAutoFollow: false });
    const executor = createTranscriptAnchorExecutor({
      controller: execCtrl,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 12, isStreamingOrRunning: false }),
    });
    executor.attach();
    executor.syncBaseline("r1");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r1", topOffsetPx: 180 });

    // r0 高度从 180 缩至 60（r1DocTop=60，delta=-120，rawTarget=-120 被钳制到 0，由于 scrollTop 本就是 0，wrote=false）
    row1DocTop = 60;
    env.setTotalHeight(3880);
    env.triggerResize([{ target: listEl }]);
    assert.equal(env.getTop(), 0);
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r0", topOffsetPx: 0 }, "钳制在顶部边界未实际写 scrollTop 时也必须刷新锚点消除残留债务");

    // 随后用户滚到 scrollTop=90（handleScroll 触发 onUserScrollSettled）且发生容器尺寸微调，稳定维持 90 不跳变
    env.setTop(90);
    const userRes = execCtrl.onScroll({ scrollTop: 90, scrollHeight: env.scroller.scrollHeight, clientHeight: 800, nowMs: 2000 });
    assert.equal(userRes.isProgrammatic, false);
    executor.onUserScrollSettled();
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(env.getTop(), 90, "消除钳制残留债务后后续滚动与 ResizeObserver 不得发生反向跳变");
    executor.dispose();
  });

  // 3) 源码契约（OPT-042 5.4）：上滑意图同步捕获首帧阅读锚点，收放变量仅在 data-scroll-collapse="enabled" 下消费（替换旧 max-[760px]: 条件），绝不回退 0fr
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const vtSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(
    vtSrc,
    /function applyUserScrollIntentWithAnchor[\s\S]*?direction === "up" && wasFollowing && !nextState\.autoFollow[\s\S]*?anchorExecutor\.onUserScrollSettled\(\)/,
    "从跟底态首次上滑脱附瞬间必须同步捕获阅读锚点，消除首帧 scroll 前的锚点真空期",
  );
  const bodyPartsSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/ComposerBodyParts.tsx"), "utf8");
  const promptControlsSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx"), "utf8");
  const appSheet = loadUiStylesheet("app-workspace");
  assert.doesNotMatch(
    bodyPartsSrc,
    /max-\[760px\]:grid-rows-\[var\(--composer-rows,1fr\)\]/,
    "OPT-042 5.4 要求用 data-scroll-collapse=enabled 替换 max-[760px]: 条件",
  );
  assert.doesNotMatch(bodyPartsSrc, /var\(--composer-rows,0fr\)/, "严禁按 React 异步状态切换 0fr 回退引发 75px->0px->80px 重复缩放跳动");
  assert.doesNotMatch(
    promptControlsSrc,
    /max-\[760px\]:mt-\[var\(--composer-toolbar-gap,6px\)\]/,
    "工具栏间距不再按 max-[760px]: 直接消费，改由 data-scroll-collapse=enabled 门控",
  );
  assert.equal(
    appSheet.hasDeclaration('.conversation-pane[data-scroll-collapse="enabled"] .composer-input', "grid-template-rows", /var\(--composer-rows,\s*1fr\)/),
    true,
    "编辑区收放必须由 data-scroll-collapse=enabled 门控并静态绑定 var(--composer-rows, 1fr) 安全回退",
  );
  assert.equal(
    appSheet.hasDeclaration(
      '.conversation-pane[data-scroll-collapse="enabled"] .composer:not(.is-compact-for-approval) .composer-toolbar',
      "margin-top",
      /var\(--composer-toolbar-gap,\s*6px\)/,
    ),
    true,
    "工具栏间距必须由 data-scroll-collapse=enabled 门控并静态绑定 var(--composer-toolbar-gap, 6px) 零跳变",
  );
});

test("2026-12-21 边界加固回归：同帧未结算用户滚动与 ResizeObserver 排版位移正交分离、滚出视口锚点即刻晋升、无锚点时不误跳慢帧回声与移动端折叠非有限数值防护", async () => {
  const { applyMobileComposerRevealStyle, createComposerScrollController } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/conversation/useMobileComposerScroll.ts",
  );

  withMockAnchorEnv({ width: 390, height: 800, initialTop: 4300, initialHeight: 9000 }, env => {
    let r19DocTop = 4000;
    let r19Height = 250;
    let r20DocTop = 4250;
    const r20Height = 300;
    const row19 = env.buildNode(
      19,
      "r19",
      () => r19DocTop,
      () => r19Height,
    );
    const row20 = env.buildNode(
      20,
      "r20",
      () => r20DocTop,
      () => r20Height,
    );
    const listEl = { isConnected: true, clientWidth: 390, children: [row19, row20], querySelector: () => null };

    const ctrl = createScrollAnchorController({ initialAutoFollow: true });
    const executor = createTranscriptAnchorExecutor({
      controller: ctrl,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 30, isStreamingOrRunning: false }),
    });
    executor.attach();

    // A) 先通过推栏对齐写入记录 lastProgrammaticScrollTop=8200，随后脱附但 readingAnchor 为 null 时触发 onUserScrollSettled：
    //    绝不能因 scrollTop===lastProgrammaticScrollTop 跳过首次锚点捕获
    env.setTop(8100);
    executor.beginLayoutMotion();
    executor.alignLayoutMotion();
    executor.endLayoutMotion();
    assert.equal(env.getTop(), 8200);
    ctrl.onUserScrollIntent("up");
    ctrl.onScroll({ scrollTop: 4300, scrollHeight: env.scroller.scrollHeight, clientHeight: 800, nowMs: 2000 });
    env.setTop(8200);
    r19DocTop = 7950;
    r20DocTop = 8200;
    executor.onUserScrollSettled();
    assert.notEqual(executor.getReadingAnchor(), null, "readingAnchor 为空时不得被旧 lastProgrammaticScrollTop 拦截首次锚点捕获");

    // B) 同帧竞态：在 scrollTop=4300 捕获 r20(topOffsetPx=-50)，下一帧 scroll 事件尚未派发前合成器已上滑 -80px（scrollTop=4220），
    //    同时上方 r19 测量增高 +200px（r20DocTop: 4250 -> 4450）：必须仅补偿 +200px 排版位移（4220 -> 4420），完整保留用户 -80px 上滑！
    env.setTop(4300);
    r19DocTop = 4000;
    r19Height = 250;
    r20DocTop = 4250;
    executor.syncBaseline("r20");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r20", topOffsetPx: -50 });

    env.setTop(4220);
    r19Height = 450;
    r20DocTop = 4450;
    env.setTotalHeight(9200);
    env.triggerResize([{ target: listEl }]);
    assert.equal(env.getTop(), 4420, "同帧未结算用户上滑 -80px 与上方排版 +200px 并发时，必须精确落位 4420 而非抹除用户滚动拉回 4500");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r19", topOffsetPx: -420 }, "补偿后须晋升当前视口顶部可见行 r19 为新锚点");

    // C) 若用户合成器大幅上滑已将旧锚点完全推出视口底边（expectedTop >= clientHeight），RO 严禁按屏外旧锚点反拉视口
    executor.syncBaseline("r20");
    env.setTop(3200); // r20 期望视口 top = (4450 - 4420) - (3200 - 4420) = 1250 >= 800（已滚出视口底部）
    r19DocTop = 3100;
    r20DocTop = 4600;
    env.triggerResize([{ target: listEl }]);
    assert.equal(env.getTop(), 3200, "旧锚点已被用户滚出视口底边时严禁反拉 scrollTop");
    assert.equal(executor.getReadingAnchor()?.rowId, "r19");

    executor.dispose();
  });

  // D) OPT-042 5.4：非有限数值（NaN / Infinity）归一化为完全展开（reveal=1），清空全部 3 个变量，工具栏间距仅写 .composer-toolbar 且不写内联 pointer-events
  const inputBag = new Map();
  const toolbarBag = new Map();
  const formBag = new Map();
  const makeBagStyle = bag => ({
    pointerEvents: "",
    setProperty: (k, v) => bag.set(k, v),
    removeProperty: k => bag.delete(k),
    getPropertyValue: k => bag.get(k) ?? "",
  });
  const mockInputEl = { style: makeBagStyle(inputBag), firstElementChild: { offsetHeight: 80, scrollHeight: 80 } };
  const mockToolbarEl = { style: makeBagStyle(toolbarBag) };
  const mockFormEl = {
    style: makeBagStyle(formBag),
    querySelector: sel => (sel === ".composer-toolbar" ? mockToolbarEl : null),
  };
  applyMobileComposerRevealStyle(mockInputEl, mockFormEl, 0.5);
  assert.equal(inputBag.get("--composer-rows"), "40px");
  assert.equal(inputBag.get("--composer-reveal"), "0.5");
  assert.equal(toolbarBag.get("--composer-toolbar-gap"), "3px");
  assert.equal(formBag.size, 0, "--composer-toolbar-gap 严禁写在 form 上");
  assert.equal(mockInputEl.style.pointerEvents, "");

  applyMobileComposerRevealStyle(mockInputEl, mockFormEl, Number.NaN);
  assert.equal(inputBag.has("--composer-rows"), false, "完全展开后必须清除 --composer-rows");
  assert.equal(inputBag.has("--composer-reveal"), false, "完全展开后必须清除 --composer-reveal");
  assert.equal(toolbarBag.has("--composer-toolbar-gap"), false, "完全展开后必须清除 .composer-toolbar 上的 --composer-toolbar-gap");
  assert.equal(formBag.size, 0);
  assert.equal(mockInputEl.style.pointerEvents, "");

  const compCtrl = createComposerScrollController({
    enabled: true,
    isNarrowViewport: () => true,
    canCollapseNow: () => true,
  });
  compCtrl.scrollConversation(Number.NaN, { scrollTop: 500, scrollHeight: 2000, clientHeight: 700 });
  assert.equal(compCtrl.getReveal(), 1, "NaN 滚动增量不得污染 reveal 状态");
});

function createStreamingAssistantRow({ getHeight, getTop, getWidth }) {
  return {
    isConnected: true,
    get offsetHeight() {
      return getHeight();
    },
    hasAttribute: name => name === "data-index",
    getAttribute: name =>
      name === "data-index" ? "1" : name === "data-row-id" ? "row-1" : name === "data-row-role" ? "assistant" : name === "data-row-streaming" ? "true" : null,
    getBoundingClientRect: () => {
      const top = getTop();
      const h = getHeight();
      const w = getWidth();
      return { top, bottom: top + h, left: 0, right: w, width: w, height: h };
    },
  };
}

function createMockTracker(env, getLastScrollTop = () => env.el.scrollTop) {
  return createUserScrollInteractionTracker({
    el: env.el,
    getLastScrollTop,
    onKeyboardFocusScrollUp: () => {},
    doc: env.doc,
    win: env.win,
  });
}

function withMockAnchorEnv({ width, height, initialTop, initialHeight, getClientHeight }, fn) {
  const prevHtml = globalThis.HTMLElement;
  const prevRo = globalThis.ResizeObserver;
  let triggerRo = null;
  let topPx = initialTop;
  let totalH = initialHeight;
  let curH = height;
  const readH = () => (typeof getClientHeight === "function" ? getClientHeight() : curH);
  const observed = new Set();
  const scrollerStyleMap = new Map();
  let disconnectCount = 0;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      triggerRo = cb;
    }
    observe(target) {
      observed.add(target);
    }
    unobserve(target) {
      observed.delete(target);
    }
    disconnect() {
      disconnectCount += 1;
      observed.clear();
    }
  };
  const scroller = {
    isConnected: true,
    clientWidth: width,
    get clientHeight() {
      return readH();
    },
    get scrollHeight() {
      return totalH;
    },
    get scrollTop() {
      return topPx;
    },
    set scrollTop(next) {
      topPx = Math.max(0, Math.min(Math.max(0, totalH - readH()), next));
    },
    style: {
      setProperty(k, v) {
        scrollerStyleMap.set(k, String(v));
      },
      removeProperty(k) {
        scrollerStyleMap.delete(k);
      },
      getPropertyValue(k) {
        return scrollerStyleMap.get(k) ?? "";
      },
    },
    getBoundingClientRect: () => ({ top: 0, bottom: readH(), left: 0, right: width, width, height: readH() }),
  };
  const buildNode = (idx, rawId, docTopFn, h, rowKey = null) => ({
    isConnected: true,
    hasAttribute: attr => attr === "data-index",
    getAttribute: attr => (attr === "data-index" ? String(idx) : attr === "data-row-id" ? rawId : attr === "data-row-key" ? rowKey : null),
    getBoundingClientRect: () => {
      const y = docTopFn() - topPx;
      const nodeH = typeof h === "function" ? h() : h;
      return { top: y, bottom: y + nodeH, left: 0, right: width, width, height: nodeH };
    },
  });
  try {
    fn({
      scroller,
      buildNode,
      observed,
      getDisconnectCount: () => disconnectCount,
      getTop: () => topPx,
      setTop: next => {
        topPx = next;
      },
      setTotalHeight: next => {
        totalH = next;
      },
      setClientHeight: next => {
        curH = next;
      },
      triggerResize: entries => triggerRo(entries),
    });
  } finally {
    if (prevHtml === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtml;
    if (prevRo === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevRo;
  }
}

test("2026-12-22 侧边会话单格上滑与划词跳变回归：flushSync 未测高新行防覆写锚点、scrollOffset 同帧桥接、跨断层选区不补齐中间行与侧边保活/分页契约", async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const vtSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  const readerKeepAliveSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/reader/WorkspaceReaderFileMenu.tsx"), "utf8");
  const sideViewSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
  const subagentViewSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/reader/SubagentSessionView.tsx"), "utf8");
  const convCtrlSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/runtime/conversationController.ts"), "utf8");
  const orchestratorSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/panel/panelMotionAnchorOrchestrator.ts"), "utf8");

  // 1) 阶段 1（1-7⑤ + M1）：侧边/子智能体保活槽位切到后台标签或面板收起完成后改为 display:none（hidden）退出排版，并向面板透传 contentVisible
  assert.match(readerKeepAliveSrc, /pointer-events-none absolute inset-0 -z-10 hidden contain-layout/);
  assert.match(readerKeepAliveSrc, /contentVisible=\{isCurrentPaneVisible\}/);
  assert.match(sideViewSrc, /sideController\.syncPaneBackend\(/);
  assert.match(subagentViewSrc, /subagentController\.syncPaneBackend\(/);
  assert.match(convCtrlSrc, /\/\^\(\?:claude\|antigravity\|agy\)\[:_-\]\/i\.test\(threadId\)/);
  assert.match(orchestratorSrc, /resolveActiveReaderTranscriptElements/);
  assert.match(vtSrc, /export function syncVirtualizerScrollOffset\b/);

  // 2) W1 回归：scroll 监听内 TanStack flushSync 先挂载未测高长回复 row16(+2080px) 时，onUserScrollSettled 不得用未补偿 DOM 覆写旧锚点 row23
  withMockAnchorEnv({ width: 500, height: 780, initialTop: 3120, initialHeight: 3900 }, env => {
    let row23DocTop = 3140;
    const writtenOffsets = [];
    const row16 = env.buildNode(16, "msg-16", () => 1920, 2200);
    const row23 = env.buildNode(23, "msg-23", () => row23DocTop, 420);
    const list = { isConnected: true, clientWidth: 500, children: [row23], querySelector: () => null };

    const anchorCtrl = createScrollAnchorController({ initialAutoFollow: true });
    const exec = createTranscriptAnchorExecutor({
      controller: anchorCtrl,
      getScrollEl: () => env.scroller,
      getListEl: () => list,
      getRuntimeContext: () => ({ itemCount: 25, isStreamingOrRunning: false }),
      onScrollTopWritten: val => writtenOffsets.push(val),
    });
    exec.attach();
    exec.observeRow(row23);
    env.triggerResize([{ target: row23 }]);

    // 模拟滚轮上滑 1 格（-100px）：wheel 阶段先捕获 msg-23(topOffsetPx=20, baseline=3120)
    exec.onUserScrollIntent();
    anchorCtrl.onUserScrollIntent("up");
    exec.onUserScrollSettled();
    assert.deepEqual(exec.getReadingAnchor(), { rowId: "msg-23", topOffsetPx: 20 });

    // 模拟 scroll 事件到达（topPx=3020），TanStack flushSync 挂载未测高长消息 row16（120->2200，把 row23 顶到 5220）
    env.setTop(3020);
    env.setTotalHeight(5980);
    row23DocTop = 5220;
    list.children = [row16, row23];
    exec.observeRow(row16);
    anchorCtrl.onScroll({ scrollTop: 3020, scrollHeight: 5980, clientHeight: 780, nowMs: 3000 });
    exec.onUserScrollSettled();
    assert.equal(exec.getReadingAnchor()?.rowId, "msg-23", "存在待首测新挂载行时 onUserScrollSettled 严禁误把上方未补偿长消息记为锚点");

    // 同帧 W1 ResizeObserver 到达：必须精确补偿 +2080px（3020 -> 5100），使 msg-23 仅下移用户期望的 +100px（topOffsetPx=120），并同步回调 virtualizer
    env.triggerResize([{ target: row16 }]);
    assert.equal(env.getTop(), 5100, "单格上滑跨越 2200px 未测高长回复后 scrollTop 必须精确补偿至 5100");
    assert.equal(writtenOffsets.at(-1), 5100, "W1 写入 scrollTop 后必须同帧回调同步虚拟器 scrollOffset");
    assert.deepEqual(exec.getReadingAnchor(), { rowId: "msg-23", topOffsetPx: 120 });
    exec.dispose();
  });
});

test("2026-12-22 回归：多轮复用同名 data-row-id（如 agy-msg-5）时锚定执行器按唯一 data-row-key 精确匹配，杜绝万像素跳变", () => {
  withMockAnchorEnv({ width: 489, height: 788, initialTop: 15600, initialHeight: 18000 }, env => {
    // 两轮均使用 Antigravity 轮内步号生成的同名 data-row-id="agy-msg-5"，但 data-row-key 携带不同 turnId 作用域
    const olderDup = env.buildNode(67, "agy-msg-5", () => 5600, 289, "s1\u0000t-old\u0000agy-msg-5");
    const currentAnchor = env.buildNode(75, "agy-msg-5", () => 15720, 357, "s1\u0000t-new\u0000agy-msg-5");
    const list = { isConnected: true, clientWidth: 489, children: [olderDup, currentAnchor], querySelector: () => null };

    const anchorCtrl = createScrollAnchorController({ initialAutoFollow: false });
    const exec = createTranscriptAnchorExecutor({
      controller: anchorCtrl,
      getScrollEl: () => env.scroller,
      getListEl: () => list,
      getRuntimeContext: () => ({ itemCount: 80, isStreamingOrRunning: false }),
    });
    exec.attach();
    exec.observeRow(olderDup);
    exec.observeRow(currentAnchor);
    env.triggerResize([{ target: olderDup }, { target: currentAnchor }]);
    exec.syncBaseline();
    assert.deepEqual(exec.getReadingAnchor(), { rowId: "s1\u0000t-new\u0000agy-msg-5", topOffsetPx: 120 });

    // 即使前序同名 agy-msg-5 在 list.children 中排在最前面，ResizeObserver 补偿仍必须严格命中 t-new 对应行（scrollTop 严禁暴跌到 5600 附近）
    env.triggerResize([{ target: olderDup }]);
    assert.equal(env.getTop(), 15600, "同名 data-row-id 场景下 ResizeObserver 不得误命中前序旧轮次引发万像素跳变");
    exec.dispose();
  });

  const vtSrc = readFileSync(path.resolve(import.meta.dirname, "../apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(vtSrc, /data-row-key=\{String\(virtualRow\.key\)\}/, "虚拟行 DOM 必须输出唯一稳定的 data-row-key 供锚定执行器查询");
  assert.match(vtSrc, /const rawKey = turnId \? `\$\{turnId\}\\u0000\$\{rawIdOrKey\}` : rawIdOrKey;/, "buildScopedTranscriptItemKeys 必须并入 turnId 作用域");
  assert.match(vtSrc, /findRowIndexByAnchorKey\(items, scopedItemKeys, anchor\.rowId\)/, "rangeExtractor 保活锚点须优先匹配唯一 scopedItemKeys");
});

test("2026-12-22 A->B->A 跨列宽会话切换贴底保持回归：首帧右侧轨零滞后同步、程序化多目标回声防误脱附、布局钳位同步基准与切离未补偿增高快照保护", () => {
  // 1) 同一程序滚动窗口内连续两次程序贴底（S_wide=3800 -> S_narrow=4450）：滞后的 3800 回声仍须识别为程序滚动且绝不误脱附 autoFollow；
  //    但偏离全部程序目标 >1.5px 的真实触屏惯性（3710）仍须立即放行。
  const multiEchoCtrl = createScrollAnchorController({ initialAutoFollow: true });
  multiEchoCtrl.markProgrammaticScroll();
  multiEchoCtrl.syncScrollTop(3800);
  multiEchoCtrl.markProgrammaticScroll();
  multiEchoCtrl.syncScrollTop(4450);

  const staleWideEcho = multiEchoCtrl.onScroll({ scrollTop: 3800, scrollHeight: 5150, clientHeight: 700, nowMs: 1012 });
  assert.equal(staleWideEcho.isProgrammatic, true, "同窗口内前一次程序写入 3800 的异步回声必须被吸收，不得误判为 scrollingUp");
  assert.equal(staleWideEcho.state.autoFollow, true, "滞后程序回声绝不能将 autoFollow 误置为 false");
  assert.equal(multiEchoCtrl.getLastScrollTop(), 4450, "贴底态吸收旧回声时基准坐标须保持最新目标 4450");

  const settledNarrowEcho = multiEchoCtrl.onScroll({ scrollTop: 4450, scrollHeight: 5150, clientHeight: 700, nowMs: 1020 });
  assert.equal(settledNarrowEcho.isProgrammatic, true);
  assert.equal(settledNarrowEcho.state.autoFollow, true);
  assert.equal(settledNarrowEcho.state.showJumpToBottom, false);

  multiEchoCtrl.onUserScrollIntent("up");
  const realUserMomentum = multiEchoCtrl.onScroll({ scrollTop: 3710, scrollHeight: 5150, clientHeight: 700, nowMs: 1035 });
  assert.equal(realUserMomentum.isProgrammatic, false, "用户滚轮/触摸上滑后必须立即放行并脱附");
  assert.equal(realUserMomentum.scrollingUp, true);
  assert.equal(realUserMomentum.state.autoFollow, false);

  // 2) 容器变宽导致浏览器底层同步向下钳位 scrollTop（4450 -> 3800，writeControlledScrollTop 无需重写 DOM 返回 false），
  //    紧接着流式吐字增高 +36px（4500 -> 4536）后上一拍钳位 scroll 事件才到达：follow 模式必须同步基准并维持 autoFollow=true。
  withMockAnchorEnv({ width: 580, height: 700, initialTop: 4450, initialHeight: 5150 }, env => {
    const syncedOffsets = [];
    const list = { isConnected: true, clientWidth: 580, children: [], querySelector: () => null };
    const clampCtrl = createScrollAnchorController({ initialAutoFollow: true });
    clampCtrl.onScroll({ scrollTop: 4450, scrollHeight: 5150, clientHeight: 700, nowMs: 500 });
    assert.equal(clampCtrl.getLastScrollTop(), 4450);

    const exec = createTranscriptAnchorExecutor({
      controller: clampCtrl,
      getScrollEl: () => env.scroller,
      getListEl: () => list,
      getRuntimeContext: () => ({ itemCount: 20, isStreamingOrRunning: true }),
      onScrollTopWritten: top => syncedOffsets.push(top),
    });
    exec.attach();

    // 模拟列宽变宽：scrollHeight 从 5150 缩至 4500，浏览器布局引擎同步把 scrollTop 从 4450 钳位至 3800
    env.scroller.clientWidth = 950;
    list.clientWidth = 950;
    env.setTotalHeight(4500);
    env.setTop(3800);
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(clampCtrl.getLastScrollTop(), 3800, "浏览器向下钳位后 W1 follow 分支必须同步更新 controller 基准坐标为 3800");
    assert.equal(syncedOffsets.at(-1), 3800, "浏览器向下钳位后必须同步通知虚拟器更新 scrollOffset");

    // 钳位 scroll 事件派发前后台流式追加 +36px（scrollHeight=4536, maxScrollTop=3836）：到达的 scrollTop=3800 不得误判为上滑脱附
    env.setTotalHeight(4536);
    const afterClampAndStream = clampCtrl.onScroll({ scrollTop: 3800, scrollHeight: 4536, clientHeight: 700, nowMs: 520 });
    assert.equal(afterClampAndStream.state.autoFollow, true, "列宽钳位叠加流式增高不得误触发 autoFollow=false");
    exec.dispose();
  });

  // 3) 跨组件源码契约：切会话首帧右侧轨零滞后同步、anchorExecutor.attach 位于 useLayoutEffect、未补偿流式增高不污染贴底快照
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const appSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  const rootAppSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const readerSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8");
  const readerHooksSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/reader/useReaderHooks.ts"), "utf8");
  const vtSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");

  const stageMotionSrc = readFileSync(path.join(PHASE1_REPO_ROOT, "apps/elves-workspace/src/workspace/workspaceStageMotion.ts"), "utf8");
  assert.match(appSrc, /const isReaderScopeSwitching = syncedReaderScopeRef\.current !== activeScopeKey;/);
  assert.match(stageMotionSrc, /isReaderScopeSwitching \? readerOpen : rightSnap\.isPreparing \? !rightSnap\.open : rightSnap\.open/);
  assert.match(readerSrc, /const activeScopeKey = sessionScopeKey !== undefined \? sessionScopeKey : storeActiveScopeKey;/);
  assert.match(
    readerSrc,
    /isScopeSwitching \? sessionOpen : \(!isOpeningBeforeLayoutTransition && sessionOpen\) \|\| panelSnapshot\.open \|\| panelSnapshot\.isTransitioning/,
  );
  assert.match(readerHooksSrc, /sessionWidthRef\.current = sessionWidth;/);
  assert.match(rootAppSrc, /useLayoutEffect\(\(\) => \{\s*if \(useReaderStore\.getState\(\)\.activeScopeKey !== activeScopeKey\)/);
  assert.match(vtSrc, /useLayoutEffect\(\(\) => \{\s*if \(!active\) return;\s*anchorExecutor\.attach\(\);\s*\}, \[active, anchorExecutor, itemsLength\]\);/);
  assert.match(vtSrc, /const autoFollow = state\.autoFollow && \(atEnd \|\| uncompensatedGrowthOnly\);/);
  assert.match(vtSrc, /virtualizer\.isAtEnd\(BOTTOM_SNAP_THRESHOLD_PX \+ state\.shrinkBufferPx\)/);
  assert.match(vtSrc, /if \(!transientProgrammaticFollowGap\) \{\s*latestScrollCallbacksRef\.current\.onAfterScroll\(el\);\s*\}/);
});

test("2026-12-22 S5 回归：跨行划词选区按稳定行键（startKey/endKey）追踪，顶部 prepend 加载更早历史后仍保活原选区行不丢失", async () => {
  const { createServer: createViteServer } = await import("vite");
  const server = await createViteServer({
    configFile: path.join(PHASE1_REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
    root: path.join(PHASE1_REPO_ROOT, "apps/elves-workspace"),
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const vtMod = await server.ssrLoadModule("/src/engines/virtual/VirtualizedTranscript.tsx");
    assert.equal(typeof vtMod.resolveSelectionPinnedIndexRange, "function", "VirtualizedTranscript 须导出 resolveSelectionPinnedIndexRange");

    const { resolveSelectionPinnedIndexRange } = vtMod;
    assert.equal(resolveSelectionPinnedIndexRange(null, ["s\0a"]), null);
    assert.deepEqual(resolveSelectionPinnedIndexRange({ start: 1, end: 3 }, ["s\0a", "s\0b"]), { start: 1, end: 3 });

    // 顶部 prepend 3 条旧历史后，原选区行键 s\0m1..s\0m3 顺移至下标 4..6
    const initialKeys = ["s\0m0", "s\0m1", "s\0m2", "s\0m3", "s\0m4"];
    const prependedKeys = ["s\0old-1", "s\0old-2", "s\0old-3", ...initialKeys];
    const pinnedRange = { start: 1, end: 3, startKey: "s\0m1", endKey: "s\0m3" };
    assert.deepEqual(resolveSelectionPinnedIndexRange(pinnedRange, prependedKeys), { start: 4, end: 6 }, "顶部 prepend 后须按稳定行键重定位选区区间");

    // 反向划词（endKey 位于 startKey 之前）须归一化为 start <= end
    assert.deepEqual(
      resolveSelectionPinnedIndexRange({ start: 3, end: 1, startKey: "s\0m3", endKey: "s\0m1" }, prependedKeys),
      { start: 4, end: 6 },
      "反向跨行选区须归一化为升序下标",
    );

    // 仅单端键命中时收敛到单行，双端均失效时返回 null
    assert.deepEqual(resolveSelectionPinnedIndexRange({ start: 1, end: 3, startKey: "s\0m1", endKey: "s\0removed" }, prependedKeys), { start: 4, end: 4 });
    assert.deepEqual(resolveSelectionPinnedIndexRange({ start: 1, end: 3, startKey: "s\0removed", endKey: "s\0m3" }, prependedKeys), { start: 6, end: 6 });
    assert.equal(resolveSelectionPinnedIndexRange({ start: 1, end: 3, startKey: "s\0gone-a", endKey: "s\0gone-b" }, prependedKeys), null);
  } finally {
    await server.close();
  }

  // AST 核对生产 rangeExtractor 与选区追踪均真实接入 resolveSelectionPinnedIndexRange 与 scopedItemKeysRef
  const vtAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx").program;
  let callsResolveWithKeys = false;
  let readsScopedItemKeysRef = false;
  walkAst(vtAst, node => {
    if (
      node.type === "CallExpression" &&
      getMemberChain(node.callee)?.join(".") === "resolveSelectionPinnedIndexRange" &&
      getMemberChain(node.arguments?.[0])?.join(".") === "selectionPinnedRange" &&
      getMemberChain(node.arguments?.[1])?.join(".") === "scopedItemKeys"
    ) {
      callsResolveWithKeys = true;
    }
    if (getMemberChain(node)?.join(".") === "scopedItemKeysRef.current") readsScopedItemKeysRef = true;
  });
  assert.equal(callsResolveWithKeys, true, "rangeExtractor 必须调用 resolveSelectionPinnedIndexRange(selectionPinnedRange, scopedItemKeys)");
  assert.equal(readsScopedItemKeysRef, true, "选区监听须读取 scopedItemKeysRef.current 以获取最新行键");
});

test("2026-12-22 S8 回归：非 scroll 高度变化（如 Mermaid 源码切回图表或离底后台流式增长）同步更新回底按钮显隐且不改 autoFollow", () => {
  // 1) 纯状态机：折叠态 clientHeight=0 不改状态，离底态变高超 100px 立刻显按钮、缩矮回 <=100px 立刻隐按钮，且不误改 autoFollow / lastScrollTop
  const ctrl = createScrollAnchorController({ initialAutoFollow: false });
  ctrl.onScroll({ scrollTop: 3490, scrollHeight: 4280, clientHeight: 790, nowMs: 100 });
  assert.equal(ctrl.getState().showJumpToBottom, false);
  assert.equal(ctrl.getState().autoFollow, false);

  ctrl.syncJumpToBottomVisibility({ scrollTop: 3490, scrollHeight: 5022, clientHeight: 0 });
  assert.equal(ctrl.getState().showJumpToBottom, false);

  const grown = ctrl.syncJumpToBottomVisibility({ scrollTop: 3490, scrollHeight: 5022, clientHeight: 790 });
  assert.equal(grown.showJumpToBottom, true);
  assert.equal(grown.autoFollow, false);
  assert.equal(ctrl.getLastScrollTop(), 3490);

  const shrunk = ctrl.syncJumpToBottomVisibility({ scrollTop: 3490, scrollHeight: 4280, clientHeight: 790 });
  assert.equal(shrunk.showJumpToBottom, false);
  assert.equal(shrunk.autoFollow, false);

  // 2) W1 ResizeObserver 集成：无 scroll 事件触发下 Mermaid 撑高 +742px 后回底按钮同步显现
  withMockAnchorEnv({ width: 950, height: 790, initialTop: 3490, initialHeight: 4280 }, env => {
    const c = createScrollAnchorController({ initialAutoFollow: false });
    c.onScroll({ scrollTop: 3490, scrollHeight: 4280, clientHeight: 790, nowMs: 200 });
    assert.equal(c.getState().showJumpToBottom, false);
    const exec = createTranscriptAnchorExecutor({
      controller: c,
      getScrollEl: () => env.scroller,
      getListEl: () => ({ isConnected: true, clientWidth: 950, children: [], querySelector: () => null }),
      getRuntimeContext: () => ({ itemCount: 10, isStreamingOrRunning: false }),
    });
    exec.attach();
    env.setTotalHeight(5022);
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(c.getState().showJumpToBottom, true);
    assert.equal(c.getState().autoFollow, false);
    assert.equal(env.scroller.scrollTop, 3490);
    exec.dispose();
  });
});

test("阶段 1（1-5）：处于跟随态时没有用户操作导致 scrollTop 变小仍继续跟随；用户滚动条拖拽向上才解除跟随", () => {
  const ctrl = createScrollAnchorController({ initialAutoFollow: true });
  ctrl.onScroll({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 600, nowMs: 100 });
  assert.equal(ctrl.getState().autoFollow, true);

  // 非用户操作（如宽度变化/换行/输入框增高导致 scrollTop 相对上一次变小，例如 1400 -> 1250）：继续跟随，不误脱附
  const layoutClamp = ctrl.onScroll({ scrollTop: 1250, scrollHeight: 2000, clientHeight: 600, nowMs: 500 });
  assert.equal(layoutClamp.state.autoFollow, true, "没有用户操作时 scrollTop 变小必须继续保持跟随");
  assert.equal(layoutClamp.scrollingUp, false, "非用户滚动位置变小不应视为用户上滑");
  assert.equal(ctrl.getLastScrollTop(), 1250);

  // 用户点击/拖拽滚动条未上滑（或向下）：保持跟随
  const scrollbarDown = ctrl.onScroll({ scrollTop: 1250, scrollHeight: 2000, clientHeight: 600, nowMs: 520, userInitiated: true });
  assert.equal(scrollbarDown.state.autoFollow, true, "用户点击滚动条未向上移动时应继续保持跟随");

  // 用户拖拽滚动条向上（userInitiated: true 且 scrollTop 变小）：立即解除跟随
  const scrollbarUp = ctrl.onScroll({ scrollTop: 1080, scrollHeight: 2000, clientHeight: 600, nowMs: 540, userInitiated: true });
  assert.equal(scrollbarUp.scrollingUp, true, "用户拖拽滚动条向上必须识别为上滑");
  assert.equal(scrollbarUp.state.autoFollow, false, "用户拖拽滚动条向上必须立即解除跟随");
});

test("UI-050: 第 1 层历史活动组手动点击 outer-group 展开跳过当帧贴底并在非活跃或离底 >24px 时自动脱离 autoFollow，保留 inline-toggle 与流式近底跟随", async () => {
  const { detachAutoFollowBeforeScrollNavigate, shouldDetachAutoFollowOnOuterActivityToggle } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/conversation/conversationPaneModel.ts",
  );

  // 1) 纯判定函数：已完成历史会话（!isActiveThread）或展开后距底 > BOTTOM_SNAP_THRESHOLD_PX (24) 的 outer-group 必须脱附
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: "outer-group",
      autoFollow: true,
      isActiveThread: false,
      scrollEl: { scrollTop: 158, scrollHeight: 1103, clientHeight: 600 },
    }),
    true,
    "UI-050: 已完成历史会话点击第 1 层活动组展开必须解除 autoFollow",
  );
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: "outer-group",
      autoFollow: true,
      isActiveThread: true,
      scrollEl: { scrollTop: 1400, scrollHeight: 2600, clientHeight: 600 },
    }),
    true,
    "UI-050: 活跃会话点击上方第 1 层活动组展开后距底 > 24px 时必须解除 autoFollow",
  );

  // 2) 对照断言：inline-toggle / 未传 source / 手动收起(nextOpen=false) / 已完成短会话或近底 <=24px 展开均不得误脱附 autoFollow（REG-2）
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: "inline-toggle",
      autoFollow: true,
      isActiveThread: false,
      scrollEl: { scrollTop: 158, scrollHeight: 1103, clientHeight: 600 },
    }),
    false,
    "UI-050: inline-toggle（Mermaid/已编辑文件/任务清单）不得误脱附 autoFollow",
  );
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: "outer-group",
      nextOpen: false,
      autoFollow: true,
      isActiveThread: false,
      scrollEl: { scrollTop: 503, scrollHeight: 1103, clientHeight: 600 },
    }),
    false,
    "UI-050(REG-2): 历史会话底部手动收起第 1 层活动组(nextOpen=false)绝不得静默脱附 autoFollow",
  );
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: "outer-group",
      nextOpen: true,
      autoFollow: true,
      isActiveThread: false,
      scrollEl: { scrollTop: 0, scrollHeight: 480, clientHeight: 600 },
    }),
    false,
    "UI-050(REG-2): 无滚动条短历史会话或展开后仍距底 <= 24px 时绝不得静默脱附 autoFollow",
  );
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: undefined,
      autoFollow: true,
      isActiveThread: false,
      scrollEl: { scrollTop: 158, scrollHeight: 1103, clientHeight: 600 },
    }),
    false,
    "UI-050: 未传 source 时保持原行为不脱附",
  );
  assert.equal(
    shouldDetachAutoFollowOnOuterActivityToggle({
      source: "outer-group",
      autoFollow: true,
      isActiveThread: true,
      scrollEl: { scrollTop: 1400, scrollHeight: 2020, clientHeight: 600 },
    }),
    false,
    "UI-050: 活跃会话展开后仍在底边 <= 24px 阈值内时必须保持 autoFollow=true",
  );

  // 3) 联动锚定执行器验证：非滚轮状态下（autoFollow=true, scrollTop=158）手动展开第 1 层历史活动组，跳过当帧贴底且转为阅读态锁住原地
  withMockAnchorEnv({ width: 900, height: 600, initialTop: 158, initialHeight: 758 }, env => {
    let turn1Height = 80;
    const turn1Row = env.buildNode(
      0,
      "turn-1-activity",
      () => 180,
      () => turn1Height,
    );
    const turn2Row = env.buildNode(1, "turn-2-reply", () => 180 + turn1Height, 498);
    const listEl = { isConnected: true, clientWidth: 900, children: [turn1Row, turn2Row], querySelector: () => null };
    const controller = createScrollAnchorController({ initialAutoFollow: true });
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 2, isStreamingOrRunning: false }),
    });
    const followHarness = attachLibraryFollowHarness({
      scrollEl: env.scroller,
      controller,
      anchorExecutor: executor,
      getItemHeights: () => [turn1Height, 498],
    });
    executor.attach();
    executor.observeRow(turn1Row);
    executor.observeRow(turn2Row);

    // 同步阶段：outer-group 触发 preserveScroll 跳过当帧贴底
    executor.markNonAbsorbingChange({ preserveScroll: true });
    turn1Height = 425;
    env.setTotalHeight(1103); // 1103 - 600 - 158 = 345 > 24

    // useLayoutEffect 排版落定检查：脱离 autoFollow 并同步当前可见行阅读锚点
    let reportedAutoFollow = controller.getState().autoFollow;
    const unsubscribeFollow = controller.subscribe(state => {
      reportedAutoFollow = state.autoFollow;
    });
    if (
      shouldDetachAutoFollowOnOuterActivityToggle({
        source: "outer-group",
        autoFollow: controller.getState().autoFollow,
        isActiveThread: false,
        scrollEl: env.scroller,
      })
    ) {
      detachAutoFollowBeforeScrollNavigate(controller, next => {
        reportedAutoFollow = next;
      });
      controller.syncJumpToBottomVisibility({
        scrollTop: env.scroller.scrollTop,
        scrollHeight: env.scroller.scrollHeight,
        clientHeight: env.scroller.clientHeight,
      });
      executor.syncBaseline();
    }
    unsubscribeFollow();

    env.triggerResize([{ target: turn1Row }]);
    followHarness.virtualizer.resizeItem(0, turn1Height);
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();

    assert.equal(controller.getState().autoFollow, false, "UI-050: 展开后 autoFollow 必须转为 false");
    assert.equal(reportedAutoFollow, false, "UI-050: 面板级 autoFollow 状态必须同步收到 false");
    assert.equal(env.getTop(), 158, "UI-050: 展开第 1 层历史活动组后滚动位置必须保持原地 158px 不被拉回底部 503px");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "turn-1-activity", topOffsetPx: 22 });

    followHarness.dispose();
    executor.dispose();
  });

  // 4) 源码分流与零定时器守卫：防 ActivityGroup boolean 漏传污染 source
  const rowSrc = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx").source;
  const paneSrc = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx").source;
  const actionsSrc = loadPhase1Ast("apps/elves-workspace/src/workspace/conversation/ConversationPaneActions.tsx").source;
  assert.match(
    rowSrc,
    /onToggleOpen=\{next\s*=>\s*props\.onToggleActivity\("outer-group",\s*next\)\}/,
    "第 1 层 ActivityGroup 必须显式传 outer-group 并透传展开/收起方向 next",
  );
  assert.doesNotMatch(rowSrc, /onToggleOpen=\{props\.onToggleActivity\}/, "严禁直接透传 props.onToggleActivity 导致 boolean 污染 source");
  assert.equal(
    (rowSrc.match(/props\.onToggleActivity\("inline-toggle"\)/g) ?? []).length,
    3,
    "ConversationMessageRow 其余三处（Mermaid/EditedFilesSummaryCard/TurnPlanCard）必须显式传 inline-toggle",
  );
  assert.match(
    paneSrc,
    /onMermaidModeToggle=\{\(\)\s*=>\s*rowProps\.onToggleActivity\("inline-toggle"\)\}/,
    "ConversationPane Mermaid 切换须显式传 inline-toggle",
  );
  assert.match(paneSrc, /usePaneReadAndDockLifecycle\(\{\s*props,\s*localScrollAnchorRef,\s*jumpingToBottomRef,\s*transcriptHostRef\s*\}\)/);
  assert.doesNotMatch(actionsSrc, /setTimeout|requestAnimationFrame|Date\.now|performance\.now/, "ConversationPaneActions 严禁引入任何定时器或时间窗口");
});

test("阶段 1（1-4/1-6）：过程步骤/思考提示/文件改动卡收起消失及屏外估算变化不吸收缓冲，仅正在输出回复自身变矮才吸收", () => {
  withMockAnchorEnv({ width: 900, height: 600, initialTop: 1400, initialHeight: 2000 }, env => {
    let activityHeight = 260;
    let editedHeight = 140;
    let answerHeight = 240;
    const makeTypedRow = (idx, id, role, getHeight, streaming = false) => ({
      isConnected: true,
      get offsetHeight() {
        return getHeight();
      },
      hasAttribute: attr => attr === "data-index",
      getAttribute: attr =>
        attr === "data-index"
          ? String(idx)
          : attr === "data-row-id"
            ? id
            : attr === "data-row-role"
              ? role
              : attr === "data-row-streaming"
                ? streaming
                  ? "true"
                  : null
                : null,
      getBoundingClientRect: () => ({ top: 100, bottom: 100 + getHeight(), left: 0, right: 900, width: 900, height: getHeight() }),
    });

    const activityRow = makeTypedRow(0, "t1-activity-1", "activity", () => activityHeight);
    const thinkingRow = makeTypedRow(1, "t1:pending-thinking", "activity", () => 90);
    const editedRow = makeTypedRow(2, "t1-edited-files", "edited_files", () => editedHeight);
    const answerRow = makeTypedRow(3, "t1-ans-1", "assistant", () => answerHeight, true);
    const list = { isConnected: true, clientWidth: 900, children: [activityRow, thinkingRow, editedRow, answerRow], querySelector: () => null };

    const ctrl = createScrollAnchorController({ initialAutoFollow: true });
    const exec = createTranscriptAnchorExecutor({
      controller: ctrl,
      getScrollEl: () => env.scroller,
      getListEl: () => list,
      getRuntimeContext: () => ({ itemCount: 12, isStreamingOrRunning: true }),
    });
    exec.attach();
    for (const r of list.children) exec.observeRow(r);
    // 首次测量完成，建立所有已挂载行高度基线
    env.triggerResize(list.children.map(target => ({ target })));
    assert.equal(ctrl.getState().shrinkBufferPx, 0);

    // 1) 过程步骤自动折叠收起（-220px）：严禁吸收进收缩缓冲
    activityHeight = 40;
    env.setTotalHeight(1780);
    env.triggerResize([{ target: activityRow }]);
    assert.equal(ctrl.getState().shrinkBufferPx, 0, "过程步骤收起不得吸收进底部收缩缓冲");

    // 2) 思考提示行消失（-90px）：严禁吸收进收缩缓冲
    list.children = [activityRow, editedRow, answerRow];
    env.setTotalHeight(1690);
    env.triggerResize([{ target: list }]);
    assert.equal(ctrl.getState().shrinkBufferPx, 0, "思考提示消失不得吸收进底部收缩缓冲");

    // 3) 文件改动卡收起（-100px）：严禁吸收进收缩缓冲
    editedHeight = 40;
    env.setTotalHeight(1590);
    env.triggerResize([{ target: editedRow }]);
    assert.equal(ctrl.getState().shrinkBufferPx, 0, "文件改动卡收起不得吸收进底部收缩缓冲");

    // 4) 屏幕外估算高度变化（scrollHeight 减少 180px，但屏幕上已挂载行高度都没变）：严禁吸收进收缩缓冲（E6）
    env.setTotalHeight(1410);
    env.triggerResize([{ target: list }]);
    assert.equal(ctrl.getState().shrinkBufferPx, 0, "屏幕外消息的估算高度变化不得算作正文变矮");

    // 5) 正在输出的助手回复行自身变矮 60px，同时伴随屏外估算减少 40px（总减 100px）：只吸收回复行自身的 60px
    answerHeight = 180;
    env.setTotalHeight(1310);
    env.triggerResize([{ target: answerRow }]);
    assert.equal(ctrl.getState().shrinkBufferPx, 60, "只计算正在输出回复行自己变矮的 60px，不把屏外 40px 算入");

    exec.dispose();
  });
});

test("阶段 1（1-4 ③）：hasVisibleStreamingAnswerText 过滤孤立 Markdown 标记，直到真正有可见字符才允许撤“正在思考”", () => {
  assert.equal(hasVisibleStreamingAnswerText(""), false);
  assert.equal(hasVisibleStreamingAnswerText("   \n\t "), false);
  assert.equal(hasVisibleStreamingAnswerText("#"), false);
  assert.equal(hasVisibleStreamingAnswerText("##"), false);
  assert.equal(hasVisibleStreamingAnswerText("## "), false);
  assert.equal(hasVisibleStreamingAnswerText("## \n"), false);
  assert.equal(hasVisibleStreamingAnswerText("**"), false);
  assert.equal(hasVisibleStreamingAnswerText("```ts"), false);
  assert.equal(hasVisibleStreamingAnswerText("| "), false);
  assert.equal(hasVisibleStreamingAnswerText("| --- | --- |"), false);
  assert.equal(hasVisibleStreamingAnswerText("- "), false);
  assert.equal(hasVisibleStreamingAnswerText("1. "), false);

  assert.equal(hasVisibleStreamingAnswerText("## 结"), true);
  assert.equal(hasVisibleStreamingAnswerText("#tag"), true);
  assert.equal(hasVisibleStreamingAnswerText("- a"), true);
  assert.equal(hasVisibleStreamingAnswerText("```ts\nconst x = 1"), true);
  assert.equal(hasVisibleStreamingAnswerText("好"), true);
});

test("阶段 1（1-5 / E7）：anchorExecutor.detach() 暂停后台观测并保留锚点与行集合，切回 attach() 重新观测并在 W1 贴底", () => {
  withMockAnchorEnv({ width: 1108, height: 594, initialTop: 8281, initialHeight: 8875 }, env => {
    const row1 = env.buildNode(1, "r1", () => env.getTop() + 100, 200);
    const listEl = { isConnected: true, clientWidth: 1108, children: [row1], querySelector: () => null };
    const ctrl = createScrollAnchorController({ initialAutoFollow: true });
    const exec = createTranscriptAnchorExecutor({
      controller: ctrl,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 12, isStreamingOrRunning: false }),
    });
    const followHarness = attachLibraryFollowHarness({
      scrollEl: env.scroller,
      controller: ctrl,
      anchorExecutor: exec,
      getItemHeights: () => [8875],
    });

    exec.attach();
    exec.observeRow(row1);
    assert.equal(env.observed.has(env.scroller), true);
    assert.equal(env.observed.has(row1), true);

    // 切入后台：断开 ResizeObserver 观测
    exec.detach();
    assert.equal(env.getDisconnectCount(), 1);
    assert.equal(env.observed.size, 0);

    // 切回前台重新 attach：恢复观测容器和已登记行，并在模拟同帧草稿恢复后经库自带 scrollToEnd 精确贴底
    env.setTop(8181);
    followHarness.emitOffset(8181, false);
    exec.attach();
    assert.equal(env.observed.has(env.scroller), true, "切回前台重新 attach 必须重新 observe scrollEl 以触发 W1");
    assert.equal(env.observed.has(row1), true, "切回前台重新 attach 必须恢复观测既有已登记行");
    env.triggerResize([{ target: env.scroller }]);
    followHarness.emitRect();
    followHarness.followCtrl.reconcileFollowToEndIfNeeded();
    assert.equal(env.getTop(), 8281, "切回前台库自带跟随必须将跟底会话精确拉回 8281（离底 0px）");

    followHarness.dispose();
    exec.dispose();
  });
});

function createMockEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, opts) {
      const once = typeof opts === "object" && opts !== null && Boolean(opts.once);
      let list = listeners.get(type);
      if (!list) {
        list = [];
        listeners.set(type, list);
      }
      list.push({ fn, once });
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter(item => item.fn !== fn),
      );
    },
    dispatch(type, event) {
      const list = [...(listeners.get(type) ?? [])];
      for (const item of list) {
        if (item.once) this.removeEventListener(type, item.fn);
        item.fn(event);
      }
    },
    count(type) {
      return (listeners.get(type) ?? []).length;
    },
  };
}

function createMockInteractionEnv({ clientHeight = 750, clientWidth = 900, scrollHeight = 14000, scrollTop = 13250 } = {}) {
  const doc = createMockEventTarget();
  const win = createMockEventTarget();
  const elBus = createMockEventTarget();
  const body = { tagName: "BODY", scrollHeight: 900, clientHeight: 900, scrollTop: 0, parentElement: null };
  const documentElement = { tagName: "HTML", scrollHeight: 900, clientHeight: 900, scrollTop: 0, parentElement: null };
  doc.body = body;
  doc.documentElement = documentElement;

  const containedNodes = new Set();
  const el = {
    scrollTop,
    scrollHeight,
    clientHeight,
    clientWidth,
    contains: node => node === el || containedNodes.has(node),
    addEventListener: (type, fn, opts) => elBus.addEventListener(type, fn, opts),
    removeEventListener: (type, fn) => elBus.removeEventListener(type, fn),
    getBoundingClientRect: () => ({ top: 0, bottom: el.clientHeight, left: 0, right: el.clientWidth, width: el.clientWidth, height: el.clientHeight }),
  };

  const makeNode = (extra = {}) => {
    const node = { closest: () => null, parentElement: body, ...extra };
    return node;
  };
  const insideText = makeNode({ parentElement: el });
  const insideLink = makeNode({ parentElement: el, closest: sel => (sel.includes("a[href]") ? {} : null) });
  const insideInput = makeNode({ parentElement: el, closest: sel => (sel.includes("textarea") ? {} : null) });
  const outsideInput = makeNode({ parentElement: body, closest: sel => (sel.includes("input") ? {} : null) });
  const outsideButton = makeNode({ parentElement: body });
  const sidebarScroller = {
    tagName: "DIV",
    scrollHeight: 2000,
    clientHeight: 600,
    scrollTop: 500,
    parentElement: body,
    dataset: { scrollBoundary: "true" },
  };
  const sidebarItem = makeNode({ parentElement: sidebarScroller });
  containedNodes.add(insideText);
  containedNodes.add(insideLink);
  containedNodes.add(insideInput);

  return { doc, win, el, elBus, body, insideText, insideLink, insideInput, outsideInput, outsideButton, sidebarItem };
}

test("阶段 1 返工（F5）：useTranscriptScrollListeners 经 ref 读取易变回调，回调引用变化时不重建监听并在恢复跟随时同步清惯性", () => {
  const vtAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx").program;
  const hookFn = findFunctionDeclaration(vtAst, "useTranscriptScrollListeners");
  assert.ok(hookFn, "须能定位 useTranscriptScrollListeners 函数声明");

  let syncsCallbacksInLayoutEffect = false;
  let mainEffectDeps = null;
  walkAst(hookFn.body, node => {
    if (node.type !== "CallExpression") return;
    const calleeName = getMemberChain(node.callee)?.join(".");
    if (calleeName === "useLayoutEffect") {
      const deps = getArrayIdentifierNames(node.arguments?.[1]);
      let assignsRef = false;
      walkAst(node.arguments?.[0], inner => {
        if (inner.type === "AssignmentExpression" && getMemberChain(inner.left)?.join(".") === "latestScrollCallbacksRef.current") {
          if (getObjectProp(inner.right, "maybeTriggerTopLoadOlder") && getObjectProp(inner.right, "onAfterScroll")) assignsRef = true;
        }
      });
      if (assignsRef && deps?.length === 2 && deps.includes("maybeTriggerTopLoadOlder") && deps.includes("onAfterScroll")) {
        syncsCallbacksInLayoutEffect = true;
      }
    }
    if (calleeName === "useEffect") {
      const deps = getArrayIdentifierNames(node.arguments?.[1]);
      if (deps && hasAstCall(node.arguments?.[0], "controller.subscribe")) mainEffectDeps = deps;
    }
  });

  assert.equal(
    syncsCallbacksInLayoutEffect,
    true,
    "maybeTriggerTopLoadOlder 与 onAfterScroll 必须经 useLayoutEffect 同步到 latestScrollCallbacksRef（避免 render 写 ref 触发 React Compiler bailout）",
  );
  assert.equal(hasAstCall(hookFn.body, "latestScrollCallbacksRef.current.onAfterScroll"), true, "handleScroll 须通过 ref 调用最新 onAfterScroll");
  assert.equal(
    hasAstCall(hookFn.body, "latestScrollCallbacksRef.current.maybeTriggerTopLoadOlder"),
    true,
    "handleScroll 须通过 ref 调用最新 maybeTriggerTopLoadOlder",
  );
  assert.ok(mainEffectDeps, "须定位到包含 controller.subscribe 的主监听 useEffect 依赖数组");
  assert.ok(mainEffectDeps.includes("controller"), "主监听 useEffect 依赖数组应包含 controller");
  assert.equal(mainEffectDeps.includes("maybeTriggerTopLoadOlder"), false, "maybeTriggerTopLoadOlder 不得进入监听 useEffect 依赖数组");
  assert.equal(mainEffectDeps.includes("onAfterScroll"), false, "onAfterScroll 不得进入监听 useEffect 依赖数组");
  assert.equal(hasAstCall(hookFn.body, "interactionTracker.isUserInitiatedOnScroll"), true, "handleScroll 须先只读查询用户滚动意图");
  assert.equal(hasAstCall(hookFn.body, "interactionTracker.settleScrollEvent"), true, "handleScroll 须在 controller.onScroll 结算后再清理一次性标记");
  assert.equal(hasAstCall(hookFn.body, "shouldClearUpwardMomentum"), true, "handleScroll 须经 shouldClearUpwardMomentum 清理结束的触屏向上惯性");
});

test("阶段 1 返工（F5）：中键自动滚动、划词拖动、焦点不在正文时翻页键、页面查找（Ctrl+F/Ctrl+G/F3）与后台槽位隔离", () => {
  const env = createMockInteractionEnv();
  const tracker = createMockTracker(env);
  const idleTouch = { isTouchActive: false, touchMovedVertically: false, touchDir: 0 };

  // 1) 中键自动滚动：正文内中键点击启动 -> 多次 scroll 保持 userInitiated -> 点击左键或按键或再次中键或 window blur 结束
  env.doc.dispatch("pointerdown", { button: 1, target: env.insideText, offsetX: 100, offsetY: 100 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, "正文内中键自动滚动期间应标记 userInitiated=true");
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, "中键自动滚动持续多帧应继续保持 userInitiated=true");
  env.doc.dispatch("pointerdown", { button: 0, target: env.outsideButton, offsetX: 10, offsetY: 10 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "文档任意左键点击后中键自动滚动结束");

  // 再次中键切换关闭与链接排除、window blur 清理
  env.doc.dispatch("pointerdown", { button: 1, target: env.insideLink, offsetX: 100, offsetY: 100 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "中键点击链接打开标签不应误判为自动滚动");
  env.doc.dispatch("pointerdown", { button: 1, target: env.insideText, offsetX: 100, offsetY: 100 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true);
  env.doc.dispatch("pointerdown", { button: 1, target: env.insideText, offsetX: 100, offsetY: 100 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "再次中键点击应关闭自动滚动");
  env.doc.dispatch("pointerdown", { button: 1, target: env.insideText, offsetX: 100, offsetY: 100 });
  env.win.dispatch("blur", {});
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "窗口失焦应结束中键自动滚动");

  // 2) 划词拖到上边缘：左键鼠标按下正文移动 >= 3px 进入 selectionDragging，松手后清理；触屏 pointerType="touch" 不误进划词态
  const touchDown = { button: 0, pointerType: "touch", target: env.insideText, offsetX: 120, offsetY: 200, clientX: 120, clientY: 200 };
  env.doc.dispatch("pointerdown", touchDown);
  assert.equal(tracker.onPointerDown(touchDown), "other", "触屏 pointerdown 不应误走桌面左键划词追踪");
  env.win.dispatch("pointermove", { clientX: 120, clientY: 160 });
  assert.equal(
    tracker.isUserInitiatedOnScroll({ isTouchActive: true, touchMovedVertically: true, touchDir: 1 }),
    false,
    "触屏明确向下滑回底（touchDir=1）时不得误判为上翻用户操作",
  );
  assert.equal(
    tracker.isUserInitiatedOnScroll({ isTouchActive: true, touchMovedVertically: true, touchDir: -1 }),
    true,
    "触屏向上拖动（touchDir=-1）应标记 userInitiated=true",
  );

  const selectDown = { button: 0, pointerType: "mouse", target: env.insideText, offsetX: 120, offsetY: 200, clientX: 120, clientY: 200 };
  env.doc.dispatch("pointerdown", selectDown);
  assert.equal(tracker.onPointerDown(selectDown), "content");
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "未拖动且无选区时不误触发");
  env.win.dispatch("pointermove", { clientX: 120, clientY: 194 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, "左键划词拖动 >= 3px 后应标记 userInitiated=true");
  env.win.dispatch("pointerup", {});
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "划词松手后应清掉 selectionDragging");

  // 3) 焦点不在正文时按翻页键（PageUp / Home / ArrowUp / Shift+Space）：真实上翻消费后清零；排除输入框、正文内与独立可滚子容器
  for (const keyEvent of [
    { key: "PageUp", target: env.body },
    { key: "Home", target: env.body },
    { key: "ArrowUp", target: env.outsideButton },
    { key: " ", shiftKey: true, target: env.body },
  ]) {
    env.doc.dispatch("keydown", keyEvent);
    assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, `失焦按 ${keyEvent.key} 应识别为 userInitiated=true`);
    tracker.settleScrollEvent({ isProgrammatic: false, scrollingUp: true });
    assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, `失焦按 ${keyEvent.key} 被真实上翻消费一次后必须清零`);
  }
  env.doc.dispatch("keydown", { key: "PageUp", target: env.outsideInput });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "焦点在输入框按 PageUp 不得标记正文上翻");
  env.doc.dispatch("keydown", { key: "PageUp", target: env.insideText });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "正文内按键交由 onKeyDown，不经 document 重复置位");
  env.doc.dispatch("keydown", { key: "PageUp", target: env.sidebarItem });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "焦点在独立可向上滚动的侧栏容器按 PageUp 不得污染正文");
  env.doc.dispatch("keydown", { key: "ArrowUp", altKey: true, target: env.body });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "Alt+ArrowUp 快捷键不应误走失焦翻页");

  // 4) 页面查找（Ctrl+F / Cmd+F / Ctrl+G / Cmd+G / F3 / Shift+F3）：多帧跳转保持 true，纯修饰键与 window blur 不误清，点页面或按普通键清零
  for (const findEvent of [
    { key: "f", ctrlKey: true, target: env.insideText },
    { key: "F", metaKey: true, target: env.body },
    { key: "g", ctrlKey: true, target: env.body },
    { key: "G", metaKey: true, shiftKey: true, target: env.body },
    { key: "F3", target: env.body },
    { key: "F3", shiftKey: true, target: env.body },
  ]) {
    env.doc.dispatch("keydown", findEvent);
    assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, `页面查找快捷键 ${findEvent.key} 后首次跳转应为 userInitiated=true`);
    env.doc.dispatch("keydown", { key: "Shift", shiftKey: true, target: env.body });
    env.win.dispatch("blur", {});
    assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, "纯修饰键与查找框夺焦触发 window blur 不得清掉页面查找态");
    env.doc.dispatch("pointerdown", { button: 0, target: env.outsideButton, offsetX: 10, offsetY: 10 });
    assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "页面点击（如点回到底部）后应退出页面查找态");
  }
  env.doc.dispatch("keydown", { key: "f", ctrlKey: true, shiftKey: true, target: env.body });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "Ctrl+Shift+F 不应误判为浏览器页面查找");

  // 5) 后台保活隐藏槽位（clientHeight === 0）：文档按键与点击不得污染后台会话状态
  env.doc.dispatch("keydown", { key: "f", ctrlKey: true, target: env.body });
  env.el.clientHeight = 0;
  env.doc.dispatch("keydown", { key: "f", ctrlKey: true, target: env.body });
  env.el.clientHeight = 750;
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "后台隐藏槽位期间收到的文档事件必须清零状态防跨会话污染");

  tracker.dispose();
  assert.equal(env.doc.count("keydown"), 0, "dispose 必须移除 document keydown 监听");
  assert.equal(env.doc.count("pointerdown"), 0, "dispose 必须移除 document pointerdown 监听");
  assert.equal(env.elBus.count("focusin"), 0, "dispose 必须移除 focusin 监听");
});

test("阶段 1 返工（F5）：点滚动条空白处先 pointerup 后 scroll 竞态不丢失，点底部滑块不动松手不误伤排版缩小", () => {
  const env = createMockInteractionEnv({ clientHeight: 750, clientWidth: 900, scrollHeight: 14000, scrollTop: 13250 });
  const tracker = createMockTracker(env);
  const idleTouch = { isTouchActive: false, touchMovedVertically: false, touchDir: 0 };

  assert.equal(isVerticalScrollbarPointerDown(env.el, { target: env.el, button: 0, offsetX: 905, offsetY: 60 }), true);
  assert.equal(isVerticalScrollbarPointerDown(env.el, { target: env.el, button: 2, offsetX: 905, offsetY: 60 }), false, "右键点滚动条不得视为拖拽");
  assert.equal(isPointAboveVerticalScrollbarThumb(env.el, 60), true, "贴底时点 y=60 属于滑块上方空白轨道");
  assert.equal(isPointAboveVerticalScrollbarThumb(env.el, 736), false, "贴底时点 y=736 属于底部滑块本身");

  // 1) 点滚动条空白处：按下 -> 立即松手（pointerup 早于异步 scroll）-> 下一帧 scroll 到达仍识别为 userInitiated=true
  const trackDownEv = { target: env.el, button: 0, offsetX: 905, offsetY: 60, clientX: 905, clientY: 60 };
  env.doc.dispatch("pointerdown", trackDownEv);
  assert.equal(tracker.onPointerDown(trackDownEv), "scrollbar");
  env.win.dispatch("pointerup", {});
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true, "点滚动条空白处即使 pointerup 先于 scroll 到达也必须标记 userInitiated=true");
  tracker.settleScrollEvent({ isProgrammatic: false, scrollingUp: true });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "一次性滚动条空白点击被真实上翻消费后应清零");

  // 2) 点底部滑块原地不动松手：没有产生滚动且不在滑块上方 -> 随后排版挤小触发 scroll 必须为 userInitiated=false
  const thumbDownEv = { target: env.el, button: 0, offsetX: 905, offsetY: 736, clientX: 905, clientY: 736 };
  env.doc.dispatch("pointerdown", thumbDownEv);
  assert.equal(tracker.onPointerDown(thumbDownEv), "scrollbar");
  env.win.dispatch("pointerup", {});
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "仅点底部滑块未滚动松手后，后续非用户排版收缩不得误判为用户上翻");

  // 3) 原生滚动条吞掉 pointerup 后，用户点回到底部按钮（document pointerdown）：必须清掉陈旧 scrollbarDragging
  env.doc.dispatch("pointerdown", trackDownEv);
  assert.equal(tracker.onPointerDown(trackDownEv), "scrollbar");
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), true);
  // 模拟未派发 pointerup，用户直接点击容器外按钮
  env.doc.dispatch("pointerdown", { target: env.outsideButton, button: 0, offsetX: 10, offsetY: 10 });
  assert.equal(tracker.isUserInitiatedOnScroll(idleTouch), false, "文档新按下必须清理滚动条吞 pointerup 留下的陈旧拖拽态");

  tracker.dispose();
});

test("阶段 1 返工（F5）：手机上翻恢复跟随（点回到底部或发消息）时清掉向上触屏惯性，后续排版把位置挤小继续跟随", () => {
  assert.equal(
    shouldClearUpwardMomentum({ isTouchActive: false, touchDir: -1, clampedTop: 800, scrollingDown: false, autoFollow: true }),
    true,
    "恢复 autoFollow=true 后必须清掉残留的向上触屏惯性",
  );
  assert.equal(
    shouldClearUpwardMomentum({ isTouchActive: false, touchDir: -1, clampedTop: 800, scrollingDown: false, autoFollow: false }),
    false,
    "仍在离底阅读态惯性滑行期间必须保留向上惯性方向",
  );
  assert.equal(
    shouldClearUpwardMomentum({ isTouchActive: true, touchDir: -1, clampedTop: 800, scrollingDown: false, autoFollow: true }),
    false,
    "手指仍按在屏幕上拖动时不按松手惯性清理",
  );
  assert.equal(
    shouldClearUpwardMomentum({ isTouchActive: false, touchDir: -1, clampedTop: 0, scrollingDown: false, autoFollow: false }),
    true,
    "惯性滑到顶（scrollTop=0）时清零向上惯性",
  );

  // 端到端串联状态机与追踪器：模拟手机上甩脱附 -> 点回到底部 / 发消息恢复跟随（即使没有中间 scroll）-> 排版把位置挤小仍继续跟随
  for (const resumeAction of ["jumpToBottom", "onUserSendMessage"]) {
    const env = createMockInteractionEnv({ clientHeight: 750, clientWidth: 390, scrollHeight: 14000, scrollTop: 13250 });
    const controller = createScrollAnchorController({ initialAutoFollow: true });
    controller.onScroll({ scrollTop: 13250, scrollHeight: 14000, clientHeight: 750, nowMs: 100 });
    const tracker = createMockTracker(env, () => controller.getLastScrollTop());

    let touchDir = -1;
    let prevFollow = controller.getState().autoFollow;
    const unsub = controller.subscribe(next => {
      if (!prevFollow && next.autoFollow) {
        if (touchDir < 0) touchDir = 0;
        tracker.clearOnAutoFollowResumed();
      }
      prevFollow = next.autoFollow;
    });

    // 手机向上快速一甩，脱附进入阅读态，松手后 touchDir 仍为 -1
    controller.onUserScrollIntent("up");
    controller.onScroll({ scrollTop: 12900, scrollHeight: 14000, clientHeight: 750, nowMs: 200, userInitiated: true });
    assert.equal(controller.getState().autoFollow, false);
    assert.equal(touchDir, -1);

    // 点“回到底部”或发一条消息恢复跟随，紧接着无中间 scroll 直接发生排版挤小（scrollTop 13250 -> 12600）
    controller[resumeAction]();
    controller.syncScrollTop(13250);
    assert.equal(touchDir, 0, `${resumeAction} 恢复跟随时必须同步清零向上触屏惯性`);

    const userInitiated = tracker.isUserInitiatedOnScroll({ isTouchActive: false, touchMovedVertically: false, touchDir });
    assert.equal(userInitiated, false, `${resumeAction} 后非用户排版收缩不得被误判为用户上翻`);
    const clampedRes = controller.onScroll({ scrollTop: 12600, scrollHeight: 14000, clientHeight: 750, nowMs: 500, userInitiated });
    tracker.settleScrollEvent(clampedRes);
    assert.equal(clampedRes.state.autoFollow, true, `${resumeAction} 后排版把位置挤小必须继续保持跟随`);

    unsub();
    tracker.dispose();
  }
});

test("阶段 1 返工（F5）：流式程序化贴底 scroll 抢先到达时，不得提前清掉失焦 PageUp 或点滚动条空白处的一次性标记", () => {
  const idleTouch = { isTouchActive: false, touchMovedVertically: false, touchDir: 0 };
  const setupLiveBottomHarness = () => {
    const env = createMockInteractionEnv({ clientHeight: 750, clientWidth: 900, scrollHeight: 14000, scrollTop: 13250 });
    const controller = createScrollAnchorController({ initialAutoFollow: true });
    controller.onScroll({ scrollTop: 13250, scrollHeight: 14000, clientHeight: 750, nowMs: 100 });
    const tracker = createUserScrollInteractionTracker({
      el: env.el,
      getLastScrollTop: () => controller.getLastScrollTop(),
      onKeyboardFocusScrollUp: () => {},
      doc: env.doc,
      win: env.win,
    });
    const runScrollStep = input => {
      const userInitiated = tracker.isUserInitiatedOnScroll(idleTouch);
      const result = controller.onScroll({ ...input, userInitiated });
      tracker.settleScrollEvent(result);
      return { userInitiated, result };
    };
    return { env, controller, tracker, runScrollStep };
  };

  // 1) 失焦按 PageUp 后，流式 ResizeObserver 程序化贴底 scroll 与非上翻 scroll 抢先到达，再到达真实 PageUp 向上 scroll
  {
    const { env, controller, tracker, runScrollStep } = setupLiveBottomHarness();

    // 流式输出写入新底部 13300（异步 scroll 尚未到达）
    controller.markProgrammaticScroll();
    controller.syncScrollTop(13300);

    // 焦点在 body 上按下 PageUp
    env.doc.dispatch("keydown", { key: "PageUp", target: env.body });

    // 先到达的是流式程序化贴底 scroll（13300）：绝不能提前吃掉 pendingKeyboardFocusScroll
    const progStep = runScrollStep({ scrollTop: 13300, scrollHeight: 14050, clientHeight: 750, nowMs: 210 });
    assert.equal(progStep.result.isProgrammatic, true);
    assert.equal(progStep.result.state.autoFollow, true);

    // 即使再夹一条非程序但未上翻的 scroll（如流式增长 13300 -> 13320）：也不得吃掉 pendingKeyboardFocusScroll
    const nonUpStep = runScrollStep({ scrollTop: 13320, scrollHeight: 14070, clientHeight: 750, nowMs: 360 });
    assert.equal(nonUpStep.result.isProgrammatic, false);
    assert.equal(nonUpStep.result.scrollingUp, false);

    // 紧随其后到达真正的 PageUp 向上 scroll（12760）：必须仍能识别 userInitiated=true 并解除 autoFollow
    const upStep = runScrollStep({ scrollTop: 12760, scrollHeight: 14070, clientHeight: 750, nowMs: 376 });
    assert.equal(upStep.userInitiated, true, "流式程序化贴底 scroll 之后到达的失焦 PageUp 上翻仍须识别为 userInitiated=true");
    assert.equal(upStep.result.scrollingUp, true);
    assert.equal(upStep.result.state.autoFollow, false, "失焦 PageUp 上翻必须解除自动跟随，不得被拉回底部");

    // 已被真实上翻消费后，一次性标记必须清零（恢复跟随后排版把位置挤小不得误脱附）
    controller.jumpToBottom();
    controller.syncScrollTop(13320);
    const afterClamp = runScrollStep({ scrollTop: 13100, scrollHeight: 14070, clientHeight: 750, nowMs: 500 });
    assert.equal(afterClamp.userInitiated, false);
    assert.equal(afterClamp.result.state.autoFollow, true);

    tracker.dispose();
  }

  // 2) 点滚动条上方空白处后：按住期间或松手后有流式程序化贴底 scroll 抢先到达，再到达真实轨道翻页向上 scroll
  for (const programScrollBeforePointerUp of [false, true]) {
    const { env, controller, tracker, runScrollStep } = setupLiveBottomHarness();

    const trackDownEv = { target: env.el, button: 0, offsetX: 905, offsetY: 60, clientX: 905, clientY: 60 };
    env.doc.dispatch("pointerdown", trackDownEv);
    assert.equal(tracker.onPointerDown(trackDownEv), "scrollbar");

    // 武装流式程序化贴底
    controller.markProgrammaticScroll();
    controller.syncScrollTop(13300);

    if (programScrollBeforePointerUp) {
      // 按下与松手之间收到流式程序化 scroll：不得误标记 scrollbarScrolledDuringDrag=true
      const progDuringHold = runScrollStep({ scrollTop: 13300, scrollHeight: 14050, clientHeight: 750, nowMs: 205 });
      assert.equal(progDuringHold.result.isProgrammatic, true);
      env.win.dispatch("pointerup", {});
    } else {
      env.win.dispatch("pointerup", {});
      // 松手后、真实翻页前收到流式程序化 scroll：不得提前吃掉 pendingScrollbarScroll
      const progAfterUp = runScrollStep({ scrollTop: 13300, scrollHeight: 14050, clientHeight: 750, nowMs: 210 });
      assert.equal(progAfterUp.result.isProgrammatic, true);
    }

    // 紧随其后到达真正的滚动条空白处向上翻页 scroll（12640）
    const upStep = runScrollStep({ scrollTop: 12640, scrollHeight: 14050, clientHeight: 750, nowMs: 226 });
    assert.equal(
      upStep.userInitiated,
      true,
      `滚动条空白处点击（programScrollBeforePointerUp=${programScrollBeforePointerUp}）后真实向上 scroll 必须识别为 userInitiated=true`,
    );
    assert.equal(upStep.result.scrollingUp, true);
    assert.equal(upStep.result.state.autoFollow, false, "点滚动条空白处上翻必须解除自动跟随");

    tracker.dispose();
  }
});

test("阶段 3（第 4 条）：正文滚动位置唯一写入函数 writeTranscriptScrollTop 记录实际落点并同步状态机", () => {
  assert.equal(typeof writeTranscriptScrollTop, "function");
  assert.equal(typeof getLastWrittenTranscriptScrollTop, "function");
  assert.equal(typeof getLastTranscriptScrollWrite, "function");

  let backedTop = 100;
  const scrollEl = {
    scrollHeight: 2000,
    clientHeight: 600,
    get scrollTop() {
      return backedTop;
    },
    set scrollTop(v) {
      // 模拟浏览器按 0.5px 物理像素网格舍入并钳制到 [0, 1400]
      backedTop = Math.round(Math.max(0, Math.min(1400, v)) * 2) / 2;
    },
  };
  const controller = createScrollAnchorController({ initialAutoFollow: true });
  const writtenCallbacks = [];

  // 1) 位移 < 1px 抑制重复写入
  const skipped = writeTranscriptScrollTop(scrollEl, 100.4, {
    controller,
    source: "follow",
    onWritten: top => writtenCallbacks.push(top),
  });
  assert.equal(skipped.wrote, false);
  assert.equal(backedTop, 100);
  assert.equal(writtenCallbacks.length, 0);
  assert.equal(getLastWrittenTranscriptScrollTop(scrollEl), null);

  // 2) 写入越界值 1800.3：钳制至 1400、记录浏览器实际落点、同步状态机与回调
  const clamped = writeTranscriptScrollTop(scrollEl, 1800.3, {
    controller,
    source: "follow",
    onWritten: top => writtenCallbacks.push(top),
  });
  assert.equal(clamped.wrote, true);
  assert.equal(clamped.clampedTop, 1400);
  assert.equal(clamped.actualTop, 1400);
  assert.equal(getLastWrittenTranscriptScrollTop(scrollEl), 1400);
  assert.equal(getLastTranscriptScrollWrite(scrollEl)?.source, "follow");
  assert.equal(controller.getLastScrollTop(), 1400);
  assert.deepEqual(writtenCallbacks, [1400]);

  // 3) 浏览器舍入实际落点与请求值存在亚像素差异时，记录的是真实回读值 actualTop
  const rounded = writeTranscriptScrollTop(scrollEl, 512.37, {
    controller,
    source: "reading-anchor",
  });
  assert.equal(rounded.wrote, true);
  assert.equal(rounded.clampedTop, 512.37);
  assert.equal(rounded.actualTop, 512.5);
  assert.equal(getLastWrittenTranscriptScrollTop(scrollEl), 512.5);
  assert.equal(controller.getLastScrollTop(), 512.5);
});

test("阶段 3（第 1 条，路线 a 库自带）：@tanstack/virtual-core 3.21 anchorTo/followOnAppend/scrollEndThreshold/isAtEnd 接管跟随且仅用户操作可解除", () => {
  let scrollTop = 400;
  let itemHeights = [500, 500];
  let committedScrollHeight = 1000;
  let clientHeight = 600;
  const scrollEl = {
    isConnected: true,
    clientWidth: 900,
    get clientHeight() {
      return clientHeight;
    },
    get scrollHeight() {
      return committedScrollHeight;
    },
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v) {
      const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
      scrollTop = Math.max(0, Math.min(maxTop, v));
    },
  };

  const controller = createScrollAnchorController({ initialAutoFollow: true });
  const fakeExecutor = {
    isInLayoutMotion: () => false,
    isSkipFollowAlignActive: () => false,
    clearReadingAnchor: () => {},
  };
  const harness = attachLibraryFollowHarness({
    scrollEl,
    controller,
    anchorExecutor: fakeExecutor,
    getItemHeights: () => itemHeights,
  });
  const { virtualizer, followCtrl } = harness;
  assert.equal(virtualizer.isAtEnd(), true, "贴底初始态 virtualizer.isAtEnd() 必须为 true");

  // 1) 流式增长（resizeItem）：库自带 anchorTo='end' 经唯一写入函数推进 scrollTop 至新底部
  itemHeights[1] = 680;
  committedScrollHeight = 1180;
  virtualizer.resizeItem(1, 680);
  assert.equal(scrollTop, 580, "流式增长 180px 后库自带 anchorTo='end' 必须同步贴底至 580");
  assert.equal(getLastWrittenTranscriptScrollTop(scrollEl), 580);
  assert.equal(virtualizer.isAtEnd(), true);

  // 2) 追加新消息（React 真实顺序：先 render setOptions 判定变更前 isAtEnd=true，再 DOM commit 撑高 scrollHeight，最后 useLayoutEffect _willUpdate 触发 followOnAppend）
  itemHeights = [...itemHeights, 220];
  virtualizer.setOptions(harness.buildOpts(controller.getState().autoFollow));
  committedScrollHeight = 1400;
  virtualizer._willUpdate();
  assert.equal(scrollTop, 800, "追加新消息后库自带 followOnAppend 必须跟到底部 800");
  assert.equal(getLastWrittenTranscriptScrollTop(scrollEl), 800);

  // 3) 视口变矮（如输入框从 1 行长到 8 行）：reconcileFollowToEndIfNeeded 经 scrollToEnd 贴底
  clientHeight = 500;
  harness.emitRect();
  followCtrl.reconcileFollowToEndIfNeeded();
  assert.equal(scrollTop, 900, "视口变矮 100px 后跟底会话必须贴底至 900");

  // 4) 用户上滑解除跟随：同步切回 anchorTo='start' / followOnAppend=false，后续追加与流式增长绝不再拉回底部
  controller.onUserScrollIntent("up");
  scrollTop = 600;
  harness.emitOffset(600, true);
  controller.onScroll({
    scrollTop: 600,
    scrollHeight: scrollEl.scrollHeight,
    clientHeight,
    userInitiated: true,
    isAtEnd: threshold => followCtrl.isAtEndWithBuffer(threshold),
  });
  assert.equal(controller.getState().autoFollow, false);
  assert.equal(virtualizer.options.anchorTo, "start");
  assert.equal(virtualizer.options.followOnAppend, false);
  assert.equal(virtualizer.isAtEnd(), false);

  itemHeights = [...itemHeights, 200];
  virtualizer.setOptions(harness.buildOpts(controller.getState().autoFollow));
  committedScrollHeight = 1600;
  virtualizer._willUpdate();
  itemHeights[3] = 350;
  committedScrollHeight = 1750;
  virtualizer.resizeItem(3, 350);
  assert.equal(scrollTop, 600, "用户上滑解除跟随后，新消息追加与流式增长均不得拉动 scrollTop");

  // 5) 用户主动下滑回到底部 <=24px：经 virtualizer.isAtEnd() 判定重附着跟随
  const nearBottom = scrollEl.scrollHeight - clientHeight - 20;
  scrollTop = nearBottom;
  harness.emitOffset(nearBottom, true);
  assert.equal(followCtrl.isAtEndWithBuffer(BOTTOM_SNAP_THRESHOLD_PX), true);
  controller.onScroll({
    scrollTop: nearBottom,
    scrollHeight: scrollEl.scrollHeight,
    clientHeight,
    isAtEnd: threshold => followCtrl.isAtEndWithBuffer(threshold),
  });
  assert.equal(controller.getState().autoFollow, true, "用户主动滑回 <=24px 经 virtualizer.isAtEnd() 恢复跟随");
  assert.equal(virtualizer.options.anchorTo, "end");
  assert.equal(virtualizer.options.followOnAppend, "auto");

  harness.dispose();
});

test("阶段 3（第 5、6 条）：createTranscriptFollowGlide 平滑上移、视口变化抑制、划词冻结释放与过程步骤收起过渡", () => {
  const prevHtmlElement = globalThis.HTMLElement;
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevDomMatrix = globalThis.DOMMatrixReadOnly;

  class FakeElement {}
  globalThis.HTMLElement = FakeElement;

  let timelineNow = 100;
  globalThis.document = {
    timeline: {
      get currentTime() {
        return timelineNow;
      },
    },
  };
  globalThis.DOMMatrixReadOnly = class FakeDomMatrix {
    constructor(transform) {
      const m = /translateY\(([-0-9.]+)px\)/.exec(String(transform ?? ""));
      this.m42 = m ? Number(m[1]) : 0;
    }
  };
  globalThis.getComputedStyle = el => ({
    transform: el.__currentTransform ?? "none",
  });

  const makeMockElement = (attrs, getBox) => {
    const el = new FakeElement();
    el.isConnected = true;
    el.offsetTop = 0;
    el.style = { transform: "" };
    el.animations = [];
    el.__currentTransform = "none";
    el.hasAttribute = name => Object.prototype.hasOwnProperty.call(attrs, name);
    el.getAttribute = name => attrs[name] ?? null;
    el.querySelector = () => null;
    el.getBoundingClientRect = () => getBox();
    el.animate = (keyframes, options) => {
      const anim = {
        keyframes,
        options,
        startTime: null,
        playState: "running",
        onfinish: null,
        oncancel: null,
        pause() {
          this.playState = "paused";
        },
        cancel() {
          if (this.playState === "idle") return;
          this.playState = "idle";
          el.__currentTransform = "none";
          this.oncancel?.();
        },
      };
      el.__currentTransform = keyframes[0]?.transform ?? "none";
      el.animations.push(anim);
      return anim;
    };
    return el;
  };

  try {
    let clientWidth = 900;
    let clientHeight = 600;
    let scrollTop = 400;
    let listViewportTop = -400;
    let row0Top = 0;
    let row0Height = 120;
    let row1Top = 120;
    let row1Height = 320;
    let row2Top = 440;
    let row2Height = 120;

    const scrollEl = {
      isConnected: true,
      get clientWidth() {
        return clientWidth;
      },
      get clientHeight() {
        return clientHeight;
      },
      get scrollTop() {
        return scrollTop;
      },
      getBoundingClientRect: () => ({ top: 0, height: clientHeight }),
    };
    const listEl = makeMockElement({}, () => ({
      top: listViewportTop,
      height: 1000,
    }));
    const listVisualY = () => {
      const m = /translateY\(([-0-9.]+)px\)/.exec(String(listEl.__currentTransform ?? ""));
      return m ? Number(m[1]) : 0;
    };
    const row0 = makeMockElement({ "data-index": "0", "data-row-key": "u1", "data-row-role": "user" }, () => ({
      top: listViewportTop + row0Top + listVisualY(),
      height: row0Height,
    }));
    const row1 = makeMockElement({ "data-index": "1", "data-row-key": "a1", "data-row-role": "activity" }, () => ({
      top: listViewportTop + row1Top + listVisualY(),
      height: row1Height,
    }));
    const row2 = makeMockElement({ "data-index": "2", "data-row-key": "ans1", "data-row-role": "assistant" }, () => ({
      top: listViewportTop + row2Top + listVisualY(),
      height: row2Height,
    }));
    listEl.children = [row0, row1, row2];

    const glide = createTranscriptFollowGlide();

    // 1) 首帧采样基线，不触发动画
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(listEl.animations.length, 0);

    // 2) 内容增长 48px 并贴底（scrollTop +48，尾行顶相对视口上移 48px）→ 播放 translateY(48px -> 0)
    timelineNow = 116;
    scrollTop = 448;
    listViewportTop = -448;
    row2Height = 168;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(listEl.animations.length, 1);
    assert.equal(listEl.animations[0].keyframes[0].transform, "translateY(48px)");
    assert.equal(listEl.animations[0].playState, "running");
    assert.equal(
      listEl.animations[0].startTime,
      116,
      "listAnimation 必须立即将 startTime 锚定到当前帧 document.timeline.currentTime，防止连续增高帧重复重置待定启动时间导致位移积压弹射",
    );

    // 3) 同一帧里二次回调且距离不变：保持同一动画不重开；若同帧再次增长，以帧起始基线累加而非翻倍
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(listEl.animations.length, 1);

    // 4) 划词按下暂停：同步取消 WAAPI 并以行内 style.transform 零漂移定格，期间 update 忽略；松手 releasePaused 清空行内位移并返回冻结偏移
    listEl.__currentTransform = "translateY(32px)";
    glide.pause(listEl);
    assert.equal(glide.isPaused(), true);
    assert.equal(listEl.animations[0].playState, "idle", "暂停瞬间必须同步取消 WAAPI 防止异步滑行");
    assert.equal(listEl.style.transform, "translateY(32px)", "暂停期间必须以行内 transform 原位锁定");
    timelineNow = 132;
    scrollTop = 480;
    listViewportTop = -480;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(listEl.animations.length, 1, "划词暂停期间不得创建新动画");
    const frozen = glide.releasePaused();
    assert.equal(frozen, 32, "releasePaused 必须返回冻结瞬间的合成层偏移");
    assert.equal(glide.isPaused(), false);
    assert.equal(listEl.style.transform, "", "松手后必须清掉冻结的行内 transform");

    // 5) 视口变矮（如输入框换行到 8 行）：立即取消过渡、当帧到位，绝不播放平滑上移
    timelineNow = 148;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    const animCountBeforeResize = listEl.animations.length;
    timelineNow = 164;
    clientHeight = 480;
    scrollTop = 600;
    listViewportTop = -600;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(listEl.animations.length, animCountBeforeResize, "正文区变矮引起的上移不得播放平滑上移");

    // 6) 过程步骤自动收起：活动组 row1 高度从 320 缩至 60（-260px），上方行 row0/row1 下移 +260px，下方正文 row2 不动
    timelineNow = 180;
    scrollTop = 340;
    listViewportTop = -340;
    row0Top = 0;
    row1Top = 120;
    row1Height = 60;
    row2Top = 180;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(row0.animations.length, 1, "收起活动组上方用户行应施加过渡动画");
    assert.equal(row1.animations.length, 1, "收起活动组本身应施加过渡动画");
    assert.equal(row2.animations.length, 0, "收起活动组下方正文行必须保持不动、不得施加过渡动画");
    assert.equal(row1.animations[0].keyframes[0].transform, "translateY(-260px)");
    assert.equal(row1.animations[0].startTime, null, "步骤收起为单次过渡，应保持默认待定 startTime 避免首帧抢跑");

    // 7) reducedMotion 或推栏动画期间立即取消全部过渡
    timelineNow = 196;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: true });
    assert.equal(row0.animations[0].playState, "idle");
    assert.equal(row1.animations[0].playState, "idle");

    // 8) 非跟随态切回跟随态（例如点击「回到底部」跳转 +250px）：首帧只建立新基线，绝不播放平滑上移
    const animCountBeforeReengage = listEl.animations.length;
    timelineNow = 212;
    glide.update(scrollEl, listEl, { following: false, reducedMotion: false });
    timelineNow = 228;
    scrollTop = 590;
    listViewportTop = -590;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(listEl.animations.length, animCountBeforeReengage, "点击回到底部恢复跟随时不得播放平滑上移");

    // 9) 验收修复（Neon P2）：正文平滑上移进行中（listEl 尚有 +60px 位移）触发活动组自动收起，不得取消 listAnimation 令正文猛跳
    // 先把活动组设为展开态 240px（经非跟随态重置基线），再让正文增长 +60px 启动 listAnimation，随后活动组从 240px 自动收起到 60px
    timelineNow = 236;
    row1Height = 240;
    row2Top = 360;
    scrollTop = 590;
    listViewportTop = -590;
    glide.update(scrollEl, listEl, { following: false, reducedMotion: false });
    timelineNow = 240;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    timelineNow = 244;
    row2Height = 228;
    scrollTop = 650;
    listViewportTop = -650;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    const activeListAnim = listEl.animations.at(-1);
    assert.equal(activeListAnim.playState, "running");
    listEl.__currentTransform = "translateY(60px)";
    timelineNow = 260;
    scrollTop = 470;
    listViewportTop = -470;
    row1Height = 60;
    row2Top = 180;
    const prevRow1Anims = row1.animations.length;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    assert.equal(activeListAnim.playState, "running", "步骤收起与上移叠帧时不得取消在途 listAnimation 令下方正文瞬间猛跳");
    assert.equal(row1.animations.length, prevRow1Anims + 1, "收起活动组仍应叠加自身平滑过渡");
    assert.equal(row2.animations.length, 0, "下方正文行不得被施加行级过渡");

    // 10) 验收修复（Carbon #5）：同帧内首调 skipCollapseTransition=true 后再由二次回调传 false，整帧锁定不得击穿误播动画
    timelineNow = 276;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    row1Height = 220;
    timelineNow = 292;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false });
    const row1AnimsBeforeManual = row1.animations.length;
    timelineNow = 308;
    row1Height = 60;
    scrollTop = 310;
    listViewportTop = -310;
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false, skipCollapseTransition: true });
    glide.update(scrollEl, listEl, { following: true, reducedMotion: false, skipCollapseTransition: false });
    assert.equal(row1.animations.length, row1AnimsBeforeManual, "同帧手动折叠锁存 skipCollapseTransition 不得被二次回调击穿");
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = prevGetComputedStyle;
    if (prevDomMatrix === undefined) delete globalThis.DOMMatrixReadOnly;
    else globalThis.DOMMatrixReadOnly = prevDomMatrix;
  }
});

test("阶段 3 回归：follow 态下排版挤小归零不得污染程序目标并触发拉回，且流式增高写底前不闪回底按钮", () => {
  withMockAnchorEnv({ width: 390, height: 640, initialTop: 18000, initialHeight: 18640 }, env => {
    const controller = createScrollAnchorController({ initialAutoFollow: true });
    controller.syncScrollTop(18000);
    let reconcileCalls = 0;
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => env.scroller,
      getListEl: () => ({ isConnected: true, clientWidth: 390, children: [], querySelector: () => null }),
      getRuntimeContext: () => ({ itemCount: 40, isStreamingOrRunning: true }),
      onFollowReconcile: () => {
        reconcileCalls += 1;
      },
    });
    executor.attach();

    // 1) 流式单帧增高 160px 且锚定执行器 RO 早于虚拟器写底到达：不得提前点亮「回到底部」按钮
    env.setTotalHeight(18800);
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(controller.getState().showJumpToBottom, false, "跟随态写底前瞬时距底 >100px 不得闪出回底按钮");
    assert.equal(reconcileCalls, 0, "常规流式增高交由虚拟器自带 anchorTo 处理，不重复抢跑 reconcile");

    // 2) 非用户 layoutClamp 将 scrollTop 归零后容器恢复原高：不得将 0 污染进程序目标，并立即触发 onFollowReconcile 拉回
    env.scroller.scrollTop = 0;
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(reconcileCalls, 1, "非用户挤小归零且明显离底时必须触发 onFollowReconcile");
    const scrollRes = controller.onScroll({
      scrollTop: 0,
      scrollHeight: 18800,
      clientHeight: 640,
      userInitiated: false,
    });
    assert.equal(scrollRes.isProgrammatic, false, "离底归零不得被误判为程序滚动目标而跳过回底");
    assert.equal(scrollRes.state.autoFollow, true, "非用户挤小归零必须保持 autoFollow=true");

    // 3) 跟随态程序滚动旧回声落在距底 >100px 时也不得闪出回底按钮
    controller.markProgrammaticScroll();
    controller.syncScrollTop(18000);
    const echoRes = controller.onScroll({
      scrollTop: 18000,
      scrollHeight: 18800,
      clientHeight: 640,
      userInitiated: false,
    });
    assert.equal(echoRes.isProgrammatic, true);
    assert.equal(echoRes.state.showJumpToBottom, false, "跟随态程序滚动回声不得闪出回底按钮");

    executor.dispose();
  });
});

test("阶段 3 回归：非跟随态下拦截 @tanstack/virtual-core 残留 _clampedAdjustment 延迟重放（无 behavior），仅放行显式导航", () => {
  let scrollTop = 19533;
  const scrollEl = {
    isConnected: true,
    scrollHeight: 20347,
    clientHeight: 794,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v) {
      scrollTop = Math.max(0, Math.min(20347 - 794, v));
    },
  };
  const controller = createScrollAnchorController({ initialAutoFollow: false });
  let clearAnchorCalls = 0;
  let nonFollowCancelCalls = 0;
  const scrollToFn = createTranscriptVirtualizerScrollToFn({
    controller,
    anchorExecutor: {
      isInLayoutMotion: () => false,
      isSkipFollowAlignActive: () => false,
      clearReadingAnchor: () => {
        clearAnchorCalls += 1;
      },
    },
    getScrollElement: () => scrollEl,
    onNonFollowScrollWritten: () => {
      nonFollowCancelCalls += 1;
    },
  });
  const fakeInstance = { scrollElement: scrollEl, scrollOffset: 19533, cancelScroll: () => {} };

  // 1) 模拟 _retryClampedAdjustment 延迟重放（behavior === undefined）：不得改写 scrollTop，不得清阅读锚点或取消定格位移
  scrollToFn(19534, { behavior: undefined, adjustments: undefined }, fakeInstance);
  assert.equal(scrollTop, 19533, "非跟随态不得被残留 _clampedAdjustment 改写 scrollTop");
  assert.equal(clearAnchorCalls, 0);
  assert.equal(nonFollowCancelCalls, 0);

  // 2) 模拟非跟随态内部 adjustments 回调：同样忽略
  scrollToFn(19533, { behavior: "auto", adjustments: 20 }, fakeInstance);
  assert.equal(scrollTop, 19533);
  assert.equal(nonFollowCancelCalls, 0);

  // 3) 显式导航（scrollToIndex / scrollToOffset，带明确 behavior 且无 adjustments）：正常执行并清锚点
  scrollToFn(12000, { behavior: "auto", adjustments: undefined }, fakeInstance);
  assert.equal(scrollTop, 12000, "显式导航调用必须正常写入 scrollTop");
  assert.equal(clearAnchorCalls, 1);
  assert.equal(nonFollowCancelCalls, 1);

  // 4) 验收修复（Carbon #7）：behavior="smooth" 同步写入后不得残留 programmaticNavActive
  scrollToFn(12000, { behavior: "smooth", adjustments: undefined }, fakeInstance);
  assert.equal(controller.isProgrammaticNavigationActive(), false, "同步写完已在目标位的 smooth 导航不得残留 programmaticNavActive");
});

test("验收修复（Carbon #2 / #3 / #4）：右键或触控打断按住正文须触发中断清理；scrollTranscriptElementIntoView 经唯一写入扣减留白并清理无滚动导航锁", async () => {
  // 1) Carbon #3：左键按住正文期间点右键或触发 clearDirectGesture({ clearPointerDrag: true })，必须触发 onContentPointerInterrupted
  const docListeners = new Map();
  const winListeners = new Map();
  const add = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const rem = (map, type, fn) => map.get(type)?.delete(fn);
  const el = {
    scrollTop: 800,
    scrollHeight: 2400,
    clientHeight: 600,
    clientWidth: 900,
    contains: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  let interrupted = 0;
  let ended = 0;
  const tracker = createUserScrollInteractionTracker({
    el,
    getLastScrollTop: () => 800,
    onKeyboardFocusScrollUp: () => {},
    onContentPointerEnd: () => {
      ended += 1;
    },
    onContentPointerInterrupted: () => {
      interrupted += 1;
    },
    doc: { addEventListener: (t, f) => add(docListeners, t, f), removeEventListener: (t, f) => rem(docListeners, t, f) },
    win: { addEventListener: (t, f) => add(winListeners, t, f), removeEventListener: (t, f) => rem(winListeners, t, f) },
  });

  // 左键按下正文 → 未松手点右键（触发 document pointerdown capture）
  assert.equal(tracker.onPointerDown({ button: 0, pointerType: "mouse", clientX: 100, clientY: 100, offsetX: 100, offsetY: 100, target: {} }), "content");
  for (const fn of docListeners.get("pointerdown") ?? []) fn({ button: 2, target: {} });
  assert.equal(interrupted, 1, "左键按住正文期间按下右键必须触发 onContentPointerInterrupted 清理定格态");
  assert.equal(ended, 0);

  // 再次左键按住正文 → touchstart 调 clearDirectGesture({ clearPointerDrag: true })
  assert.equal(tracker.onPointerDown({ button: 0, pointerType: "mouse", clientX: 100, clientY: 100, offsetX: 100, offsetY: 100, target: {} }), "content");
  tracker.clearDirectGesture({ clearPointerDrag: true });
  assert.equal(interrupted, 2, "触控打断左键按住正文时同样必须触发 onContentPointerInterrupted");
  tracker.dispose();

  // 2) Carbon #2 & #4：scrollTranscriptElementIntoView 经唯一写入函数居中定位并在无滚动时立即清 programmaticNavActive
  assert.equal(typeof scrollTranscriptElementIntoView, "function");
  let scrollerTop = 400;
  const scrollerStyle = new Map();
  const scroller = {
    scrollHeight: 3000,
    clientHeight: 600,
    get scrollTop() {
      return scrollerTop;
    },
    set scrollTop(v) {
      scrollerTop = Math.max(0, Math.min(2400, v));
    },
    style: {
      setProperty: (k, v) => scrollerStyle.set(k, String(v)),
      removeProperty: k => scrollerStyle.delete(k),
      getPropertyValue: k => scrollerStyle.get(k) ?? "",
    },
    getBoundingClientRect: () => ({ top: 0, height: 600 }),
  };
  const ctrl = createScrollAnchorController({ initialAutoFollow: false });
  ctrl.beginProgrammaticNavigation({ smooth: true, targetTop: 740 });
  const targetNode = { getBoundingClientRect: () => ({ top: 600, height: 80 }) };
  const moved = scrollTranscriptElementIntoView(scroller, targetNode, { block: "center", controller: ctrl, source: "message-nav" });
  assert.equal(moved.wrote, true);
  assert.equal(scrollerTop, 740, "scrollTranscriptElementIntoView 必须按居中公式经唯一写入函数写入 scrollTop");
  assert.equal(getLastWrittenTranscriptScrollTop(scroller), 740);
  assert.equal(ctrl.isProgrammaticNavigationActive(), false, "同步居中写入完成后必须清除 programmaticNavActive");

  // OPT-042 5.2：存在 120px 停靠留白时，可见高为 600-120=480，centerPad=(480-80)/2=200 => 400+600-200=800
  const { writeDockReservePx } = await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/dockReserve.ts");
  scrollerTop = 400;
  writeDockReservePx(scroller, 120);
  const movedWithReserve = scrollTranscriptElementIntoView(scroller, targetNode, { block: "center", controller: ctrl, source: "message-nav" });
  assert.equal(movedWithReserve.wrote, true);
  assert.equal(scrollerTop, 800, "scrollTranscriptElementIntoView 居中定位必须扣掉停靠留白 120px");
  writeDockReservePx(scroller, 0);
  scrollerTop = 740;

  // 目标已在正中心（不产生滚动）：同样必须立即清除 programmaticNavActive 并保留落点
  ctrl.beginProgrammaticNavigation({ smooth: true, targetTop: 740 });
  const alreadyCenteredNode = { getBoundingClientRect: () => ({ top: 260, height: 80 }) };
  const stayed = scrollTranscriptElementIntoView(scroller, alreadyCenteredNode, { block: "center", controller: ctrl, source: "message-nav" });
  assert.equal(stayed.wrote, false);
  assert.equal(ctrl.isProgrammaticNavigationActive(), false, "目标已在中心无需滚动时不得残留 programmaticNavActive");
});

test("冷打开 startRenderingFromBottom：items 从 0 -> N 首次填充直接从估算末尾起算可见窗口，杜绝先渲染顶部再销毁重画底部", () => {
  assert.equal(resolveStartFromBottomScrollOffset(18000, 800), 17200);
  assert.equal(resolveStartFromBottomScrollOffset(480, 800), 0, "短会话总高不超视口时偏移必须归零");
  assert.equal(resolveStartFromBottomScrollOffset(Number.NaN, 800), 0);

  const heights = Array.from({ length: 90 }, (_, idx) => (idx % 3 === 2 ? 360 : idx % 3 === 1 ? 64 : 120));
  const v = new Virtualizer({
    count: 0,
    getScrollElement: () => null,
    estimateSize: i => heights[i] ?? 160,
    getItemKey: i => `cold-${i}`,
    initialOffset: 0,
    initialRect: { width: 1200, height: 800 },
    observeElementRect: () => () => {},
    observeElementOffset: () => () => {},
    overscan: 1,
    onChange: () => {},
  });
  assert.deepEqual(v.getVirtualItems(), [], "空态挂槽不应产出任何行");

  v.setOptions({ ...v.options, count: heights.length });
  const anchoredOffset = anchorVirtualizerToEstimatedBottom(v);
  assert.equal(anchoredOffset, v.getTotalSize() - 800);
  const firstFrameItems = v.getVirtualItems();
  assert.ok(firstFrameItems.length > 0 && firstFrameItems.length <= 8, `首帧应只挂载底部可见行+overscan=1，实际 ${firstFrameItems.length}`);
  assert.equal(firstFrameItems[firstFrameItems.length - 1].index, 89, "首帧末行必须是最新一条消息");
  assert.ok(firstFrameItems[0].index >= 80, `冷打开首帧严禁挂载顶部旧行，实际首行 index=${firstFrameItems[0].index}`);

  const vtSrc = readFileSync(path.resolve(import.meta.dirname, "..", "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(vtSrc, /anchorVirtualizerToEstimatedBottom\(this\.instance\)/, "TranscriptVirtualizerDriver 必须在 getVirtualItems 前锚定末尾偏移");

  // FSL 清理回归：无残态下左键点击侧栏/页面外部，handleDocumentPointerDown 不得读取 clientHeight/scrollHeight/getBoundingClientRect
  let domLayoutReads = 0;
  const docMap = new Map();
  const spyEl = {
    get clientHeight() {
      domLayoutReads += 1;
      return 800;
    },
    get scrollHeight() {
      domLayoutReads += 1;
      return 3000;
    },
    getBoundingClientRect() {
      domLayoutReads += 1;
      return { left: 0, right: 900, top: 0, bottom: 800, width: 900, height: 800 };
    },
    contains: () => false,
    addEventListener() {},
    removeEventListener() {},
  };
  const fslTracker = createUserScrollInteractionTracker({
    el: spyEl,
    doc: {
      addEventListener: (t, fn) => {
        if (!docMap.has(t)) docMap.set(t, new Set());
        docMap.get(t).add(fn);
      },
      removeEventListener: (t, fn) => docMap.get(t)?.delete(fn),
    },
    win: { addEventListener() {}, removeEventListener() {} },
  });
  for (const fn of docMap.get("pointerdown") ?? []) fn({ button: 0, pointerType: "mouse", target: {} });
  assert.equal(domLayoutReads, 0, "无残态左键点击页面其他区域不得触发任何 DOM 几何同步回流");
  fslTracker.dispose();
});

test("阶段 3 & 3.1 返工回归（R7/S3）与 OPT-042 A20：taskPlanScroll 交接正文走唯一写入函数且标记 userInitiated，收放位移只算一次", async () => {
  const { mountTaskPlanScroll } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/taskPlanScroll.ts");
  const { getLastTranscriptScrollWrite, getLastWrittenTranscriptScrollTop, measureUserScrollDelta } = await importWorkspaceModule(
    "apps/elves-workspace/src/engines/virtual/transcriptScrollWriter.ts",
  );
  const { createComposerScrollController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/useMobileComposerScroll.ts");

  // R7：.turn-plan 滚轮越界交接给 messages 时，必须经唯一写入函数更新落点并标明 userInitiated=true
  const wheelListeners = [];
  const planDetails = { open: true };
  const planList = {
    isConnected: true,
    parentElement: planDetails,
    scrollTop: 0,
    scrollHeight: 120,
    clientHeight: 120,
    closest: sel => (sel === ".turn-plan-block > .turn-plan" ? planList : null),
  };
  const messagesEl = {
    isConnected: true,
    scrollTop: 500,
    scrollHeight: 1200,
    clientHeight: 400,
    classList: { add() {}, remove() {} },
    contains: node => node === planList,
    addEventListener(type, fn) {
      if (type === "wheel") wheelListeners.push(fn);
    },
    removeEventListener() {},
  };
  const targetInPlan = {
    parentElement: planList,
  };
  const handle = mountTaskPlanScroll(messagesEl, { onConversationScroll: () => {} });
  try {
    let prevented = false;
    for (const fn of wheelListeners) {
      fn({
        target: targetInPlan,
        cancelable: true,
        defaultPrevented: false,
        deltaX: 0,
        deltaY: -60,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault() {
          prevented = true;
        },
      });
    }
    assert.equal(prevented, true);
    assert.equal(messagesEl.scrollTop, 440, "R7: 向上滚轮交接应将 messages.scrollTop 从 500 移至 440");
    assert.equal(getLastWrittenTranscriptScrollTop(messagesEl), 440, "R7: 唯一写入函数落点必须同步更新为 440");
    assert.equal(getLastTranscriptScrollWrite(messagesEl)?.userInitiated, true, "R7: 落点记录必须标明 userInitiated=true");
    assert.equal(getLastTranscriptScrollWrite(messagesEl)?.previousActualTop, 500, "R7: 落点记录必须保留 previousActualTop=500");

    // A20 收放断言：taskPlanScroll 经唯一写入函数交接的 -60px 位移由 measureUserScrollDelta 只计一次并按 2:1 驱动手机收起，电脑端锁定不动
    assert.equal(typeof measureUserScrollDelta, "function", "A20: transcriptScrollWriter 必须导出 measureUserScrollDelta");
    const deltaOnce = measureUserScrollDelta(messagesEl, {
      scrollTop: messagesEl.scrollTop,
      scrollHeight: messagesEl.scrollHeight,
      clientHeight: messagesEl.clientHeight,
      lastScrollTop: 500,
    });
    assert.equal(deltaOnce, -60, "A20: 任务清单交接给正文的位移必须只算一次 -60px");
    assert.equal(
      measureUserScrollDelta(messagesEl, {
        scrollTop: messagesEl.scrollTop,
        scrollHeight: messagesEl.scrollHeight,
        clientHeight: messagesEl.clientHeight,
        lastScrollTop: messagesEl.scrollTop,
      }),
      0,
      "A20: 同一落点二次读取不得重复计入收放位移",
    );
    const mobileCtrl = createComposerScrollController({
      enabled: true,
      isNarrowViewport: () => true,
      canCollapseNow: () => true,
      getInputHeight: () => 80,
    });
    const desktopCtrl = createComposerScrollController({
      enabled: false,
      isNarrowViewport: () => false,
      canCollapseNow: () => false,
      getInputHeight: () => 80,
    });
    mobileCtrl.scrollConversation(deltaOnce, messagesEl);
    desktopCtrl.scrollConversation(deltaOnce, messagesEl);
    assert.equal(mobileCtrl.getReveal(), 1 - 60 / 160, "A20: 手机竖屏主会话收起比例必须为 2:1（60/160）");
    assert.equal(desktopCtrl.getReveal(), 1, "A20: 电脑端锁定收放时 reveal 保持 1");
  } finally {
    handle.dispose();
  }
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const taskPlanSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/taskPlanScroll.ts"), "utf8");
  assert.equal(/\.scrollTop\s*=/.test(taskPlanSource), false, "R7: taskPlanScroll.ts 内不得再保留裸 .scrollTop = 赋值");

  // S3：左键按住正文暂挂跟随期间未上滚即切出保活槽，应在 persistCurrentSnapshot 之前恢复按住前 autoFollow
  const vtSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(
    vtSource,
    /restorePendingFollowHoldBeforeDeactivate/,
    "S3: VirtualizedTranscript.tsx 必须定义并在保活槽切出保存快照前调用 restorePendingFollowHoldBeforeDeactivate",
  );
  assert.match(
    vtSource,
    /restorePendingFollowHoldBeforeDeactivateRef\.current\?\.\(\)[\s\S]{0,200}persistCurrentSnapshot\(/,
    "S3: 保活槽失活保存快照前必须先同步恢复未上滚的左键暂挂跟随状态",
  );
});

test("阶段 3.5+3.6 联合返工（R35-1 / R35-2）：保活槽重激活恢复快照顺序、registerTranscriptDockReconciler 位于 subscribe 之后及回底按钮子节点穿透", async () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const vtSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");

  // R35-1①：VirtualizedTranscriptCore 建 reactivatedRestorePendingRef 并在重激活非跟随时从 scrollSnapshotStore 恢复快照
  assert.match(vtSource, /reactivatedRestorePendingRef\s*=\s*useRef/, "R35-1：VirtualizedTranscriptCore 必须声明 reactivatedRestorePendingRef");

  // R35-1③：registerTranscriptDockReconciler 所在 useLayoutEffect 必须位于 controller.subscribe(syncState) 之后（restoreIdx > subIdx）
  const subIdx = vtSource.indexOf("controller.subscribe(syncState)");
  const reconcileIdx = vtSource.indexOf("registerTranscriptDockReconciler(el");
  assert.ok(subIdx > 0 && reconcileIdx > 0, "R35-1：应定位到 controller.subscribe 与 registerTranscriptDockReconciler");
  assert.ok(reconcileIdx > subIdx, `R35-1：registerTranscriptDockReconciler(${reconcileIdx}) 必须位于 controller.subscribe(${subIdx}) 之后`);

  // R35-1③：!autoFollow 分支使用 runtimeItemsRef.current.length 重试 applyDetachedScrollRestore（禁读闭包 items.length）
  const reconcileSlice = vtSource.slice(reconcileIdx, reconcileIdx + 1200);
  assert.match(reconcileSlice, /runtimeItemsRef\.current\.length\s*>\s*0/, "R35-1：dock reconciler 必须使用 runtimeItemsRef.current.length 守卫重试恢复");
  assert.match(reconcileSlice, /applyDetachedScrollRestore\(/, "R35-1：dock reconciler 在 !autoFollow 分支必须重试 applyDetachedScrollRestore");

  // R35-2①：JumpToBottomButton 内部动画点与箭头 SVG 必须带 pointer-events-none，防手机端点击偏移命中弹跳子节点
  const dotsIdx = vtSource.indexOf("scroll-working-dots");
  assert.ok(dotsIdx > 0);
  const btnSlice = vtSource.slice(dotsIdx - 60, dotsIdx + 900);
  assert.match(
    btnSlice,
    /scroll-working-dots[^"]*pointer-events-none|pointer-events-none[^"]*scroll-working-dots/,
    "R35-2：.scroll-working-dots 必须带 pointer-events-none",
  );
  assert.match(btnSlice, /function JumpBottomArrowIcon[\s\S]{0,420}pointer-events-none/, "R35-2：JumpBottomArrowIcon <svg> 必须带 pointer-events-none");
});

test("阶段 4（4-9 / OPT-049 P-1）：流式独立 assistant 行收编进同轮 activity 行的净减高计入 --messages-shrink-buffer，轮末折叠/手动切换/调宽/切会话仍返回 0", () => {
  // 1) 纯函数直测：独立流式 assistant 行（带底栏占位 80px）卸载并收编进同轮新增或增长的 activity 行，吸收净减高 36px
  const prevWave0 = new Map([
    ["s1::t1:pending-thinking", { height: 32, absorbable: false, role: "activity", turnKey: "turn:t1" }],
    ["s1::msg-c1", { height: 80, absorbable: true, role: "assistant", turnKey: "turn:t1" }],
  ]);
  const curWave0 = new Map([["s1::t1-activity-1", { height: 76, absorbable: false, role: "activity", turnKey: "turn:t1" }]]);
  assert.equal(
    computeAbsorbableStreamingShrinkPx(prevWave0, curWave0),
    36,
    "首波独立流式说明（32+80=112px）收编进新建 ActivityGroup（76px）时必须返回 36px 净减高",
  );

  const prevWave1 = new Map([
    ["s1::t1-activity-1", { height: 120, absorbable: false, role: "activity", turnKey: "turn:t1" }],
    ["s1::msg-c2", { height: 80, absorbable: true, role: "assistant", turnKey: "turn:t1" }],
  ]);
  const curWave1 = new Map([["s1::t1-activity-1", { height: 164, absorbable: false, role: "activity", turnKey: "turn:t1" }]]);
  assert.equal(
    computeAbsorbableStreamingShrinkPx(prevWave1, curWave1),
    36,
    "次波独立流式说明（80px）收编进同轮既有增长 ActivityGroup（120->164px）时必须返回 36px 净减高",
  );

  // 排除项：轮末自动折叠（cur 为空或 activity 自身变矮）、跨轮次不匹配、手动折行/Mermaid 切换均返回 0
  assert.equal(computeAbsorbableStreamingShrinkPx(prevWave1, new Map()), 0, "轮末 turn/completed 退出流式态时不得吸收减高");
  const curCollapsedActivity = new Map([["s1::t1-activity-1", { height: 32, absorbable: false, role: "activity", turnKey: "turn:t1" }]]);
  assert.equal(computeAbsorbableStreamingShrinkPx(prevWave1, curCollapsedActivity), 0, "ActivityGroup 折叠变矮（120->32px）严禁误判为收编吸收");
  const curOtherTurn = new Map([["s1::t2-activity-1", { height: 164, absorbable: false, role: "activity", turnKey: "turn:t2" }]]);
  assert.equal(computeAbsorbableStreamingShrinkPx(prevWave1, curOtherTurn), 0, "跨轮次/切会话不同 turnId 的 activity 行不得误吸收");

  // 2) 执行器联动：包含新挂载 activity 行的首波收编帧同样写入 --messages-shrink-buffer，而轮末自动折叠、手动非吸收令牌、调宽与切会话立即清零
  withMockAnchorEnv({ width: 960, height: 640, initialTop: 1272, initialHeight: 1912 }, env => {
    let streamingOrRunning = true;
    let listWidth = 960;
    const makeTypedRow = (idx, id, role, streaming, turnId, top, h) => ({
      isConnected: true,
      hasAttribute: attr => attr === "data-index",
      getAttribute: attr => {
        if (attr === "data-index") return String(idx);
        if (attr === "data-row-id" || attr === "data-row-key") return id;
        if (attr === "data-row-role") return role;
        if (attr === "data-row-streaming") return streaming ? "true" : null;
        if (attr === "data-turn-id") return turnId;
        return null;
      },
      getBoundingClientRect: () => ({
        top: top - env.getTop(),
        bottom: top - env.getTop() + h,
        left: 0,
        right: listWidth,
        width: listWidth,
        height: h,
      }),
    });

    const pendingRow = makeTypedRow(10, "t1:pending-thinking", "activity", false, "t1", 1800, 32);
    const streamingReplyRow = makeTypedRow(11, "msg-c1", "assistant", true, "t1", 1832, 80);
    const list = {
      isConnected: true,
      get clientWidth() {
        return listWidth;
      },
      children: [pendingRow, streamingReplyRow],
      querySelector: () => null,
    };

    const controller = createScrollAnchorController({ initialAutoFollow: true });
    controller.syncScrollTop(1272);
    const settledInfos = [];
    const exec = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => env.scroller,
      getListEl: () => list,
      getRuntimeContext: () => ({ itemCount: 12, isStreamingOrRunning: streamingOrRunning }),
      onLayoutSettled: (_s, _l, info) => settledInfos.push(info),
    });
    exec.attach();
    exec.observeRow(pendingRow);
    exec.observeRow(streamingReplyRow);
    env.triggerResize([{ target: pendingRow }, { target: streamingReplyRow }]);
    assert.equal(controller.getState().shrinkBufferPx, 0);

    // 工具到达：独立 streaming assistant 行卸载，新挂载同轮 t1-activity-1（76px），总高 1912 -> 1876（-36px）；
    // 真实浏览器中 itemsLength 变化会先触发 useLayoutEffect -> attach()，且 Chromium 在派发 ResizeObserver 前会先把 scrollTop 向下钳位 36px（1272 -> 1236），
    // 均不得提前覆盖 prevRealContentHeight/prevMountedRows 或误判为向上滚动而吞掉缓冲。
    const consolidatedActivityRow = makeTypedRow(10, "t1-activity-1", "activity", false, "t1", 1800, 76);
    list.children = [consolidatedActivityRow];
    exec.unobserveRow(pendingRow);
    exec.unobserveRow(streamingReplyRow);
    exec.observeRow(consolidatedActivityRow);
    env.setTotalHeight(1876);
    env.scroller.scrollTop = 1236;
    exec.attach();
    env.triggerResize([{ target: consolidatedActivityRow }]);
    assert.equal(controller.getState().shrinkBufferPx, 36, "新挂载同轮 ActivityGroup 收编独立流式说明时必须垫入 36px 收缩缓冲");
    assert.equal(env.scroller.style.getPropertyValue("--messages-shrink-buffer"), "36px");
    assert.equal(settledInfos.at(-1)?.absorbedShrink, true, "收编吸收减高帧必须通知 followGlide 跳过整表下滑过渡，避免回垫后视口反弹");

    // 手动切换 Mermaid / 代码折行（markNonAbsorbingChange）：必须立即清零缓冲且不吸收变矮
    exec.markNonAbsorbingChange();
    env.setTotalHeight(1840);
    env.triggerResize([{ target: consolidatedActivityRow }]);
    assert.equal(controller.getState().shrinkBufferPx, 0, "手动折行/Mermaid 切换不得吸收减高");
    assert.equal(env.scroller.style.getPropertyValue("--messages-shrink-buffer"), "");

    // 次波再次收编垫入 36px 后，调宽 >= 1px 必须立即清零缓冲
    const secondStreamingRow = makeTypedRow(11, "msg-c2", "assistant", true, "t1", 1876, 80);
    list.children = [consolidatedActivityRow, secondStreamingRow];
    exec.observeRow(secondStreamingRow);
    env.setTotalHeight(1920);
    env.triggerResize([{ target: secondStreamingRow }]);
    const grownActivityRow = makeTypedRow(10, "t1-activity-1", "activity", false, "t1", 1800, 120);
    list.children = [grownActivityRow];
    exec.unobserveRow(secondStreamingRow);
    env.setTotalHeight(1884);
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(controller.getState().shrinkBufferPx, 36, "既有同轮 ActivityGroup 增高收编次波说明时同样必须垫入 36px 缓冲");

    listWidth = 920;
    env.scroller.clientWidth = 920;
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(controller.getState().shrinkBufferPx, 0, "容器调宽 >= 1px 必须清零收缩缓冲");

    // 轮末 ActivityGroup 自动折叠（isStreamingOrRunning=false，高度骤减 200px，E2b①/②）：严禁吸收
    streamingOrRunning = false;
    const finalCollapsedActivity = makeTypedRow(10, "t1-activity-1", "activity", false, "t1", 1800, 32);
    const finalReply = makeTypedRow(11, "msg-final", "assistant", false, "t1", 1832, 120);
    list.children = [finalCollapsedActivity, finalReply];
    env.setTotalHeight(1684);
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(controller.getState().shrinkBufferPx, 0, "轮末 ActivityGroup 自动折叠不得写入收缩缓冲（守护 E2b①/②）");

    // 4.5) MUST-3 回归：isStreamingOrRunning=true 期间（如 Codex 停止钩子或 AGY splitEnd 间隙），
    // 原地定态完成的 assistant 行失去 data-row-streaming="true" 但仍挂载在 DOM 中时，绝不得被误判为“已卸载流式行”并命中同轮折叠 activity 错垫收缩缓冲。
    streamingOrRunning = true;
    const foldedActRow = makeTypedRow(10, "t2-activity-1", "activity", false, "t2", 1800, 32);
    const liveReplyRow = makeTypedRow(11, "msg-settled-in-place", "assistant", true, "t2", 1832, 120);
    const unrelatedShrinkRow = makeTypedRow(9, "msg-older-1", "assistant", false, "t0", 1680, 120);
    list.children = [unrelatedShrinkRow, foldedActRow, liveReplyRow];
    exec.observeRow(unrelatedShrinkRow);
    exec.observeRow(foldedActRow);
    exec.observeRow(liveReplyRow);
    env.setTotalHeight(1952);
    env.scroller.scrollTop = 1312;
    env.triggerResize([{ target: liveReplyRow }]);
    assert.equal(controller.getState().shrinkBufferPx, 0);

    // 仅将 liveReplyRow 的 data-row-streaming 切换为 "false"（仍在 DOM 中，未卸载），同时同帧发生非流式减高 -24px
    const settledInPlaceRow = makeTypedRow(11, "msg-settled-in-place", "assistant", false, "t2", 1808, 120);
    const shrunkUnrelatedRow = makeTypedRow(9, "msg-older-1", "assistant", false, "t0", 1680, 96);
    list.children = [shrunkUnrelatedRow, foldedActRow, settledInPlaceRow];
    env.setTotalHeight(1928);
    env.scroller.scrollTop = 1288;
    const beforeSettledCount = settledInfos.length;
    env.triggerResize([{ target: env.scroller }]);
    assert.equal(
      controller.getState().shrinkBufferPx,
      0,
      "isStreamingOrRunning=true 下原地定态完成但仍在 DOM 中的 assistant 行绝不得误算入 waveConsolidationShrink",
    );
    assert.equal(
      settledInfos.slice(beforeSettledCount).at(-1)?.absorbedShrink,
      false,
      "原地定态完成的 assistant 行未卸载，不得错置 absorbedShrink=true / skipListGlide=true",
    );
    // 同步核对纯函数 computeAbsorbableStreamingShrinkPx 传入 curMountedKeys 同样返回 0
    const prevInPlace = new Map([
      ["t2-activity-1", { height: 32, absorbable: false, role: "activity", turnKey: "turn:t2", index: 10 }],
      ["msg-settled-in-place", { height: 120, absorbable: true, role: "assistant", turnKey: "turn:t2", index: 11 }],
    ]);
    const curInPlace = new Map([["t2-activity-1", { height: 32, absorbable: false, role: "activity", turnKey: "turn:t2", index: 10 }]]);
    assert.equal(
      computeAbsorbableStreamingShrinkPx(prevInPlace, curInPlace, {
        isAutoFollow: true,
        scrolledUp: false,
        curMountedKeys: new Set(["t2-activity-1", "msg-settled-in-place"]),
      }),
      0,
      "纯函数在 curMountedKeys 包含目标行时必须返回 0",
    );
    // 两帧收编（R2）：上一帧原地转定态（保留候选高度、本帧不垫缓冲），下一帧真正卸载收编进同轮增长的 activity 时仍须完整吸收 36px 净减高
    const consolidatedActRow = makeTypedRow(10, "t2-activity-1", "activity", false, "t2", 1800, 116);
    list.children = [shrunkUnrelatedRow, consolidatedActRow];
    env.setTotalHeight(1892);
    env.scroller.scrollTop = 1252;
    env.triggerResize([{ target: consolidatedActRow }]);
    assert.equal(controller.getState().shrinkBufferPx, 36, "两帧先定态后收编仍须吸收 36px 收缩缓冲（R2）");

    // 切会话重置：缓冲保持 0
    controller.reset({ autoFollow: true });
    exec.syncBaseline();
    assert.equal(controller.getState().shrinkBufferPx, 0);
    exec.dispose();
  });
});

test("阶段 4（4-9 / OPT-049 P-2）：autoFollow=true 禁闪回底圆钮、脱附 >100px 正常显隐，且后台切回前台同帧贴底同步按钮", () => {
  const controller = createScrollAnchorController({ initialAutoFollow: true });
  controller.syncScrollTop(18000);

  // 1) autoFollow === true 时后台流式瞬态撑高（distanceFromBottom = 3860 > 100）：onScroll 与 syncJumpToBottomVisibility 均不得点亮按钮
  const bgScrollRes = controller.onScroll({
    scrollTop: 18000,
    scrollHeight: 22500,
    clientHeight: 640,
    userInitiated: false,
  });
  assert.equal(bgScrollRes.state.autoFollow, true);
  assert.equal(bgScrollRes.state.showJumpToBottom, false, "autoFollow=true 时 onScroll 收到瞬态距底 >100px 不得闪现回底圆钮");

  const bgSyncState = controller.syncJumpToBottomVisibility({
    scrollTop: 18000,
    scrollHeight: 22500,
    clientHeight: 640,
  });
  assert.equal(bgSyncState.autoFollow, true);
  assert.equal(bgSyncState.showJumpToBottom, false, "autoFollow=true 时 syncJumpToBottomVisibility 收到瞬态距底 >100px 不得闪现回底圆钮");

  // 2) 用户上滑脱附（autoFollow === false）：距底 > 100px 必须正常显示回底圆钮，<= 100px 隐藏
  controller.onUserScrollIntent("up");
  assert.equal(controller.getState().autoFollow, false);
  const detachedSyncFar = controller.syncJumpToBottomVisibility({
    scrollTop: 21700,
    scrollHeight: 22500,
    clientHeight: 640,
  });
  assert.equal(detachedSyncFar.showJumpToBottom, true, "脱附后距底 160px (>100px) 必须保持回底圆钮可见");
  const detachedScrollFar = controller.onScroll({
    scrollTop: 21700,
    scrollHeight: 22500,
    clientHeight: 640,
    userInitiated: true,
  });
  assert.equal(detachedScrollFar.state.showJumpToBottom, true, "脱附后用户滚动在距底 >100px 处回底圆钮必须保持可见");
  const detachedSyncNear = controller.syncJumpToBottomVisibility({
    scrollTop: 21780,
    scrollHeight: 22500,
    clientHeight: 640,
  });
  assert.equal(detachedSyncNear.showJumpToBottom, false, "脱附后距底 80px (<=100px) 应隐藏回底圆钮");

  // 3) VirtualizedTranscript visibilitychange（hidden -> visible）：激活槽且 autoFollow=true 时同帧贴底并同步按钮状态
  const listeners = new Map();
  const mockDoc = {
    hidden: false,
    visibilityState: "visible",
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  const mockEl = { scrollTop: 18000, scrollHeight: 22500, clientHeight: 640 };
  let activeSlot = true;
  let followCalls = 0;
  controller.jumpToBottom();
  const disposeWake = installTranscriptVisibilityWakeListener(
    mockDoc,
    () => activeSlot,
    () => mockEl,
    controller,
    () => {
      followCalls += 1;
      mockEl.scrollTop = mockEl.scrollHeight - mockEl.clientHeight;
    },
  );

  // visible -> hidden 不触发贴底
  mockDoc.hidden = true;
  mockDoc.visibilityState = "hidden";
  listeners.get("visibilitychange")?.();
  assert.equal(followCalls, 0);

  // 后台撑高后 hidden -> visible：同帧执行 scrollFollowToEnd 并同步按钮为 false
  mockEl.scrollHeight = 24600;
  mockDoc.hidden = false;
  mockDoc.visibilityState = "visible";
  listeners.get("visibilitychange")?.();
  assert.equal(followCalls, 1, "激活槽在 autoFollow=true 下从后台唤醒必须同帧触发 scrollFollowToEnd");
  assert.equal(mockEl.scrollTop, 24600 - 640);
  assert.equal(controller.getState().showJumpToBottom, false);

  // 脱附态（autoFollow=false）切后台再唤醒：严禁强拉回底，且距底 >100px 时按钮保持 true
  controller.onUserScrollIntent("up");
  mockEl.scrollTop = 20000;
  mockDoc.hidden = true;
  mockDoc.visibilityState = "hidden";
  listeners.get("visibilitychange")?.();
  mockDoc.hidden = false;
  mockDoc.visibilityState = "visible";
  listeners.get("visibilitychange")?.();
  assert.equal(followCalls, 1, "脱附阅读态后台唤醒严禁强拉回底");
  assert.equal(controller.getState().showJumpToBottom, true, "脱附阅读态唤醒后距底 >100px 必须保留回底按钮");

  // 非激活保活槽（active=false）或卸载后不响应
  controller.jumpToBottom();
  activeSlot = false;
  mockDoc.hidden = true;
  mockDoc.visibilityState = "hidden";
  listeners.get("visibilitychange")?.();
  mockDoc.hidden = false;
  mockDoc.visibilityState = "visible";
  listeners.get("visibilitychange")?.();
  assert.equal(followCalls, 1, "后台隐藏保活槽（active=false）不得响应 visibilitychange");

  disposeWake();
  assert.equal(listeners.has("visibilitychange"), false, "卸载时必须清理 visibilitychange 监听器");

  // 回归防线（R-05）：长回复行被滚出顶部 overscan（index < minCurIndex 或已有 activity 仅微增）与脱附阅读态严禁误算收编缓冲
  const scrollOffPrev = new Map([
    ["t1-msg-long", { height: 600, absorbable: true, role: "assistant", turnKey: "turn:t1", index: 5 }],
    ["t1-activity-1", { height: 80, absorbable: false, role: "activity", turnKey: "turn:t1", index: 8 }],
  ]);
  const scrollOffCur = new Map([["t1-activity-1", { height: 100, absorbable: false, role: "activity", turnKey: "turn:t1", index: 8 }]]);
  assert.equal(computeAbsorbableStreamingShrinkPx(scrollOffPrev, scrollOffCur), 0, "长回复行离开视口伴随已有 activity 微增不得误算 580px 虚假缓冲");
  assert.equal(
    computeAbsorbableStreamingShrinkPx(
      new Map([["t1-msg-note", { height: 100, absorbable: true, role: "assistant", turnKey: "turn:t1", index: 9 }]]),
      new Map([["t1-activity-1", { height: 64, absorbable: false, role: "activity", turnKey: "turn:t1", index: 9 }]]),
      { isAutoFollow: false },
    ),
    0,
    "脱附阅读态（isAutoFollow=false）绝不吸收卸载行减高",
  );

  const vtAst = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx");
  assert.match(
    vtAst.source,
    /installTranscriptVisibilityWakeListener\(/,
    "VirtualizedTranscript 必须接入 installTranscriptVisibilityWakeListener 处理后台唤醒",
  );
  const wakeCallIdx = vtAst.source.lastIndexOf("installTranscriptVisibilityWakeListener(");
  assert.ok(wakeCallIdx > 0, "必须定位到 VirtualizedTranscript 中实际的 installTranscriptVisibilityWakeListener 调用处而非顶部 import");
  assert.doesNotMatch(vtAst.source.slice(wakeCallIdx, wakeCallIdx + 1400), /setTimeout|Date\.now|performance\.now/, "后台唤醒逻辑严禁引入定时器或毫秒时间窗口");
});

test('UI-050: 点击文件芯片推栏 { mode: "target" } 优先于 top/bottom，2-pass 对齐 <=0.5px 且收尾离底 >4px 自动脱离 autoFollow（无 stagedTarget 保持 OPT-025 原路径）', async () => {
  const { stageNextLayoutMotionTarget } = await importWorkspaceModule("apps/elves-workspace/src/engines/panel/offscreenFreeze.ts");

  // 1) autoFollow=true 贴底（及 scrollTop<=2 贴顶）下，beginLayoutMotion 优先命中 stagedTarget（不被 top/bottom 截胡），收尾离底 >4px 自动脱附并跳过 onFollowReconcile
  withMockAnchorEnv({ width: 950, height: 600, initialTop: 1400, initialHeight: 2000 }, env => {
    let chipDocTop = 1620; // 初始视口 top = 1620 - 1400 = 220
    let rowTargetDocTop = 1540;
    let rowTargetHeight = 320;
    const rowTarget = {
      ...env.buildNode(
        6,
        "row-target-chip",
        () => rowTargetDocTop,
        () => rowTargetHeight,
      ),
      nodeType: 1,
      parentElement: null,
    };
    const chipEl = {
      nodeType: 1,
      isConnected: true,
      parentElement: rowTarget,
      getClientRects() {
        const visualTop = chipDocTop - env.getTop();
        return [{ top: visualTop, bottom: visualTop + 22, left: 24, right: 288, width: 264, height: 22 }];
      },
      getBoundingClientRect() {
        return this.getClientRects()[0];
      },
    };
    const listEl = {
      isConnected: true,
      clientWidth: 950,
      children: [rowTarget],
      querySelector: () => null,
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === listEl) return true;
          cur = cur.parentElement ?? null;
        }
        return false;
      },
    };
    rowTarget.parentElement = listEl;

    const controller = createScrollAnchorController({ initialAutoFollow: true });
    let followReconcileCalls = 0;
    let exitObservedAutoFollow = null;
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => env.scroller,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 10, isStreamingOrRunning: false }),
      onExitLayoutMotion: () => {
        exitObservedAutoFollow = controller.getState().autoFollow;
      },
      onFollowReconcile: () => {
        followReconcileCalls += 1;
      },
    });
    executor.attach();
    executor.observeRow(rowTarget);

    // 1a) 贴底 autoFollow=true 下登记 chipEl：beginLayoutMotion 必须返回 rowTarget 免冻结，推栏折行上方 +70px、下方 +180px 后芯片视口偏移误差 <= 0.5px
    stageNextLayoutMotionTarget(chipEl);
    const began = executor.beginLayoutMotion();
    assert.equal(began.anchorEl, rowTarget, "UI-050: beginLayoutMotion 命中 target 时必须返回所属消息行免离屏冻结");

    // 推栏中上方段落折行增高 +70px，总高增加 +250px（2000 -> 2250，maxScrollTop = 1650）
    rowTargetDocTop += 70;
    chipDocTop += 70;
    rowTargetHeight += 180;
    env.setTotalHeight(2250);
    executor.alignLayoutMotion();
    assert.ok(Math.abs(chipEl.getClientRects()[0].top - 220) <= 0.5, "UI-050: 推栏起点对齐后芯片垂直偏移误差须 <= 0.5px");

    // 推栏结束解冻：maxScrollTop(1650) - scrollTop(1470) = 180 > 4，必须在 onExitLayoutMotion 前将 autoFollow 转为 false 并锚定 row-target-chip
    executor.endLayoutMotion();
    assert.ok(Math.abs(chipEl.getClientRects()[0].top - 220) <= 0.5, "UI-050: 推栏终态解冻后芯片垂直偏移误差须 <= 0.5px");
    assert.equal(controller.getState().autoFollow, false, "UI-050: 终态离底 >4px 时必须自动脱离 autoFollow 防吸底回弹");
    assert.equal(controller.getState().showJumpToBottom, true, "UI-050(REG-1): 推栏终态离底 >100px 脱离 autoFollow 后必须同步点亮回到底部圆钮");
    assert.equal(exitObservedAutoFollow, false, "UI-050: 脱离 autoFollow 必须发生在 onExitLayoutMotion 恢复虚拟器跟底之前");
    assert.equal(followReconcileCalls, 0, "UI-050: 目标推栏收尾严禁触发 onFollowReconcile 拉回底部");
    assert.equal(executor.getReadingAnchor()?.rowId, "row-target-chip", "UI-050: 收尾唯一一次 refreshReadingAnchor 须锁定目标所属消息行");

    // 1b) scrollTop <= 2（贴顶）下登记 chipEl 同样优先命中 { mode: "target" }，不被 { mode: "top" } 锁 0 截胡
    env.setTop(1);
    chipDocTop = 181; // 初始视口 top = 180
    stageNextLayoutMotionTarget(chipEl);
    executor.beginLayoutMotion();
    chipDocTop = 251; // 上方折行 +70px
    executor.alignLayoutMotion();
    executor.endLayoutMotion();
    assert.ok(Math.abs(chipEl.getClientRects()[0].top - 180) <= 0.5, "UI-050: scrollTop<=2 下点击芯片推栏仍须优先保持芯片原高度，不得锁 0");

    // 1c) 无 stagedTarget 时常规开关面板 100% 走原 captureCenterReadingAnchor（scrollTop<=2 锁 0，autoFollow=true 吸底）
    env.setTop(1);
    executor.beginLayoutMotion();
    env.setTop(45);
    executor.alignLayoutMotion();
    executor.endLayoutMotion();
    assert.equal(env.getTop(), 0, "无 stagedTarget 且 scrollTop<=2 时必须保持 OPT-025 贴顶锁 0");

    controller.jumpToBottom();
    env.setTop(1650);
    executor.beginLayoutMotion();
    env.setTotalHeight(2400);
    executor.alignLayoutMotion();
    executor.endLayoutMotion();
    assert.equal(env.getTop(), 1800, "无 stagedTarget 且 autoFollow=true 时必须保持 OPT-025 贴底吸底");
    assert.equal(controller.getState().autoFollow, true);

    executor.dispose();
  });

  // 2) 棘轮红线守卫：createTranscriptAnchorExecutor 函数行数严禁增加（<= 317 行）且零定时器
  const execParsed = loadPhase1Ast("apps/elves-workspace/src/engines/virtual/transcriptAnchorExecutor.ts");
  const execFn = findFunctionDeclaration(execParsed.program, "createTranscriptAnchorExecutor");
  assert.ok(execFn && typeof execFn.start === "number" && typeof execFn.end === "number", "须定位到 createTranscriptAnchorExecutor 函数声明");
  const execFnLines = execParsed.source.slice(execFn.start, execFn.end).split("\n").length;
  assert.ok(execFnLines <= 317, `UI-050: createTranscriptAnchorExecutor 严禁增行（上限 317，实际 ${execFnLines}）`);
  assert.equal(
    hasAstNode(execParsed.program, node => node.type === "Identifier" && /^(?:setTimeout|requestAnimationFrame|Date|performance)$/.test(node.name)),
    false,
    "transcriptAnchorExecutor 严禁引入定时器或毫秒窗口",
  );
});
