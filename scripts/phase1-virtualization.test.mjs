import "./harness-test-safety.mjs";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  BOTTOM_SNAP_THRESHOLD_PX,
  canNestedVerticalScrollConsume,
  computeShrinkBufferCapPx,
  createScrollAnchorController,
  MAX_SCROLL_SHRINK_BUFFER_PX,
  MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO,
  SCROLL_BUTTON_SHOW_THRESHOLD_PX,
  shouldWriteScrollTop,
} from "../apps/elves-workspace/src/engines/virtual/scrollAnchor.ts";
import { flattenSidebarTree } from "../apps/elves-workspace/src/engines/virtual/sidebarTree.ts";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const { captureFirstVisibleRowAnchor, computeCenteredScrollTopForElement, createTranscriptAnchorExecutor, decideShrinkBufferPolicy } =
  await importWorkspaceModule("apps/elves-workspace/src/engines/virtual/transcriptAnchorExecutor.ts");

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

test("scrollAnchor: 滚轮/触控/按键上滑立即解除跟随并清零程序抑制窗口", () => {
  const controller = createScrollAnchorController({ initialAutoFollow: true });

  // 武装程序滚动抑制窗口（如流式输出刚刚写入 scrollTop）
  controller.markProgrammaticScroll(1000, 150);
  assert.equal(controller.getState().autoFollow, true);
  assert.equal(controller.getState().programmaticScrollUntilMs, 1150);

  // 用户在程序窗口内向上滚动：必须秒解除 autoFollow 并立即清零程序抑制窗口
  const afterIntent = controller.onUserScrollIntent("up");
  assert.equal(afterIntent.autoFollow, false);
  assert.equal(afterIntent.programmaticScrollUntilMs, 0);

  // 紧随其后（仍在原 1150ms 内）触发的浏览器真实 scroll 不得被旧窗口吞为 programmatic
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

  // 若程序滚动窗口激活，即使 scrollTop 落到距底 <= 24px 也不得误恢复 autoFollow
  controller.markProgrammaticScroll(200, 120);
  const duringProgrammatic = controller.onScroll({ scrollTop: 1430, scrollHeight: 1940, clientHeight: 500, nowMs: 250 });
  assert.equal(duringProgrammatic.isProgrammatic, true);
  assert.equal(duringProgrammatic.state.autoFollow, false);

  // 程序窗口过期后，用户先在距底 25px（scrollTop = 1415）：不恢复
  controller.onScroll({ scrollTop: 1400, scrollHeight: 1940, clientHeight: 500, nowMs: 400 });
  const at25 = controller.onScroll({ scrollTop: 1415, scrollHeight: 1940, clientHeight: 500, nowMs: 420 });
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
  // 上滑 30.7px 到 scrollTop = 669.3 => belowViewport = 30.7 => 向下取整裁减 30px，剩余 50px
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
  restoredCtrl.markProgrammaticScroll(1000, 120);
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
    /const initialFollowOffset = useMemo\(\(\) => \{\s*if \(hasInitialDetachedRestore\) return Math\.max\(0,\s*resolvedInitialSnapshot\?\.scrollTop \?\? 0\);[\s\S]*?initialOffset:\s*initialFollowOffset/,
    "切回离底会话须以保存的 scrollTop 初始化虚拟列表偏移（UIP-0273）",
  );
  const subIdx = vtlSrc.indexOf("controller.subscribe(syncState)");
  const restoreIdx = vtlSrc.indexOf("applyDetachedScrollRestore(el, controller");
  assert.ok(subIdx > 0 && restoreIdx > subIdx, "controller.subscribe 的 useLayoutEffect 必须早于 applyDetachedScrollRestore，防止首帧按钮状态丢失");
  assert.match(vtlSrc, /syncState\(controller\.getState\(\)\)/, "订阅后须立即同步状态机快照");
  assert.match(vtlSrc, /max-\[760px\]:bottom-\[10px\]/, "手机 <=760px 断点 .scroll-to-bottom 底距须对齐基线 10px（UIP-0273 手机连带）");
});

test("R1-A 回归：VirtualizedTranscript 滚底锁防误破、ResponseSpacer 变量同帧与 VirtualizedSidebarList 无嵌套交互控件", async () => {
  const { readFileSync } = await import("node:fs");
  const pathMod = await import("node:path");
  const repoRoot = pathMod.resolve(import.meta.dirname, "..");

  const transcriptSource = readFileSync(pathMod.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(transcriptSource, /scrollToFn:\s*handleVirtualizerScrollTo/, "VirtualizedTranscript 必须注入自定义 scrollToFn 保护动态高度测量不破 autoFollow");
  assert.match(transcriptSource, /controller\.markProgrammaticScroll\(\)[\s\S]*elementScroll/, "自定义 scrollToFn 必须在 elementScroll 前标记程序滚动");
  assert.match(transcriptSource, /readRealContentHeight/, "onContentResize 与 onScroll 必须统一使用 el.scrollHeight 坐标系");
  assert.match(transcriptSource, /var\(--messages-shrink-buffer,\s*0px\)/, "ResponseSpacer 必须直接消费 --messages-shrink-buffer 消除 1 帧脱节");
  assert.doesNotMatch(transcriptSource, /isVerticalScrollbarPointerDown[\s\S]{0,120}onUserScrollIntent\("up"\)/, "点击滚动条不得无条件按上滑解锁");
  assert.match(transcriptSource, /isVerticalScrollbarPointerDown[\s\S]{0,120}clearProgrammaticScroll\(\)/, "点击滚动条应解除程序抑制交由真实 scroll 方向判定");

  const sidebarListSource = readFileSync(pathMod.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedSidebarList.tsx"), "utf8");
  assert.doesNotMatch(sidebarListSource, /<button[\s\S]{0,220}role="option"/, "侧栏行容器不得使用 <button role=option> 引发嵌套交互控件违规");
  assert.match(sidebarListSource, /<div[\s\S]{0,220}role="option"/, "侧栏行容器必须使用 <div role=option tabIndex={...}>");
  assert.match(sidebarListSource, /onBlur=\{handleListBlur\}/, "列表失焦时必须清除 pendingFocusKeyRef 防止后续滚动劫持焦点");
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
    /data-row-kind="project-load-more"[\s\S]*?data-project-expand-more=\{item\.projectId\}[\s\S]*?max-\[760px\]:min-h-\[40px\] \[@media\(hover:none\)\]:min-h-\[40px\]/,
    "项目查看更多须保留独立行类与手机 40px 触控高度",
  );
});

test("2026-12-18 回归（UI-021）：卡片折叠与 Mermaid 源码/图表切换接入非吸收信号（旧补丁行为已由 T1 场景 G/K 验证）", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const messageViewsSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx"), "utf8");
  const messageRowSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx"), "utf8");
  const paneSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
  const poolSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx"), "utf8");
  const markdownViewSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/markdown/MarkdownView.tsx"), "utf8");

  assert.match(messageViewsSource, /readonly onToggleOpen\?: \(\) => void;/, "EditedFilesSummaryCard 须透出 onToggleOpen 回调");
  assert.match(
    messageRowSource,
    /<EditedFilesSummaryCard[\s\S]*?onToggleOpen=\{props\.onToggleActivity\}/,
    "EditedFilesSummaryCard 展开/收起须接入 onToggleActivity 非吸收信号",
  );
  assert.match(markdownViewSource, /readonly onMermaidModeToggle\?: \(\) => void;/, "MarkdownView 须透出 onMermaidModeToggle 回调");
  assert.match(
    markdownViewSource,
    /options\?\.allowShrinkAbsorb === false[\s\S]*?callbacks\.onMermaidModeToggle\?\.\(\)/,
    "Mermaid 源码/图表手动切换须触发 onMermaidModeToggle 非吸收信号",
  );
  assert.match(
    paneSource,
    /<MarkdownView[\s\S]*?onMermaidModeToggle=\{rowProps\.onToggleActivity\}/,
    "ConversationPane 正文 MarkdownView 须将 Mermaid 切换接入 onToggleActivity",
  );
  assert.match(
    messageRowSource,
    /<MarkdownView[\s\S]*?onMermaidModeToggle=\{props\.onToggleActivity\}/,
    "ConversationMessageRow 活动内说明 MarkdownView 须将 Mermaid 切换接入 onToggleActivity",
  );
  // 长期回归：对齐基线 6072e9be6，第 2 层命令组 / 第 3 层工具明细展开收起须走 onToggleActivityDetail + preserveScrollResizeToken
  const activityGroupSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx"), "utf8");
  const stepDetailsSource = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/ActivityStepItemDetails.tsx"), "utf8");
  assert.match(
    messageRowSource,
    /<ActivityGroup[\s\S]*?onToggleOpen=\{props\.onToggleActivity\}[\s\S]*?onToggleDetailOpen=\{props\.onToggleActivityDetail\}/,
    "ConversationMessageRow 须保持第 1 层走 onToggleActivity、第 2/3 层走 onToggleActivityDetail",
  );
  assert.match(activityGroupSource, /onToggleStep:\s*detailToggleHandler/, "ActivityGroup 须将 detailToggleHandler 传入第 3 层步骤");
  assert.match(activityGroupSource, /onToggle=\{detailToggleHandler\}/, "ActivityGroup 须将 detailToggleHandler 传入第 2 层 CommandGroupBlock");
  assert.match(stepDetailsSource, /handlers\.onToggleStep\?\.\(next\);/, "ActivityStepItemDetails 展开/收起须在 updater 外回调 onToggleStep");
  assert.match(
    poolSource,
    /preserveScrollResizeToken=\{state\.preserveScrollResizeToken\}/,
    "MainTranscriptKeepAlivePool 须向 VirtualizedTranscript 透传 preserveScrollResizeToken",
  );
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
    const row1 = {
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? "1" : name === "data-row-id" ? "row-1" : null),
      getBoundingClientRect: () => ({ top: 100, bottom: 300, left: 0, right: 900, width: 900, height: 200 }),
    };
    const listEl = { isConnected: true, clientWidth: 900, children: [row1], querySelector: () => null };
    const controller = createScrollAnchorController({ initialAutoFollow: true });
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => scrollEl,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 1, isStreamingOrRunning: true }),
    });

    executor.attach();
    executor.observeRow(row1);
    // 先形成 50px 收缩缓冲
    scrollHeight = 1950;
    roCallback([{ target: row1 }]);
    scrollHeight = 1900;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 50);
    const beforeExpandTop = scrollEl.scrollTop;

    // 1) 第 2/3 层展开：清零缓冲 + 保持 autoFollow=true + 跳过本次贴底滚动
    executor.markNonAbsorbingChange({ preserveScroll: true });
    scrollHeight = 2600;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 0, "展开第 2/3 层须立即清零收缩缓冲");
    assert.equal(controller.getState().autoFollow, true, "对齐基线：展开第 2/3 层不得改写 autoFollow");
    assert.equal(scrollEl.scrollTop, beforeExpandTop, "展开第 2/3 层不得跳转到页面最底部");

    // 2) 后续流式新内容到达（未传 preserveScroll）：仍按 autoFollow 贴底
    scrollHeight = 2720;
    roCallback([{ target: row1 }]);
    assert.equal(scrollEl.scrollTop, 2120, "后续流式内容到达仍须正常跟随贴底");

    // 3) 第 1 层 activity-group 普通 markNonAbsorbingChange()：清缓冲且照常贴底
    executor.markNonAbsorbingChange();
    scrollHeight = 2900;
    roCallback([{ target: row1 }]);
    assert.equal(scrollEl.scrollTop, 2300, "未传 preserveScroll 的第 1 层展开仍对齐基线贴底");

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

test("T2 锚定执行器：模拟 ResizeObserver 下跟随贴底、阅读锚点稳定、慢帧程序滚动回声保护与宽度变化清零缓冲", () => {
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
    const appliedBuffers = [];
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
        setProperty(_k, v) {
          appliedBuffers.push(v);
        },
        removeProperty() {
          appliedBuffers.push("");
        },
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 600, left: 0, right: clientWidth, width: clientWidth, height: 600 };
      },
    };
    const row1 = {
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? "1" : name === "data-row-id" ? "row-1" : null),
      getBoundingClientRect() {
        const top = rowTopDoc - scrollEl.scrollTop;
        return { top, bottom: top + 200, left: 0, right: clientWidth, width: clientWidth, height: 200 };
      },
    };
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

    executor.attach();
    executor.observeRow(row1);
    assert.equal(observedSet.has(scrollEl), true);
    assert.equal(observedSet.has(listEl), true);
    assert.equal(observedSet.has(row1), true);

    // 1) 新挂载行首次测量差回缩：不吸收进收缩缓冲，但保持贴底
    scrollHeight = 1940;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 0, "首次测量行回缩不得吸收进收缩缓冲");
    assert.equal(scrollEl.scrollTop, 1340, "跟随模式下必须同步贴底");

    // 2) 已测量行在流式输出中再次变矮：按规则吸收进收缩缓冲
    scrollHeight = 1880;
    roCallback([{ target: row1 }]);
    assert.equal(controller.getState().shrinkBufferPx, 60, "流式态已测量行变矮应吸收 60px 收缩缓冲");

    // 3) 宽度变化 >= 1px：立即清零收缩缓冲
    clientWidth = 720;
    scrollHeight = 2050;
    roCallback([{ target: scrollEl }]);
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
  const prevHtmlElement = globalThis.HTMLElement;
  const prevResizeObserver = globalThis.ResizeObserver;
  let roCallback = null;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  try {
    let clientHeight = 500;
    let scrollHeight = 2400;
    let scrollTop = 640;
    const scrollEl = {
      isConnected: true,
      clientWidth: 680,
      get clientHeight() {
        return clientHeight;
      },
      get scrollHeight() {
        return scrollHeight;
      },
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(v) {
        scrollTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), v));
      },
      style: { setProperty() {}, removeProperty() {} },
      getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, left: 0, right: 680, width: 680, height: clientHeight }),
    };
    const row1 = {
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? "1" : name === "data-row-id" ? "row-mid" : null),
      getBoundingClientRect: () => ({
        top: clientHeight > 0 ? 700 - scrollTop : 0,
        bottom: clientHeight > 0 ? 900 - scrollTop : 0,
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
      getScrollEl: () => scrollEl,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 10, isStreamingOrRunning: false }),
    });

    executor.attach();
    executor.onUserScrollSettled();
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-mid", topOffsetPx: 60 });

    // 非切页隐藏：容器高度缩至 0 且浏览器强制归零 scrollTop
    clientHeight = 0;
    scrollHeight = 0;
    scrollTop = 0;
    roCallback([{ target: scrollEl }]);
    executor.onUserScrollSettled();
    assert.equal(controller.getState().autoFollow, false, "高度归零期间不得误切回跟底模式");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-mid", topOffsetPx: 60 }, "高度归零期间不得清除阅读锚点");

    // 恢复正常高度：必须还原原 scrollTop=640 并保持阅读态
    clientHeight = 500;
    scrollHeight = 2400;
    roCallback([{ target: scrollEl }]);
    assert.equal(scrollTop, 640, "容器从 0 高度恢复正常高度后必须保持原 scrollTop=640");
    assert.equal(controller.getState().autoFollow, false, "恢复后仍保持阅读态");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-mid", topOffsetPx: 60 });

    // 源码守卫：VirtualizedTranscript handleScroll 同步拦截 clientHeight <= 0
    const vtSrc = readFileSync(path.resolve(import.meta.dirname, "..", "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
    assert.match(vtSrc, /if\s*\(\s*el\.clientHeight\s*<=\s*0\s*\)\s*return;/, "VirtualizedTranscript handleScroll 须忽略零高度触发的归零滚动");

    executor.dispose();
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
  }
});

test("transcriptAnchorExecutor: 编程式跳转期间禁止陈旧 readingAnchor 拉回，并支持 syncBaseline 指定目标行锚定", () => {
  const prevHtmlElement = globalThis.HTMLElement;
  const prevResizeObserver = globalThis.ResizeObserver;
  let roCallback = null;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  try {
    let scrollHeight = 20000;
    const clientHeight = 800;
    let scrollTop = 0;
    let row0TopDoc = 72;
    let targetTopDoc = 14800;
    const targetHeight = 160;
    const scrollEl = {
      isConnected: true,
      clientWidth: 900,
      clientHeight,
      get scrollHeight() {
        return scrollHeight;
      },
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(v) {
        scrollTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), v));
      },
      style: { setProperty() {}, removeProperty() {} },
      getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, left: 0, right: 900, width: 900, height: clientHeight }),
    };
    const row0 = {
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? "0" : name === "data-row-id" ? "row-0" : null),
      getBoundingClientRect: () => ({
        top: row0TopDoc - scrollTop,
        bottom: row0TopDoc + 120 - scrollTop,
        left: 0,
        right: 900,
        width: 900,
        height: 120,
      }),
    };
    const targetRow = {
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? "81" : name === "data-row-id" ? "row-target" : null),
      getBoundingClientRect: () => ({
        top: targetTopDoc - scrollTop,
        bottom: targetTopDoc + targetHeight - scrollTop,
        left: 0,
        right: 900,
        width: 900,
        height: targetHeight,
      }),
    };
    const listEl = {
      isConnected: true,
      clientWidth: 900,
      children: [row0, targetRow],
      querySelector: () => null,
    };

    const controller = createScrollAnchorController({ initialAutoFollow: false });
    let resizeHookCalls = 0;
    const executor = createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => scrollEl,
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

    // 验证居中公式与贴顶/贴底钳位
    assert.equal(computeCenteredScrollTopForElement(scrollEl, targetRow), 14480);
    targetTopDoc = 40;
    assert.equal(computeCenteredScrollTopForElement(scrollEl, targetRow), 0);
    targetTopDoc = 19950;
    assert.equal(computeCenteredScrollTopForElement(scrollEl, targetRow), 19200);
    targetTopDoc = 14800;

    // 发起编程式跳转：滚到目标消息居中处 14480，即使 row-0 仍留在 DOM，RO 也绝不能把 scrollTop 拽回 0
    controller.beginProgrammaticNavigation({ smooth: false, durationMs: 600 });
    executor.clearReadingAnchor();
    scrollEl.scrollTop = 14480;
    scrollHeight = 20500;
    roCallback([{ target: listEl }]);
    assert.equal(resizeHookCalls, 1, "编程式跳转期间 RO 应调用 onProgrammaticNavResize 推进目标收敛");
    assert.equal(scrollEl.scrollTop, 14480, "编程式跳转期间绝不能被陈旧 readingAnchor 拉回原位置 0");
    assert.equal(executor.getReadingAnchor(), null, "未显式 syncBaseline 前不得误抓过渡态第 0 行");

    // 居中完成后锁定目标行本身作为 readingAnchor（即使仍在 160ms 保护期内，RO 也不得清空该目标锚点）；
    // 模拟目标上方未测量 overscan 行变高把文档下移 500px，目标行须在保护期内与保护期后都纹丝不动。
    executor.syncBaseline("row-target");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "row-target", topOffsetPx: 320 });
    row0TopDoc = 72;
    targetTopDoc = 15300;
    scrollHeight = 21000;
    roCallback([{ target: listEl }]);
    assert.equal(scrollEl.scrollTop, 14980, "编程式跳转保护期内上方未测量行变高后须继续维持刚居中的目标行纹丝不动");
    controller.clearProgrammaticNavigation();
    targetTopDoc = 15700;
    scrollHeight = 21400;
    roCallback([{ target: listEl }]);
    assert.equal(scrollEl.scrollTop, 15380, "保护期结束后上方行变高仍须维持刚居中的目标行纹丝不动");

    executor.dispose();
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
  }
});

test("2026-12-21 回归：useTranscriptSessionEffects 显式接收 cancelPendingJumpRef，杜绝发送消息 userSendSignal 递增抛出 ReferenceError 卸载 #root", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const vtSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");

  assert.match(
    vtSrc,
    /useTranscriptSessionEffects\(\{[\s\S]*?\bcancelPendingJumpRef,\s*\n\s*savedItemSizesRef,/,
    "VirtualizedTranscriptCore 调用 useTranscriptSessionEffects 时必须显式传入 cancelPendingJumpRef",
  );
  assert.match(
    vtSrc,
    /function useTranscriptSessionEffects\(\{[\s\S]*?\bcancelPendingJumpRef,/,
    "顶层 useTranscriptSessionEffects 必须在解构形参中接收 cancelPendingJumpRef",
  );
  assert.match(
    vtSrc,
    /readonly cancelPendingJumpRef: \{ readonly current: \(\(\) => void\) \| null \};/,
    "useTranscriptSessionEffects 类型签名必须显式声明 cancelPendingJumpRef",
  );
});

test("2026-12-21 回归（安卓远程会话上滑跳变）：程序滚动抑制仅吸收目标落点回声并放行触屏惯性、上滑脱附即刻捕获锚点、钳制边界同步刷新锚点与移动端输入栏渐进折叠", () => {
  // 1) scrollAnchor: 120ms 窗口内精确吸收目标回声（含 maxScrollTop 收缩钳制），但立即放行偏离 >1.5px 的安卓触屏惯性滚动
  const ctrl = createScrollAnchorController({ initialAutoFollow: false });
  ctrl.markProgrammaticScroll(1000, 120);
  ctrl.syncScrollTop(4200);

  const echoRes = ctrl.onScroll({ scrollTop: 4201, scrollHeight: 5000, clientHeight: 800, nowMs: 1016 });
  assert.equal(echoRes.isProgrammatic, true, "<=1.5px 的程序写入回声必须被吸收");

  // 若真实内容回缩使 maxScrollTop（scrollHeight - clientHeight = 4170）低于原目标 4200，浏览器钳制回声仍视为程序滚动，不误判为用户上滑
  const clampedEchoRes = ctrl.onScroll({ scrollTop: 4170, scrollHeight: 4970, clientHeight: 800, nowMs: 1024 });
  assert.equal(clampedEchoRes.isProgrammatic, true, "maxScrollTop 收缩引发的贴底钳制回声不得误判为用户滚动");

  // 同一 120ms 窗口内安卓手指离开屏幕后的合成器惯性继续上滑至 4110（偏离 60px > 1.5px），必须立即解除抑制并作为真实用户上滑结算
  const flingRes = ctrl.onScroll({ scrollTop: 4110, scrollHeight: 4970, clientHeight: 800, nowMs: 1036 });
  assert.equal(flingRes.isProgrammatic, false, "触屏惯性偏离程序目标 >1.5px 时必须立即放行以刷新阅读锚点");
  assert.equal(flingRes.scrollingUp, true);
  assert.equal(flingRes.state.programmaticScrollUntilMs, 0);

  // 2) transcriptAnchorExecutor: 当目标补偿触发顶部/底部钳制（wasClamped=true）且 scrollTop 已在边界（wrote=false）时，仍须刷新 readingAnchor 清零幽灵债务
  const prevHtmlElement = globalThis.HTMLElement;
  const prevResizeObserver = globalThis.ResizeObserver;
  let roCallback = null;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  try {
    let scrollTop = 0;
    let scrollHeight = 4000;
    const clientHeight = 800;
    let row0DocTop = 0;
    let row1DocTop = 180;
    const scrollEl = {
      isConnected: true,
      clientWidth: 390,
      clientHeight,
      get scrollHeight() {
        return scrollHeight;
      },
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(v) {
        scrollTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), v));
      },
      style: { setProperty() {}, removeProperty() {} },
      getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, left: 0, right: 390, width: 390, height: clientHeight }),
    };
    const makeRow = (idx, id, getTop, height) => ({
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? String(idx) : name === "data-row-id" ? id : null),
      getBoundingClientRect: () => ({
        top: getTop() - scrollTop,
        bottom: getTop() + height - scrollTop,
        left: 0,
        right: 390,
        width: 390,
        height,
      }),
    });
    const row0 = makeRow(0, "r0", () => row0DocTop, 180);
    const row1 = makeRow(1, "r1", () => row1DocTop, 260);
    const listEl = { isConnected: true, clientWidth: 390, children: [row0, row1], querySelector: () => null };
    const execCtrl = createScrollAnchorController({ initialAutoFollow: false });
    const executor = createTranscriptAnchorExecutor({
      controller: execCtrl,
      getScrollEl: () => scrollEl,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 12, isStreamingOrRunning: false }),
    });
    executor.attach();
    executor.syncBaseline("r1");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r1", topOffsetPx: 180 });

    // r0 高度从 180 缩至 60（r1DocTop=60，delta=-120，rawTarget=-120 被钳制到 0，由于 scrollTop 本就是 0，wrote=false）
    row1DocTop = 60;
    scrollHeight = 3880;
    roCallback([{ target: listEl }]);
    assert.equal(scrollTop, 0);
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r0", topOffsetPx: 0 }, "钳制在顶部边界未实际写 scrollTop 时也必须刷新锚点消除残留债务");

    // 随后用户滚到 scrollTop=90（handleScroll 触发 onUserScrollSettled）且发生容器尺寸微调，稳定维持 90 不跳变
    scrollTop = 90;
    const userRes = execCtrl.onScroll({ scrollTop: 90, scrollHeight, clientHeight, nowMs: 2000 });
    assert.equal(userRes.isProgrammatic, false);
    executor.onUserScrollSettled();
    roCallback([{ target: scrollEl }]);
    assert.equal(scrollTop, 90, "消除钳制残留债务后后续滚动与 ResizeObserver 不得发生反向跳变");
    executor.dispose();
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
  }

  // 3) 源码契约：上滑意图同步捕获首帧阅读锚点，且移动端输入栏直接绑定 --composer-rows / --composer-reveal / --composer-toolbar-gap
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const vtSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(
    vtSrc,
    /function applyUserScrollIntentWithAnchor[\s\S]*?direction === "up" && wasFollowing && !nextState\.autoFollow[\s\S]*?anchorExecutor\.onUserScrollSettled\(\)/,
    "从跟底态首次上滑脱附瞬间必须同步捕获阅读锚点，消除首帧 scroll 前的锚点真空期",
  );
  const bodyPartsSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/ComposerBodyParts.tsx"), "utf8");
  assert.match(
    bodyPartsSrc,
    /max-\[760px\]:grid-rows-\[var\(--composer-rows,1fr\)\]/,
    "ComposerBodyParts 必须静态绑定 var(--composer-rows,1fr) 作为单一安全回退，杜绝移除变量瞬间塌缩为 0fr",
  );
  assert.doesNotMatch(bodyPartsSrc, /var\(--composer-rows,0fr\)/, "严禁按 React 异步状态切换 0fr 回退引发 75px->0px->80px 重复缩放跳动");
  assert.match(
    bodyPartsSrc,
    /data-\[composer-animating=true\]:max-\[760px\]:transition-\[grid-template-rows,opacity\]/,
    "仅在受控自动展开（data-composer-animating=true）时启用 180ms 过渡，跟手滑动全程零过渡滞后",
  );
  const promptControlsSrc = readFileSync(path.join(repoRoot, "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx"), "utf8");
  assert.match(promptControlsSrc, /var\(--composer-toolbar-gap,6px\)/, "PromptComposerControls 工具栏间距必须静态绑定 var(--composer-toolbar-gap,6px) 零跳变");
});

test("2026-12-21 边界加固回归：同帧未结算用户滚动与 ResizeObserver 排版位移正交分离、滚出视口锚点即刻晋升、无锚点时不误跳慢帧回声与移动端折叠非有限数值防护", async () => {
  const { applyMobileComposerRevealStyle, createComposerScrollController } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/conversation/useMobileComposerScroll.ts",
  );

  const prevHtmlElement = globalThis.HTMLElement;
  const prevResizeObserver = globalThis.ResizeObserver;
  let roCallback = null;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  try {
    let scrollTop = 4300;
    let scrollHeight = 9000;
    const clientHeight = 800;
    let r19DocTop = 4000;
    let r19Height = 250;
    let r20DocTop = 4250;
    const r20Height = 300;

    const scrollEl = {
      isConnected: true,
      clientWidth: 390,
      clientHeight,
      get scrollHeight() {
        return scrollHeight;
      },
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(v) {
        scrollTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), v));
      },
      style: { setProperty() {}, removeProperty() {} },
      getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, left: 0, right: 390, width: 390, height: clientHeight }),
    };
    const makeRow = (idx, id, getTop, getHeight) => ({
      isConnected: true,
      hasAttribute: name => name === "data-index",
      getAttribute: name => (name === "data-index" ? String(idx) : name === "data-row-id" ? id : null),
      getBoundingClientRect: () => {
        const top = getTop() - scrollTop;
        const h = getHeight();
        return { top, bottom: top + h, left: 0, right: 390, width: 390, height: h };
      },
    });
    const row19 = makeRow(
      19,
      "r19",
      () => r19DocTop,
      () => r19Height,
    );
    const row20 = makeRow(
      20,
      "r20",
      () => r20DocTop,
      () => r20Height,
    );
    const listEl = { isConnected: true, clientWidth: 390, children: [row19, row20], querySelector: () => null };

    const ctrl = createScrollAnchorController({ initialAutoFollow: true });
    const executor = createTranscriptAnchorExecutor({
      controller: ctrl,
      getScrollEl: () => scrollEl,
      getListEl: () => listEl,
      getRuntimeContext: () => ({ itemCount: 30, isStreamingOrRunning: false }),
    });
    executor.attach();

    // A) 先在 follow 态触发一次贴底写入（记录 lastProgrammaticScrollTop=8200），随后未调 onUserScrollIntent 直接脱附触发 onUserScrollSettled：
    //    由于此时 readingAnchor 仍为 null，绝不能因 scrollTop===lastProgrammaticScrollTop 跳过首次锚点捕获
    scrollTop = 8100;
    roCallback([{ target: listEl }]);
    assert.equal(scrollTop, 8200);
    ctrl.onScroll({ scrollTop: 4300, scrollHeight, clientHeight, nowMs: 2000 });
    scrollTop = 8200;
    r19DocTop = 7950;
    r20DocTop = 8200;
    executor.onUserScrollSettled();
    assert.notEqual(executor.getReadingAnchor(), null, "readingAnchor 为空时不得被旧 lastProgrammaticScrollTop 拦截首次锚点捕获");

    // B) 同帧竞态：在 scrollTop=4300 捕获 r20(topOffsetPx=-50)，下一帧 scroll 事件尚未派发前合成器已上滑 -80px（scrollTop=4220），
    //    同时上方 r19 测量增高 +200px（r20DocTop: 4250 -> 4450）：必须仅补偿 +200px 排版位移（4220 -> 4420），完整保留用户 -80px 上滑！
    scrollTop = 4300;
    r19DocTop = 4000;
    r19Height = 250;
    r20DocTop = 4250;
    executor.syncBaseline("r20");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r20", topOffsetPx: -50 });

    scrollTop = 4220;
    r19Height = 450;
    r20DocTop = 4450;
    scrollHeight = 9200;
    roCallback([{ target: listEl }]);
    assert.equal(scrollTop, 4420, "同帧未结算用户上滑 -80px 与上方排版 +200px 并发时，必须精确落位 4420 而非抹除用户滚动拉回 4500");
    assert.deepEqual(executor.getReadingAnchor(), { rowId: "r19", topOffsetPx: -420 }, "补偿后须晋升当前视口顶部可见行 r19 为新锚点");

    // C) 若用户合成器大幅上滑已将旧锚点完全推出视口底边（expectedTop >= clientHeight），RO 严禁按屏外旧锚点反拉视口
    executor.syncBaseline("r20");
    scrollTop = 3200; // r20 期望视口 top = (4450 - 4420) - (3200 - 4420) = 1250 >= 800（已滚出视口底部）
    r19DocTop = 3100;
    r20DocTop = 4600;
    roCallback([{ target: listEl }]);
    assert.equal(scrollTop, 3200, "旧锚点已被用户滚出视口底边时严禁反拉 scrollTop");
    assert.equal(executor.getReadingAnchor()?.rowId, "r19");

    executor.dispose();
  } finally {
    if (prevHtmlElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHtmlElement;
    if (prevResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevResizeObserver;
  }

  // D) 非有限数值（NaN / Infinity）传入移动端输入栏渐进折叠时必须安全归一化，绝不产出 NaNfr / NaNpx
  const styleBag = new Map();
  const mockEl = {
    style: {
      pointerEvents: "",
      setProperty: (k, v) => styleBag.set(k, v),
      removeProperty: k => styleBag.delete(k),
    },
  };
  applyMobileComposerRevealStyle(mockEl, mockEl, Number.NaN);
  assert.equal(styleBag.get("--composer-reveal"), "1");
  assert.equal(styleBag.get("--composer-toolbar-gap"), "6px");
  assert.equal(styleBag.has("--composer-rows"), false);

  const compCtrl = createComposerScrollController({
    enabled: true,
    isNarrowViewport: () => true,
    canCollapseNow: () => true,
  });
  compCtrl.scrollConversation(Number.NaN, { scrollTop: 500, scrollHeight: 2000, clientHeight: 700 });
  assert.equal(compCtrl.getReveal(), 1, "NaN 滚动增量不得污染 reveal 状态");
});

function withMockAnchorEnv({ width, height, initialTop, initialHeight }, fn) {
  const prevHtml = globalThis.HTMLElement;
  const prevRo = globalThis.ResizeObserver;
  let triggerRo = null;
  let topPx = initialTop;
  let totalH = initialHeight;
  globalThis.HTMLElement = Object;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      triggerRo = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const scroller = {
    isConnected: true,
    clientWidth: width,
    clientHeight: height,
    get scrollHeight() {
      return totalH;
    },
    get scrollTop() {
      return topPx;
    },
    set scrollTop(next) {
      topPx = Math.max(0, Math.min(Math.max(0, totalH - height), next));
    },
    style: { setProperty() {}, removeProperty() {} },
    getBoundingClientRect: () => ({ top: 0, bottom: height, left: 0, right: width, width, height }),
  };
  const buildNode = (idx, rawId, docTopFn, h, rowKey = null) => ({
    isConnected: true,
    hasAttribute: attr => attr === "data-index",
    getAttribute: attr => (attr === "data-index" ? String(idx) : attr === "data-row-id" ? rawId : attr === "data-row-key" ? rowKey : null),
    getBoundingClientRect: () => {
      const y = docTopFn() - topPx;
      return { top: y, bottom: y + h, left: 0, right: width, width, height: h };
    },
  });
  try {
    fn({
      scroller,
      buildNode,
      getTop: () => topPx,
      setTop: next => {
        topPx = next;
      },
      setTotalHeight: next => {
        totalH = next;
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

  // 1) 侧边/子智能体保活槽位禁止回退为 display:none，控制器绑定 backend 且轻量分页支持连字符线程 ID
  assert.match(readerKeepAliveSrc, /pointer-events-none invisible absolute inset-0 -z-10 flex/);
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
  assert.match(
    vtSrc,
    /findRowIndexByAnchorKey\(currentItems, scopedItemKeysRef\.current, anchor\.rowId\)/,
    "rangeExtractor 保活锚点须优先匹配唯一 scopedItemKeys",
  );
});

test("2026-12-22 A->B->A 跨列宽会话切换贴底保持回归：首帧右侧轨零滞后同步、程序化多目标回声防误脱附、布局钳位同步基准与切离未补偿增高快照保护", () => {
  // 1) 同一程序滚动窗口内连续两次程序贴底（S_wide=3800 -> S_narrow=4450）：滞后的 3800 回声仍须识别为程序滚动且绝不误脱附 autoFollow；
  //    但偏离全部程序目标 >1.5px 的真实触屏惯性（3710）仍须立即放行。
  const multiEchoCtrl = createScrollAnchorController({ initialAutoFollow: true });
  multiEchoCtrl.markProgrammaticScroll(1000, 120);
  multiEchoCtrl.syncScrollTop(3800);
  multiEchoCtrl.markProgrammaticScroll(1004, 120);
  multiEchoCtrl.syncScrollTop(4450);

  const staleWideEcho = multiEchoCtrl.onScroll({ scrollTop: 3800, scrollHeight: 5150, clientHeight: 700, nowMs: 1012 });
  assert.equal(staleWideEcho.isProgrammatic, true, "同窗口内前一次程序写入 3800 的异步回声必须被吸收，不得误判为 scrollingUp");
  assert.equal(staleWideEcho.state.autoFollow, true, "滞后程序回声绝不能将 autoFollow 误置为 false");
  assert.equal(multiEchoCtrl.getLastScrollTop(), 4450, "贴底态吸收旧回声时基准坐标须保持最新目标 4450");

  const settledNarrowEcho = multiEchoCtrl.onScroll({ scrollTop: 4450, scrollHeight: 5150, clientHeight: 700, nowMs: 1020 });
  assert.equal(settledNarrowEcho.isProgrammatic, true);
  assert.equal(settledNarrowEcho.state.autoFollow, true);
  assert.equal(settledNarrowEcho.state.showJumpToBottom, false);

  const realUserMomentum = multiEchoCtrl.onScroll({ scrollTop: 3710, scrollHeight: 5150, clientHeight: 700, nowMs: 1035 });
  assert.equal(realUserMomentum.isProgrammatic, false, "偏离全部程序目标 >1.5px 的真实上滑惯性必须立即放行");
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

  assert.match(appSrc, /const isReaderScopeSwitching = syncedReaderScopeRef\.current !== activeScopeKey;/);
  assert.match(appSrc, /isReaderScopeSwitching \? readerOpen : rightPushSnap\.isPreparing \? !rightPushSnap\.open : rightPushSnap\.open/);
  assert.match(readerSrc, /const activeScopeKey = sessionScopeKey !== undefined \? sessionScopeKey : storeActiveScopeKey;/);
  assert.match(readerSrc, /isScopeSwitching \? sessionOpen : sessionOpen \|\| panelSnapshot\.open \|\| panelSnapshot\.isTransitioning/);
  assert.match(readerHooksSrc, /sessionWidthRef\.current = sessionWidth;/);
  assert.match(rootAppSrc, /useLayoutEffect\(\(\) => \{\s*if \(useReaderStore\.getState\(\)\.activeScopeKey !== activeScopeKey\)/);
  assert.match(vtSrc, /useLayoutEffect\(\(\) => \{\s*if \(!active\) return;\s*anchorExecutor\.attach\(\);\s*\}, \[active, anchorExecutor, itemsLength\]\);/);
  assert.match(vtSrc, /const autoFollow = state\.autoFollow && \(distanceFromBottom <= BOTTOM_SNAP_THRESHOLD_PX \|\| uncompensatedGrowthOnly\);/);
  assert.match(vtSrc, /if \(!transientProgrammaticFollowGap\) \{\s*onAfterScroll\(el\);\s*\}/);
});

test("2026-12-22 S5 回归：跨行划词选区按稳定行键（startKey/endKey）追踪，顶部 prepend 加载更早历史后仍保活原选区行不丢失", () => {
  const vtSrc = readFileSync(path.resolve(import.meta.dirname, "../apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"), "utf8");
  assert.match(vtSrc, /export function resolveSelectionPinnedIndexRange\(/);
  assert.match(vtSrc, /resolveSelectionPinnedIndexRange\(selectionPinnedRangeRef\.current, scopedItemKeysRef\.current\)/);
  assert.match(vtSrc, /\(\) => scopedItemKeysRef\.current,\s*\);\s*\},/);
  assert.match(vtSrc, /readonly startKey\?: string;\s*readonly endKey\?: string;/);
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
