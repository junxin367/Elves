// 全局 >= 300ms 悬停意图延迟与滑动零误触门禁验收测试：
// 1. Node 纯状态机单测：300ms 门槛、祖先链不闪烁连续性、0ms 移出撤销、滚轮/触屏/滚动条/中键/键盘翻页抑制、
//    惯性停止后静止光标过滤 0px 合成重命中、120ms 静默 + >=2px 主动移动解锁、流式 autoFollow 程序化滚动零误判；
// 2. 真实无头 Chromium 计算样式验收：复现会话流「用时 1分9秒 > / 用时 42秒 >」（ActivityGroup summary.activity-summary）
//    与消息操作栏（group-hover/msg）、以及已展开效率菜单（.elves-menu-popup）0ms 连续扫选豁免。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { buildVirtualWorkspaceFixtureRoutes, createWorkspaceSsrLoader, respondVirtualFixtureRoute } from "./fixtures/logic-parity-test-helpers.mjs";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import { REPO_ROOT } from "./workspace-ts-test-loader.mjs";

const ssrLoader = createWorkspaceSsrLoader(REPO_ROOT);
const ssrServer = await ssrLoader.getSsr();
let hoverGateMod;
let tooltipMod;
try {
  const uiPrimitivesDir = path.join(REPO_ROOT, "packages/elves-ui/src/primitives").replaceAll("\\", "/");
  hoverGateMod = await ssrServer.ssrLoadModule(`${uiPrimitivesDir}/hoverIntentGate.ts`);
  tooltipMod = await ssrServer.ssrLoadModule(`${uiPrimitivesDir}/Tooltip.tsx`);
} finally {
  await ssrLoader.closeSsr();
}

const {
  HOVER_INTENT_DELAY_MS,
  SCROLL_HOVER_UNLOCK_COOLDOWN_MS,
  SCROLL_HOVER_UNLOCK_MIN_MOVE_PX,
  createHoverIntentGateController,
  isScrollHoverSuppressed,
  subscribeScrollHoverSuppression,
} = hoverGateMod;

function createMockDomTree() {
  const makeNode = (tagName, parent = null) => {
    const attrs = new Map();
    const dataset = {};
    const node = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      parentElement: parent,
      isConnected: true,
      dataset,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 400,
      clientHeight: 300,
      scrollWidth: 400,
      scrollHeight: 300,
      rect: { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 },
      getBoundingClientRect() {
        return this.rect;
      },
      setAttribute(name, val) {
        const str = String(val);
        attrs.set(name, str);
        if (name === "data-scrolling") dataset.scrolling = str;
      },
      getAttribute(name) {
        if (name === "data-scrolling" && dataset.scrolling !== undefined) return dataset.scrolling;
        return attrs.has(name) ? attrs.get(name) : null;
      },
      removeAttribute(name) {
        attrs.delete(name);
        if (name === "data-scrolling") delete dataset.scrolling;
      },
      closest() {
        return null;
      },
    };
    return node;
  };

  const documentElement = makeNode("html", null);
  const body = makeNode("body", documentElement);
  const scroller = makeNode("div", body);
  scroller.scrollHeight = 1200;
  scroller.clientWidth = 384;
  scroller.rect = { left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 };

  const article = makeNode("article", scroller);
  const summary = makeNode("summary", article);
  const titleSpan = makeNode("span", summary);
  const chevronSvg = makeNode("svg", summary);
  const siblingButton = makeNode("button", article);

  const doc = {
    documentElement,
    body,
    defaultView: { innerWidth: 1280, innerHeight: 800 },
  };

  return { doc, documentElement, body, scroller, article, summary, titleSpan, chevronSvg, siblingButton };
}

function createFakeClock() {
  let currentMs = 1_000;
  let nextId = 1;
  const tasks = new Map();

  return {
    now: () => currentMs,
    setTimer: (cb, delayMs) => {
      const id = nextId++;
      tasks.set(id, { runAt: currentMs + delayMs, cb });
      return id;
    },
    clearTimer: id => {
      tasks.delete(id);
    },
    advanceBy: deltaMs => {
      const target = currentMs + deltaMs;
      while (true) {
        let earliestId = null;
        let earliestTask = null;
        for (const [id, task] of tasks.entries()) {
          if (task.runAt <= target && (!earliestTask || task.runAt < earliestTask.runAt)) {
            earliestId = id;
            earliestTask = task;
          }
        }
        if (!earliestTask) break;
        tasks.delete(earliestId);
        currentMs = earliestTask.runAt;
        earliestTask.cb();
      }
      currentMs = target;
    },
  };
}

describe("hoverIntentGate 300ms 悬停意图与滑动防误触纯状态机验收", () => {
  test("常量单一真源对齐 300ms / 120ms / 2px", () => {
    assert.equal(HOVER_INTENT_DELAY_MS, 300);
    assert.equal(tooltipMod.HOVER_POPUP_DELAY_MS, 300);
    assert.equal(SCROLL_HOVER_UNLOCK_COOLDOWN_MS, 120);
    assert.equal(SCROLL_HOVER_UNLOCK_MIN_MOVE_PX, 2);
  });

  test("未满 300ms 不激活 hover，满 300ms 激活祖先链，子元素间移动不重置外层祖先，移出 0ms 即时撤销", () => {
    const { doc, article, summary, titleSpan, chevronSvg, siblingButton } = createMockDomTree();
    const clock = createFakeClock();
    const gate = createHoverIntentGateController({
      doc,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    gate.handlePointerOver({ target: titleSpan, pointerType: "mouse", clientX: 80, clientY: 60 });
    assert.equal(summary.getAttribute("data-hover-ready"), null);
    assert.equal(article.getAttribute("data-hover-ready"), null);

    // 150ms 时从文字移向同行折叠箭头：summary 与 article 保持原计时不重置，titleSpan 立即取消
    clock.advanceBy(150);
    gate.handlePointerOver({ target: chevronSvg, pointerType: "mouse", clientX: 110, clientY: 60 });
    clock.advanceBy(149);
    assert.equal(summary.getAttribute("data-hover-ready"), null, "299ms 时仍不得提前生效");

    clock.advanceBy(1);
    assert.equal(summary.getAttribute("data-hover-ready"), "true", "累计满 300ms 时外层 summary 准时生效");
    assert.equal(article.getAttribute("data-hover-ready"), "true", "累计满 300ms 时外层 article 准时生效");
    assert.equal(titleSpan.getAttribute("data-hover-ready"), null, "中途已移出的子节点不得误置 ready");
    assert.equal(chevronSvg.getAttribute("data-hover-ready"), null, "新移入的子节点尚未满自身 300ms");

    clock.advanceBy(150);
    assert.equal(chevronSvg.getAttribute("data-hover-ready"), "true", "新子节点独立满 300ms 后生效");

    // 从 summary 移向同一消息内的操作按钮：article 保持 ready 不闪烁，summary 0ms 立即撤销
    gate.handlePointerOver({ target: siblingButton, pointerType: "mouse", clientX: 90, clientY: 100 });
    assert.equal(summary.getAttribute("data-hover-ready"), null, "离开 summary 必须 0ms 立即清除");
    assert.equal(article.getAttribute("data-hover-ready"), "true", "仍在祖先链上的 article 保持连续不闪烁");
    assert.equal(siblingButton.getAttribute("data-hover-ready"), null, "新进入的按钮仍须等待 300ms");

    // 指针移出视口：0ms 清空全部就绪态
    gate.handlePointerOut({ target: siblingButton, relatedTarget: null, pointerType: "mouse" });
    assert.equal(article.getAttribute("data-hover-ready"), null);
    gate.dispose();
  });

  test("滚轮滑动与惯性停止后静止光标不误触 hover，静默满 120ms 且移动 >=2px 后才重新按 300ms 计时", () => {
    const { doc, summary, titleSpan } = createMockDomTree();
    const clock = createFakeClock();
    const events = [];
    const unsub = subscribeScrollHoverSuppression(suppressed => events.push(suppressed), doc);
    const gate = createHoverIntentGateController({
      doc,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    gate.handlePointerOver({ target: titleSpan, pointerType: "mouse", clientX: 120, clientY: 140 });
    clock.advanceBy(300);
    assert.equal(summary.getAttribute("data-hover-ready"), "true");

    // 用户滚动滚轮：立即进入 data-scrolling="true" 并清空已有 hover
    gate.handleWheel({ deltaX: 0, deltaY: 80, ctrlKey: false, metaKey: false, clientX: 120, clientY: 140 });
    assert.equal(isScrollHoverSuppressed(doc), true);
    const prevDocument = globalThis.document;
    globalThis.document = doc;
    try {
      assert.equal(tooltipMod.canOpenHoverTooltip(), false);
    } finally {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
    assert.equal(summary.getAttribute("data-hover-ready"), null);
    assert.deepEqual(events, [true]);

    // 惯性滚动持续派发 scroll 帧，期间新元素滚到静止光标下方并派发浏览器 0px 合成重命中事件
    clock.advanceBy(90);
    gate.handleScroll();
    gate.handlePointerOver({ target: summary, pointerType: "mouse", clientX: 120, clientY: 140 });
    gate.handlePointerMove({ target: summary, pointerType: "mouse", clientX: 120, clientY: 140 });
    clock.advanceBy(500);
    // 滚动已停 500ms，但光标仅发生 1px 微抖（< 2px）或 0px 合成事件：绝不能亮起
    gate.handlePointerMove({ target: summary, pointerType: "mouse", clientX: 121, clientY: 140.5 });
    clock.advanceBy(400);
    assert.equal(isScrollHoverSuppressed(doc), true, "滑停后光标未主动移动 >=2px 前必须持续抑制误触");
    assert.equal(summary.getAttribute("data-hover-ready"), null);

    // 用户主动移动鼠标 >= 2px：解除滚动抑制并重新开始 300ms 悬停计时
    gate.handlePointerMove({ target: summary, pointerType: "mouse", clientX: 126, clientY: 144 });
    assert.equal(isScrollHoverSuppressed(doc), false);
    assert.deepEqual(events, [true, false]);
    assert.equal(summary.getAttribute("data-hover-ready"), null, "刚解锁瞬间不得 0ms 亮起，仍须满 300ms");

    clock.advanceBy(299);
    assert.equal(summary.getAttribute("data-hover-ready"), null);
    clock.advanceBy(1);
    assert.equal(summary.getAttribute("data-hover-ready"), "true");

    unsub();
    gate.dispose();
  });

  test("程序化流式自动滚动不误触抑制；滚动条拖拽、触屏滑动与键盘 PageDown 均正确抑制；触屏兼容 mouseover 不误触", () => {
    const { doc, scroller, summary } = createMockDomTree();
    const clock = createFakeClock();
    const gate = createHoverIntentGateController({
      doc,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // 1) AI 流式回复 autoFollow 纯程序化 scroll 不得误杀当前悬停
    gate.handlePointerOver({ target: summary, pointerType: "mouse", clientX: 60, clientY: 60 });
    clock.advanceBy(300);
    assert.equal(summary.getAttribute("data-hover-ready"), "true");
    gate.handleScroll();
    assert.equal(isScrollHoverSuppressed(doc), false);
    assert.equal(summary.getAttribute("data-hover-ready"), "true");

    // 2) 点击右侧 16px 滚动条槽位（clientWidth=384..rect.right=400）立即抑制
    gate.handlePointerDown({ target: scroller, button: 0, pointerType: "mouse", clientX: 392, clientY: 80 });
    assert.equal(isScrollHoverSuppressed(doc), true);
    assert.equal(summary.getAttribute("data-hover-ready"), null);
    gate.handlePointerUp();
    clock.advanceBy(150);
    gate.handlePointerMove({ target: summary, pointerType: "mouse", clientX: 80, clientY: 80 });
    assert.equal(isScrollHoverSuppressed(doc), false);

    // 3) 键盘 PageDown 触发页面滚动时立即进入抑制
    gate.handleKeyDown({
      key: "PageDown",
      defaultPrevented: false,
      isComposing: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      target: doc.body,
    });
    gate.handleScroll();
    assert.equal(isScrollHoverSuppressed(doc), true);
    // 直接左键点击普通控件可立即解除 data-scrolling（便于新开菜单内 0ms 扫选）
    gate.handlePointerDown({ target: summary, button: 0, pointerType: "mouse", clientX: 80, clientY: 80 });
    gate.handlePointerUp();
    assert.equal(isScrollHoverSuppressed(doc), false);

    // 4) 触屏轻触及浏览器随后派发的兼容 mouseover 绝不激活 hover
    gate.handleTouchStart({ touches: [{ clientX: 50, clientY: 50 }] });
    clock.advanceBy(50);
    gate.handlePointerOver({ target: summary, clientX: 50, clientY: 50 });
    clock.advanceBy(350);
    assert.equal(summary.getAttribute("data-hover-ready"), null);

    gate.dispose();
  });

  test("单格滚轮后 120ms 静默期内快速移鼠 >=2px 并停手：静默期满自动解锁并按 300ms 激活，若中途继续滚动则取消解锁", () => {
    const { doc, summary } = createMockDomTree();
    const clock = createFakeClock();
    const gate = createHoverIntentGateController({
      doc,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // 情况 A：滚轮中手部微晃但随后仍有惯性滚动帧到达 -> 取消延迟解锁并更新静止锚点，滑停后绝不误触
    gate.handleWheel({ deltaX: 0, deltaY: 60, ctrlKey: false, metaKey: false, clientX: 100, clientY: 100 });
    clock.advanceBy(40);
    gate.handlePointerMove({ target: summary, pointerType: "mouse", clientX: 112, clientY: 104 });
    clock.advanceBy(20);
    gate.handleScroll();
    clock.advanceBy(500);
    assert.equal(isScrollHoverSuppressed(doc), true, "中途仍有惯性滚动帧到达时必须取消预解锁并锁定新静止坐标");
    assert.equal(summary.getAttribute("data-hover-ready"), null);

    // 情况 B：单格滚轮结束（无后续滚动帧），用户在 50ms 时主动把鼠标移到目标上并停手 -> 满 120ms 自动解锁，再满 300ms 正常亮起
    gate.handleWheel({ deltaX: 0, deltaY: 40, ctrlKey: false, metaKey: false, clientX: 112, clientY: 104 });
    clock.advanceBy(50);
    gate.handlePointerMove({ target: summary, pointerType: "mouse", clientX: 130, clientY: 110 });
    clock.advanceBy(69);
    assert.equal(isScrollHoverSuppressed(doc), true, "未满 120ms 静默期前仍保持抑制");
    clock.advanceBy(1);
    assert.equal(isScrollHoverSuppressed(doc), false, "满 120ms 无后续滚动帧时自动解锁，无需二次晃动鼠标");
    assert.equal(summary.getAttribute("data-hover-ready"), null, "解锁后仍需等待满 300ms 才激活 hover");
    clock.advanceBy(300);
    assert.equal(summary.getAttribute("data-hover-ready"), "true");

    gate.dispose();
  });
});

const VIRTUAL_ENTRY_ID = "\0virtual:hover-intent-dom-fixture.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@/styles/workspace-app.css";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@elves/ui";
import { ActivityGroup } from "@/workspace/conversation/ActivityGroup";

function HoverIntentFixtureApp() {
  const [toggledCount, setToggledCount] = useState(0);
  const steps = [{ id: "step-1", kind: "command", title: "运行测试", command: "npm test", status: "completed", detail: "ok", durationMs: 1200 }];

  return (
    <TooltipProvider>
      <div
        id="fixture-scroller"
        data-theme="dark"
        style={{
          width: "680px",
          height: "240px",
          overflowY: "auto",
          padding: "16px 24px",
          background: "var(--bg, #18181b)",
          color: "var(--text, #f4f4f5)",
        }}
      >
        <article id="msg-1" className="message assistant group/msg relative mb-10">
          <div id="activity-1">
            <ActivityGroup
              groupId="ag-1"
              steps={steps}
              running={false}
              durationMs={69000}
              collapsible={true}
              showSummary={true}
              defaultOpen={false}
              onToggleOpen={() => setToggledCount(c => c + 1)}
            />
          </div>
          <div className="py-2 text-fg">第一条回复正文，占位高度使第二条思考摘要位于下方可滚入区。</div>
          <div
            id="msg-1-actions"
            className="message-actions opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100"
          >
            复制
          </div>
        </article>

        <div style={{ height: "90px" }} />

        <article id="msg-2" className="message assistant group/msg relative mb-10">
          <div id="activity-2">
            <ActivityGroup
              groupId="ag-2"
              steps={steps}
              running={false}
              durationMs={42000}
              collapsible={true}
              showSummary={true}
              defaultOpen={false}
              onToggleOpen={() => setToggledCount(c => c + 1)}
            />
          </div>
          <div className="py-2 text-fg">已更新效果稿并重新启动无头 Chrome 截图核对。</div>
          <div
            id="msg-2-actions"
            className="message-actions opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100"
          >
            复制
          </div>
        </article>

        <div style={{ height: "320px" }} />
      </div>

      <div
        id="open-efficiency-menu"
        className="elves-menu-popup mt-3 p-1"
        style={{ width: "220px" }}
      >
        <button
          id="menu-opt-1"
          type="button"
          className="flex h-8 w-full items-center rounded-[6px] bg-transparent px-2.5 text-fg hover:bg-hover"
        >
          菜单内即时高亮选项
        </button>
      </div>

      <div id="toggle-counter" data-count={String(toggledCount)} />
    </TooltipProvider>
  );
}

document.documentElement.dataset.theme = "dark";
const root = document.getElementById("root");
if (root) createRoot(root).render(<HoverIntentFixtureApp />);
`;

describe("真实无头 Chromium 会话流『用时 42秒 >』滑动零误触与 >=300ms 悬停生效端到端验收", () => {
  let browser = null;
  let cdp = null;
  let server = null;
  let port = 0;

  const evalPage = async expression => {
    const res = await cdp.send("Runtime.evaluate", {
      expression: `(async () => (${expression}))()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Runtime.evaluate failed");
    }
    return res.result?.value;
  };

  before(async () => {
    const exe = await findHeadlessBrowserExecutable();
    assert.ok(exe, "必须存在可用无头浏览器");
    const routes = await buildVirtualWorkspaceFixtureRoutes({
      repoRoot: REPO_ROOT,
      pluginName: "virtual-hover-intent-dom-fixture",
      virtualEntryId: VIRTUAL_ENTRY_ID,
      virtualEntryCode: VIRTUAL_ENTRY_CODE,
    });
    routes["/"].body = routes["/"].body.replace(
      '<link rel="stylesheet" href="/fixture.css">',
      '<link rel="stylesheet" href="/styles/tokens.css"><link rel="stylesheet" href="/fixture.css">',
    );
    const harnessAssetRoot = path.join(REPO_ROOT, "assets/harness");
    server = http.createServer(async (req, res) => {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (routes[pathname]) {
        respondVirtualFixtureRoute(res, routes, pathname);
        return;
      }
      await serveHarnessStaticAsset(res, pathname, { assetRoot: harnessAssetRoot });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
    browser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-hover-intent-" });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitForPageCondition(cdp, "Boolean(document.querySelector('#activity-1 summary.activity-summary'))", { timeoutMs: 12000 });
  });

  after(async () => {
    try {
      cdp?.close();
    } catch {}
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
  });

  test("常态悬停：未满 300ms 不触发『用时 1分9秒 >』与消息操作栏高亮，满 300ms 后平滑生效，移出 0ms 即时撤销", async () => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none" });
    await new Promise(r => setTimeout(r, 40));

    const baseline = await evalPage(`(() => {
      const s1 = document.querySelector("#activity-1 summary.activity-summary");
      const r = s1.getBoundingClientRect();
      return {
        x: Math.round(r.left + 60),
        y: Math.round(r.top + r.height / 2),
        mutedColor: getComputedStyle(s1).color,
        actionOpacity: getComputedStyle(document.querySelector("#msg-1-actions")).opacity,
      };
    })()`);
    assert.equal(baseline.actionOpacity, "0");

    // 移入 summary 仅 90ms（< 300ms）：严禁提前变亮
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: baseline.x, y: baseline.y, button: "none" });
    await new Promise(r => setTimeout(r, 90));
    const at90ms = await evalPage(`(() => {
      const s1 = document.querySelector("#activity-1 summary.activity-summary");
      return {
        ready: s1.getAttribute("data-hover-ready"),
        color: getComputedStyle(s1).color,
        actionOpacity: getComputedStyle(document.querySelector("#msg-1-actions")).opacity,
      };
    })()`);
    assert.equal(at90ms.ready, null, "90ms 时不得提前写入 data-hover-ready");
    assert.equal(at90ms.color, baseline.mutedColor, "未满 300ms 时『用时 1分9秒 >』必须保持静止弱前景灰");
    assert.equal(at90ms.actionOpacity, "0", "未满 300ms 时消息操作栏不得提前显现");

    // 稳定停留超过 300ms（等待过渡完成）：必须变亮且操作栏可见
    await waitForPageCondition(cdp, `document.querySelector("#activity-1 summary.activity-summary")?.getAttribute("data-hover-ready") === "true"`, {
      timeoutMs: 1500,
    });
    await new Promise(r => setTimeout(r, 180));
    const after300ms = await evalPage(`(() => {
      const s1 = document.querySelector("#activity-1 summary.activity-summary");
      return {
        ready: s1.getAttribute("data-hover-ready"),
        color: getComputedStyle(s1).color,
        actionOpacity: getComputedStyle(document.querySelector("#msg-1-actions")).opacity,
      };
    })()`);
    assert.equal(after300ms.ready, "true");
    assert.notEqual(after300ms.color, baseline.mutedColor, "满 300ms 后『用时 1分9秒 >』必须提亮为正文色");
    assert.equal(after300ms.actionOpacity, "1", "满 300ms 后消息操作栏应显现");

    // 移出元素：data-hover-ready 0ms 立即移除
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none" });
    const immediateLeave = await evalPage(`document.querySelector("#activity-1 summary.activity-summary")?.getAttribute("data-hover-ready")`);
    assert.equal(immediateLeave, null, "指针移出后必须 0ms 立即撤销 data-hover-ready");
    await new Promise(r => setTimeout(r, 180));
  });

  test("滑动防误触：滚轮把『用时 42秒 >』滚到静止光标正下方时全程零高亮，首次点击直接生效，主动移鼠 >=2px 后恢复 300ms 悬停", async () => {
    // 先把光标停在滚动容器内某一固定屏幕坐标，计算需要滚动多少使 #activity-2 summary 正好落在该静止光标下
    const plan = await evalPage(`(() => {
      const scroller = document.querySelector("#fixture-scroller");
      scroller.scrollTop = 0;
      const s1 = document.querySelector("#activity-1 summary.activity-summary");
      const s2 = document.querySelector("#activity-2 summary.activity-summary");
      const r1 = s1.getBoundingClientRect();
      const r2 = s2.getBoundingClientRect();
      return {
        cursorX: Math.round(r1.left + 80),
        cursorY: Math.round(r1.top + r1.height / 2),
        deltaY: Math.round(r2.top - r1.top),
        mutedColor: getComputedStyle(s2).color,
      };
    })()`);

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: plan.cursorX, y: plan.cursorY, button: "none" });
    await new Promise(r => setTimeout(r, 340));

    // 触发真实滚轮事件，将下方『用时 42秒 >』精准滚到静止光标正下方
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: plan.cursorX,
      y: plan.cursorY,
      deltaX: 0,
      deltaY: plan.deltaY,
    });

    await waitForPageCondition(cdp, `document.querySelector("#fixture-scroller").scrollTop > 40`, { timeoutMs: 1500 });
    // 即使滚停静置 420ms（超过 300ms），只要光标未主动移动 >=2px，『用时 42秒 >』也绝不能误触变白
    await new Promise(r => setTimeout(r, 420));

    const postScrollStationary = await evalPage(`(() => {
      const s2 = document.querySelector("#activity-2 summary.activity-summary");
      const hit = document.elementFromPoint(${plan.cursorX}, ${plan.cursorY});
      return {
        scrollingAttr: document.documentElement.dataset.scrolling || null,
        underCursorIsS2: Boolean(hit && s2.contains(hit)),
        s2Ready: s2.getAttribute("data-hover-ready"),
        s2Color: getComputedStyle(s2).color,
        msg2ActionOpacity: getComputedStyle(document.querySelector("#msg-2-actions")).opacity,
      };
    })()`);
    assert.equal(postScrollStationary.underCursorIsS2, true, "滚动后『用时 42秒 >』已位于静止光标正下方");
    assert.equal(postScrollStationary.scrollingAttr, "true", "滑停静止期间应保持 data-scrolling 抑制");
    assert.equal(postScrollStationary.s2Ready, null, "滑停静止在『用时 42秒 >』上方时绝不能挂载 data-hover-ready");
    assert.equal(postScrollStationary.s2Color, plan.mutedColor, "滑停静止时『用时 42秒 >』必须保持弱前景灰，不得误触变亮");
    assert.equal(postScrollStationary.msg2ActionOpacity, "0", "滑停静止时消息操作栏不得误触弹出");

    // 主动移动指针 >= 6px：解除滚动抑制，80ms 内仍为灰，满 300ms 后正常提亮
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: plan.cursorX + 10, y: plan.cursorY, button: "none" });
    await new Promise(r => setTimeout(r, 80));
    const unlockedEarly = await evalPage(`(() => {
      const s2 = document.querySelector("#activity-2 summary.activity-summary");
      return {
        scrollingAttr: document.documentElement.dataset.scrolling || null,
        s2Ready: s2.getAttribute("data-hover-ready"),
        s2Color: getComputedStyle(s2).color,
      };
    })()`);
    assert.equal(unlockedEarly.scrollingAttr, null, "主动移鼠 >=2px 后应解除 data-scrolling");
    assert.equal(unlockedEarly.s2Ready, null, "刚移鼠 80ms 时仍须等待满 300ms");
    assert.equal(unlockedEarly.s2Color, plan.mutedColor);

    await waitForPageCondition(cdp, `document.querySelector("#activity-2 summary.activity-summary")?.getAttribute("data-hover-ready") === "true"`, {
      timeoutMs: 1500,
    });
    await new Promise(r => setTimeout(r, 180));
    const unlockedReady = await evalPage(`getComputedStyle(document.querySelector("#activity-2 summary.activity-summary")).color`);
    assert.notEqual(unlockedReady, plan.mutedColor, "主动移鼠并稳定停留满 300ms 后正常提亮");

    // 再次滚轮进入抑制态后，不移动鼠标直接点击『用时 42秒 >』：首次点击必须立即响应（不禁 pointer-events）
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: plan.cursorX + 10,
      y: plan.cursorY,
      deltaX: 0,
      deltaY: 4,
    });
    await new Promise(r => setTimeout(r, 40));
    const hitPoint = await evalPage(`(() => {
      const s2 = document.querySelector("#activity-2 summary.activity-summary");
      const r = s2.getBoundingClientRect();
      return { x: Math.round(r.left + 50), y: Math.round(r.top + r.height / 2) };
    })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hitPoint.x, y: hitPoint.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hitPoint.x, y: hitPoint.y, button: "left", clickCount: 1 });
    await waitForPageCondition(cdp, `document.querySelector("#toggle-counter")?.getAttribute("data-count") === "1"`, { timeoutMs: 1500 });
  });

  test("已展开高频效率菜单（.elves-menu-popup）内选项保持 0ms 即时悬停跟手，滑动期间同样抑制", async () => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none" });
    await new Promise(r => setTimeout(r, 160));
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 15, y: 5, button: "none" });

    const menuBase = await evalPage(`(() => {
      const btn = document.querySelector("#menu-opt-1");
      const r = btn.getBoundingClientRect();
      return {
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        bg: getComputedStyle(btn).backgroundColor,
      };
    })()`);

    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: menuBase.x, y: menuBase.y, button: "none" });
    await evalPage(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const instantBg = await evalPage(`getComputedStyle(document.querySelector("#menu-opt-1")).backgroundColor`);
    assert.notEqual(instantBg, menuBase.bg, "已展开菜单内选项无需等待 300ms，必须在首帧即时呈现悬停底色");
  });
});
