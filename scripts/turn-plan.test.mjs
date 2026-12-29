// 会话轮次任务清单（OPT-034：5 状态等大线性圆环图标 + 已完成贯通图标删除线 + 三实例协议投影）长期行为与真实浏览器验收测试
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import { importWorkspaceModule, REPO_ROOT } from "./workspace-ts-test-loader.mjs";

const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const WORKSPACE_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");

const projectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
const storesMod = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
const convCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
const convCoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts");

test("normalizeTurnPlanSteps 与 formatTurnPlanSummary 覆盖三实例全部 5 种状态与别名", () => {
  const steps = projectors.normalizeTurnPlanSteps([
    { step: "完成项 A", status: "completed" },
    { content: "完成项 B", status: "done" },
    { title: "进行中项", status: "in_progress" },
    { step: "待办项", status: "pending" },
    { step: "已跳过项", status: "skipped" },
    { step: "已取消项", status: "canceled" },
    { step: "失败项", status: "failed" },
    { step: "   ", status: "pending" },
    null,
  ]);
  assert.deepEqual(
    steps.map(s => [s.step, s.status]),
    [
      ["完成项 A", "completed"],
      ["完成项 B", "completed"],
      ["进行中项", "inProgress"],
      ["待办项", "pending"],
      ["已跳过项", "cancelled"],
      ["已取消项", "cancelled"],
      ["失败项", "failed"],
    ],
  );
  assert.equal(convCoreMod.formatTurnPlanSummary(steps), "7 个任务（2 个已完成，1 个进行中，1 个待办，2 个已跳过，1 个失败）");
  assert.equal(
    convCoreMod.formatTurnPlanSummary([
      { step: "A", status: "completed" },
      { step: "B", status: "inProgress" },
    ]),
    "2 个任务（1 个已完成，1 个进行中，0 个待办）",
  );
});

test("projectTurnsToTranscript 按实例规则投影任务清单（Codex/AGY 按轮次，Claude 仅最新轮次且优先 sessionPlan）", () => {
  const turns = [
    {
      id: "turn-1",
      items: [{ id: "u1", type: "userMessage", text: "第一轮" }],
      plan: [{ step: "旧轮任务", status: "completed" }],
    },
    {
      id: "turn-2",
      items: [{ id: "u2", type: "userMessage", text: "第二轮" }],
      plan: [
        { step: "新轮任务 1", status: "completed" },
        { step: "新轮任务 2", status: "inProgress" },
      ],
    },
    {
      id: "turn-3",
      items: [{ id: "u3", type: "userMessage", text: "第三轮（无更新计划）" }],
    },
  ];

  // Codex / Antigravity：每轮各自渲染自己的 turn.plan，无 plan 的轮次不继承前序轮次
  for (const backend of ["codex", "antigravity"]) {
    const items = projectors.projectTurnsToTranscript(turns, { backend });
    const planItems = items.filter(item => item.role === "turn_plan");
    assert.equal(planItems.length, 2, `${backend} 应按轮次输出 2 份清单`);
    assert.equal(planItems[0].turnId, "turn-1");
    assert.equal(planItems[0].turnPlanKey, "turn-1");
    assert.equal(planItems[1].turnId, "turn-2");
    assert.equal(planItems[1].turnPlanKey, "turn-2");
  }

  // Claude：仅最新真实轮次尾部展示一份，优先 sessionPlan，不重复渲染旧轮次
  const claudeItems = projectors.projectTurnsToTranscript(turns, {
    backend: "claude",
    sessionPlan: [
      { step: "会话级任务 1", status: "completed" },
      { step: "会话级任务 2", status: "pending" },
    ],
  });
  const claudePlans = claudeItems.filter(item => item.role === "turn_plan");
  assert.equal(claudePlans.length, 1);
  assert.equal(claudePlans[0].turnId, "turn-3");
  assert.equal(claudePlans[0].turnPlanKey, "claude-session");
  assert.equal(claudePlans[0].turnPlan[0].step, "会话级任务 1");

  // Claude 显式空数组 sessionPlan 清空展示，不回退旧轮次 plan
  const claudeCleared = projectors.projectTurnsToTranscript(turns, { backend: "claude", sessionPlan: [] });
  assert.equal(claudeCleared.filter(item => item.role === "turn_plan").length, 0);
});

test("Antigravity 运行中引导消息（pendingSteering）接单、慢步骤增长与转正三帧均固定位于任务清单上方", () => {
  const initialPlan = [
    { step: "检索现有代码", status: "inProgress" },
    { step: "修改渲染顺序", status: "pending" },
  ];
  const updatedPlan = [
    { step: "检索现有代码", status: "completed" },
    { step: "修改渲染顺序", status: "inProgress" },
  ];
  const projectSummary = turn =>
    projectors
      .projectTurnsToTranscript([turn], { backend: "antigravity", threadRunning: true })
      .map(item => (item.role === "activity" ? `activity:${item.activityKey}` : `${item.role}:${item.id}`));

  // 帧 1：慢步骤执行中 + 引导消息刚接单（pendingSteering: true）
  const frame1 = projectSummary({
    id: "turn-1",
    status: "inProgress",
    plan: initialPlan,
    items: [
      { id: "u-init", type: "userMessage", content: [{ type: "text", text: "主需求" }] },
      { id: "tool-1", type: "dynamicToolCall", tool: "read_file", status: "inProgress", arguments: {} },
      { id: "steer-1", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "快捷键里增加引导快捷信息显示" }] },
    ],
  });
  assert.deepEqual(frame1, ["user:u-init", "activity:turn-1:tool-1", "user:steer-1", "activity:turn-1:pending-thinking", "turn_plan:turn-1-turn-plan"]);

  // 帧 2：旧慢步骤在引导转正前继续产出新工具调用（仍位于引导消息上方、任务清单之前）
  const frame2 = projectSummary({
    id: "turn-1",
    status: "inProgress",
    plan: initialPlan,
    items: [
      { id: "u-init", type: "userMessage", content: [{ type: "text", text: "主需求" }] },
      { id: "tool-1", type: "dynamicToolCall", tool: "read_file", status: "completed", arguments: {} },
      { id: "tool-2", type: "dynamicToolCall", tool: "edit_file", status: "inProgress", arguments: {} },
      { id: "steer-1", type: "userMessage", pendingSteering: true, content: [{ type: "text", text: "快捷键里增加引导快捷信息显示" }] },
    ],
  });
  assert.deepEqual(frame2, ["user:u-init", "activity:turn-1:tool-1", "user:steer-1", "activity:turn-1:pending-thinking", "turn_plan:turn-1-turn-plan"]);

  // 帧 3：引导消息转正（去除 pendingSteering）且任务清单更新，相对顺序保持完全一致
  const frame3 = projectSummary({
    id: "turn-1",
    status: "inProgress",
    plan: updatedPlan,
    items: [
      { id: "u-init", type: "userMessage", content: [{ type: "text", text: "主需求" }] },
      { id: "tool-1", type: "dynamicToolCall", tool: "read_file", status: "completed", arguments: {} },
      { id: "tool-2", type: "dynamicToolCall", tool: "edit_file", status: "completed", arguments: {} },
      { id: "steer-1", type: "userMessage", content: [{ type: "text", text: "快捷键里增加引导快捷信息显示" }] },
    ],
  });
  assert.deepEqual(frame3, ["user:u-init", "activity:turn-1:tool-1", "user:steer-1", "activity:turn-1:pending-thinking", "turn_plan:turn-1-turn-plan"]);
});

test("EventsBridge 与 ConversationController 同步 turn/plan/updated、Claude sessionPlan 与缺省 plan 保护", async () => {
  const liveStore = storesMod.createThreadLiveStore();
  const sidebarStore = storesMod.createSidebarStore();
  const receiptStore = storesMod.createReceiptStore();
  const bridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: liveStore,
    sidebarStore,
    receiptStore,
    now: () => 1700000000000,
  });

  // 1. Claude 实时 turn/plan/updated 同时写入 turn.plan 与 sessionPlan
  bridge.receive({
    method: "turn/plan/updated",
    params: {
      threadId: "claude:local:t1",
      turnId: "turn-a",
      plan: [{ step: "Claude 实时任务", status: "inProgress" }],
    },
  });
  const claudeSlice = liveStore.getState().byThreadId["claude:local:t1"];
  assert.equal(claudeSlice.turns[0].plan.length, 1);
  assert.equal(claudeSlice.sessionPlan.length, 1);
  assert.equal(claudeSlice.sessionPlan[0].step, "Claude 实时任务");

  // 2. Codex 实时 turn/plan/updated 只更新 turn.plan，不写 sessionPlan；后续历史响应若缺省 plan 字段应保留实时 plan
  bridge.receive({
    method: "turn/plan/updated",
    params: {
      threadId: "codex-t1",
      turnId: "turn-c1",
      plan: [{ step: "Codex 实时任务", status: "inProgress" }],
    },
  });
  assert.equal(liveStore.getState().byThreadId["codex-t1"].sessionPlan, null);

  const ctrl = convCtrlMod.createConversationController({
    paneId: "main-pane",
    paneKind: "main",
    threadLiveStore: liveStore,
    sidebarStore,
    receiptStore,
    transport: {
      now: () => 1700000001000,
      requestJson: async url => {
        if (url === "/api/read/thread") return { thread: { id: "codex-t1", status: { type: "idle" } } };
        if (url === "/api/read/history") {
          // 缺少 plan 字段不代表清空
          return { threadId: "codex-t1", data: [{ id: "turn-c1", items: [{ id: "m1", type: "userMessage", text: "hi" }] }] };
        }
        return { ok: true };
      },
    },
  });
  await ctrl.selectAndLoadThread("codex-t1", { backend: "codex" });
  const codexSlice = liveStore.getState().byThreadId["codex-t1"];
  assert.equal(codexSlice.turns[0].plan.length, 1);
  assert.equal(codexSlice.turns[0].plan[0].step, "Codex 实时任务");
});

const VIRTUAL_ENTRY_ID = "\0virtual:turn-plan-dom-entry.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@/styles/workspace-app.css";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { TurnPlanCard, resetTurnPlanViewMemoryForTest } from "@/workspace/conversation/TurnPlanCard";

const FIVE_STATUS_STEPS = [
  { status: "completed", step: "调整状态块与业务场景同行图标布局" },
  { status: "inProgress", step: "补充定向单测并运行校验与构建" },
  { status: "pending", step: "核对浅色深色与窄屏多行折行表现" },
  { status: "cancelled", step: "跳过旧版兼容迁移" },
  { status: "failed", step: "远端快照读取超时" },
];

const LONG_STEPS = Array.from({ length: 10 }, (_, idx) => ({
  status: idx < 6 ? "completed" : idx === 6 ? "inProgress" : "pending",
  step: idx === 0
    ? "这是一条超长的已完成任务描述用于验证多行折行后第二行与首行文字左对齐且删除横线贯通图标与全部文字"
    : \`第 \${idx + 1} 项任务步骤：验证 120px 内部滚动与贴底锚定行为\`,
}));

function Harness() {
  const [steps, setSteps] = useState(LONG_STEPS);
  (window as any).__appendTask = () => {
    setSteps(prev => [...prev, { status: "pending", step: \`新增任务 \${prev.length + 1}\` }]);
  };
  return (
    <div style={{ padding: 20, maxWidth: 680 }}>
      <div data-testid="five-states">
        <TurnPlanCard steps={FIVE_STATUS_STEPS} threadId="t-dom" planKey="turn-five" />
      </div>
      <div data-testid="long-list" style={{ marginTop: 16 }}>
        <TurnPlanCard steps={steps} threadId="t-dom" planKey="turn-long" />
      </div>
    </div>
  );
}

resetTurnPlanViewMemoryForTest();
createRoot(document.getElementById("root")!).render(<Harness />);
(window as any).__TURN_PLAN_READY__ = true;
`;

function createVirtualEntryPlugin() {
  return {
    name: "virtual-turn-plan-dom-entry",
    resolveId(id) {
      if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID;
      return null;
    },
    load(id) {
      if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_CODE;
      return null;
    },
  };
}

test("真实无头 Chromium 验收 TurnPlanCard：5 状态等光学大小、已完成贯通图标横线、默认收起与 120px 内部滚底", async t => {
  const browserExec = await findHeadlessBrowserExecutable();
  if (!browserExec) {
    t.skip("当前环境未检测到可用 Chromium/Edge 浏览器");
    return;
  }

  const built = await build({
    root: WORKSPACE_ROOT,
    configFile: false,
    logLevel: "silent",
    plugins: [createVirtualEntryPlugin(), react(), tailwindcss()],
    resolve: {
      alias: [
        { find: "@", replacement: path.join(WORKSPACE_ROOT, "src") },
        { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "styles")}/$1` },
        { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "lib")}/$1` },
        { find: /^@elves\/ui$/, replacement: path.join(UI_SRC_ROOT, "index.ts") },
      ],
    },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      cssCodeSplit: false,
      rollupOptions: {
        input: VIRTUAL_ENTRY_ID,
        output: { format: "es", entryFileNames: "entry.js", assetFileNames: "entry.[ext]" },
      },
    },
  });
  const outputList = Array.isArray(built) ? built[0].output : built.output;
  const jsChunk = outputList.find(o => o.type === "chunk" && o.isEntry);
  const cssAsset = outputList.find(o => o.type === "asset" && String(o.fileName).endsWith(".css"));
  assert.ok(jsChunk && cssAsset, "应成功构建测试入口 JS 与 CSS");

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <link rel="stylesheet" href="/styles/tokens.css" />
  <link rel="stylesheet" href="/__test/entry.css" />
</head>
<body class="bg-bg text-fg"><div id="root"></div><script type="module" src="/__test/entry.js"></script></body>
</html>`;

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (pathname === "/__test/entry.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(jsChunk.code);
      return;
    }
    if (pathname === "/__test/entry.css") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(String(cssAsset.source));
      return;
    }
    await serveHarnessStaticAsset(res, pathname, { assetRoot: HARNESS_ROOT, mimeTypes: DEFAULT_HARNESS_MIME_TYPES });
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let browser = null;
  let cdp = null;
  try {
    browser = await launchHeadlessBrowserProcess({ executablePath: browserExec, prefix: "elves-turn-plan-dom-", windowSize: "1280,860" });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
    await cdp.send("Page.navigate", { url: baseUrl });
    await waitForPageCondition(cdp, "window.__TURN_PLAN_READY__ === true", { timeoutMs: 15000 });

    const inspect = await cdp.eval(`(() => {
      const fiveHost = document.querySelector('[data-testid="five-states"]');
      const fiveDetails = fiveHost.querySelector('details.turn-plan-block');
      const fiveSummary = fiveDetails.querySelector('summary.turn-plan-title');
      const defaultClosed = !fiveDetails.open;
      const summaryHasAria = Boolean(fiveSummary.getAttribute('aria-label'));
      const summaryHasTitle = fiveSummary.hasAttribute('title');

      // 点击展开 5 状态列表
      fiveSummary.click();
      return { defaultClosed, summaryHasAria, summaryHasTitle, summaryText: fiveSummary.textContent.trim() };
    })()`);
    assert.equal(inspect.defaultClosed, true, "任务清单默认应保持收起状态");
    assert.equal(inspect.summaryHasAria, true, "折叠行必须保留 aria-label");
    assert.equal(inspect.summaryHasTitle, false, "折叠行不得设置冗余 title");
    assert.equal(inspect.summaryText, "5 个任务（1 个已完成，1 个进行中，1 个待办，1 个已跳过，1 个失败）");

    await waitForPageCondition(cdp, `document.querySelector('[data-testid="five-states"] details').open === true`, { timeoutMs: 3000 });

    const visualMetrics = await cdp.eval(`(() => {
      const fiveDetails = document.querySelector('[data-testid="five-states"] details.turn-plan-block');
      const items = [...fiveDetails.querySelectorAll('.turn-plan-item')];
      const icons = items.map(li => {
        const svg = li.querySelector('svg.turn-plan-icon');
        const rect = svg.getBoundingClientRect();
        const circle = svg.querySelector('circle');
        return {
          status: li.dataset.status,
          viewBox: svg.getAttribute('viewBox'),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          circleR: circle ? circle.getAttribute('r') : null,
        };
      });

      const completedLi = fiveDetails.querySelector('.turn-plan-item[data-status="completed"]');
      const completedStyle = getComputedStyle(completedLi);
      const slot = completedLi.querySelector('.turn-plan-icon-slot');
      const afterStyle = getComputedStyle(slot, '::after');
      const inProgressSvg = fiveDetails.querySelector('.turn-plan-item[data-status="inProgress"] svg.turn-plan-icon');
      const inProgressAnimatedNodes = [...inProgressSvg.querySelectorAll('*')].filter(el => getComputedStyle(el).animationName !== 'none').length;
      const inProgressCoreR = inProgressSvg.querySelectorAll('circle')[1]?.getAttribute('r') ?? null;

      return {
        icons,
        detailsWidth: Math.round(fiveDetails.getBoundingClientRect().width),
        completedTextDecoration: completedStyle.textDecorationLine,
        afterContent: afterStyle.content,
        afterHeight: afterStyle.height,
        afterBg: afterStyle.backgroundColor,
        completedColor: completedStyle.color,
        inProgressAnimatedNodes,
        inProgressCoreR,
      };
    })()`);

    assert.equal(visualMetrics.icons.length, 5);
    for (const icon of visualMetrics.icons) {
      assert.equal(icon.viewBox, "0 0 16 16", `${icon.status} 必须使用 16x16 viewBox`);
      assert.equal(icon.width, 14, `${icon.status} 宽度应严格为 14px`);
      assert.equal(icon.height, 14, `${icon.status} 高度应严格为 14px`);
      assert.equal(icon.circleR, "5.8", `${icon.status} 线性圆环半径应统一为 5.8`);
    }
    assert.ok(visualMetrics.completedTextDecoration.includes("line-through"), "已完成文本应有删除线");
    assert.equal(visualMetrics.afterContent, '""', "已完成图标槽 ::after 必须渲染前景贯穿横线");
    assert.equal(visualMetrics.afterHeight, "1px", "已完成图标贯通横线厚度应为 1px");
    assert.equal(visualMetrics.afterBg, visualMetrics.completedColor, "贯通横线颜色应与已完成文本删除线一致");
    assert.equal(visualMetrics.inProgressAnimatedNodes, 0, "进行中图标必须为纯静态无动画图形");
    assert.equal(visualMetrics.inProgressCoreR, "2.45", "进行中图标应包含居中实心圆核（r=2.45）");

    // 验收超长清单展开贴底（120px 上限）及手动上滚后更新不拉回底部
    await cdp.eval(`(() => {
      document.querySelector('[data-testid="long-list"] summary.turn-plan-title').click();
      return true;
    })()`);
    await waitForPageCondition(
      cdp,
      `(() => {
        const ul = document.querySelector('[data-testid="long-list"] ul.turn-plan');
        return ul && ul.clientHeight > 0 && ul.scrollHeight > ul.clientHeight && Math.abs((ul.scrollHeight - ul.clientHeight) - ul.scrollTop) <= 4;
      })()`,
      { timeoutMs: 3000 },
    );

    const scrollCheck = await cdp.eval(`(() => {
      const ul = document.querySelector('[data-testid="long-list"] ul.turn-plan');
      const clientHeight = Math.round(ul.clientHeight);
      const initialScrollTop = Math.round(ul.scrollTop);
      // 模拟用户手动上滚到 10px 处
      ul.scrollTop = 10;
      ul.dispatchEvent(new Event('scroll'));
      return { clientHeight, initialScrollTop };
    })()`);
    assert.ok(scrollCheck.clientHeight <= 120, `内部滚动容器高度不应超过 120px，实际 ${scrollCheck.clientHeight}`);
    assert.ok(scrollCheck.initialScrollTop > 20, "展开超长清单应自动锚定底部");

    // 追加任务后，手动上滚阅读位应保持在 ~10px，不得强行拉回底部
    await cdp.eval(`(() => { window.__appendTask(); return true; })()`);
    await waitForPageCondition(cdp, `document.querySelectorAll('[data-testid="long-list"] .turn-plan-item').length === 11`, { timeoutMs: 3000 });
    const preservedTop = await cdp.eval(`Math.round(document.querySelector('[data-testid="long-list"] ul.turn-plan').scrollTop)`);
    assert.ok(Math.abs(preservedTop - 10) <= 2, `手动上滚后追加任务应保留原阅读位置 ~10px，实际 ${preservedTop}`);

    // 切换浅色主题 + 窄屏 390px 核对零水平溢出
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.eval(`(() => { document.documentElement.setAttribute('data-theme', 'light'); return true; })()`);
    const mobileOverflow = await cdp.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    assert.ok(mobileOverflow <= 0, `手机 390px 宽浅色主题不得发生水平溢出，实际溢出 ${mobileOverflow}px`);
    assert.deepEqual(cdp.exceptions, [], `页面运行期不得出现未捕获异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    if (cdp) {
      try {
        await cdp.close();
      } catch {}
    }
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    try {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    } catch {}
  }
});
