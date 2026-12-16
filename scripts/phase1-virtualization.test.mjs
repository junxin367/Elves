import "./harness-test-safety.mjs";

import assert from "node:assert/strict";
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
