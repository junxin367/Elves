// 独立代理管理器真实无头 Chromium 浏览器行为回归（完整抽自原 conversation-pane-dom.test.mjs）：
// 使用独立管理器自身 Vite 配置进行内存构建，在隔离页面中验证缺省态 4:6 居中、串行保存/版本冲突/未知回执、
// 代理同步失败、键盘/悬停 Tooltip、打开模态窗清理浮层、共享菜单 120ms 淡出卸载、
// @elves/ui 按钮变体（含 danger-soft）与三页核心交互。
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { openIsolatedCdpPage, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import "./harness-test-safety.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

function waitForCondition(cdp, condition, { timeoutMs = 6000, onTimeout = null } = {}) {
  return waitForPageCondition(cdp, condition, { timeoutMs, intervalMs: 15, onTimeout });
}

async function startInlineFixtureServer(routes, { notFoundBody } = {}) {
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const entry = routes[urlPath];
    if (entry) {
      res.writeHead(200, { "content-type": entry.contentType });
      res.end(entry.body);
      return;
    }
    await serveHarnessStaticAsset(res, urlPath, notFoundBody === undefined ? { assetRoot } : { assetRoot, notFoundBody });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// 用同一份内存构建服务各个隔离页面，不读取可能过期的 dist，也不覆盖管理器的正式产物。
async function buildManagerRoutes() {
  const root = path.join(repoRoot, "apps/elves-management");
  const { build, normalizePath } = createRequire(path.join(root, "package.json"))("vite");
  const { output } = await build({
    root,
    mode: "manager",
    logLevel: "error",
    // 真实 index.html 和全部静态资源由 Vite 输出。只有挂载入口需要接入 React Testing Library 的 act。
    resolve: { alias: { "/src/main.tsx": normalizePath(path.join(root, "scripts/manager-fixture.jsx")) } },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: { write: false, minify: false },
  });
  const routes = Object.create(null);
  for (const file of output) {
    const contentType = DEFAULT_HARNESS_MIME_TYPES[path.extname(file.fileName)] ?? "application/octet-stream";
    routes[`/${file.fileName}`] = { contentType, body: file.type === "chunk" ? file.code : file.source };
  }
  return routes;
}

describe("管理器行为", () => {
  let sharedBrowser = null;
  let server = null;

  before(async () => {
    const exePath = await findHeadlessBrowserExecutable();
    assert.ok(exePath, "管理器行为回归需要 Chromium");
    sharedBrowser = await launchHeadlessBrowserProcess({
      executablePath: exePath,
      prefix: "elves-manager-dom-test-",
      windowSize: "1280,860",
    });
    server = await startInlineFixtureServer(await buildManagerRoutes());
  });

  after(async () => {
    try {
      await server?.close();
    } finally {
      if (sharedBrowser) {
        const target = sharedBrowser;
        sharedBrowser = null;
        await target.close();
      }
    }
  });

  async function openManager(t, page = "compaction") {
    const browser = await openIsolatedCdpPage(sharedBrowser, { width: 1200, height: 800 });
    const { cdp } = browser;
    t.after(async () => {
      try {
        assert.deepEqual(await cdp.eval("window.manager?.unexpected"), []);
        await cdp.eval("manager.cleanup()");
        assert.deepEqual(cdp.exceptions, []);
      } finally {
        await browser.close();
      }
    });
    await cdp.navigateAndWaitLoad(`${server.baseUrl}/index.html?page=${page}`);
    assert.equal(await cdp.eval("window.manager?.loads.length"), 1, cdp.exceptions.join("\n"));
    return cdp;
  }

  test("管理器行为：首次加载、读取失败与重试后按实际内容切换缺省态", async t => {
    const cdp = await openManager(t);
    const sharedStyles = await cdp.eval(`(() => {
      const rules = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules));
      const layers = new Set();
      for (const rule of rules) {
        if (rule instanceof CSSLayerBlockRule) layers.add(rule.name);
        if (rule instanceof CSSLayerStatementRule) for (const name of rule.nameList) layers.add(name);
      }
      const hasStage = rules.some(rule => rule instanceof CSSLayerBlockRule && rule.name === "components"
        && Array.from(rule.cssRules).some(child => child.selectorText === ".ui-state-stage"));
      const order = [...layers].filter(name => ["theme", "base", "components", "utilities"].includes(name));
      return [order, hasStage, getComputedStyle(document.documentElement).getPropertyValue("--safe-area-top").trim()];
    })()`);
    assert.deepEqual(sharedStyles, [["theme", "base", "components", "utilities"], true, "0px"]);
    const stage = () =>
      cdp.eval(`(() => {
      const section = document.querySelector("main section.screen");
      const block = section.querySelector(".ui-state-block");
      const outer = section.getBoundingClientRect(), inner = block.getBoundingClientRect();
      const top = inner.top - outer.top, bottom = outer.bottom - inner.bottom;
      return { active: section.classList.contains("ui-state-stage"), display: getComputedStyle(section).display,
        totalSpace: top + bottom, ratio: top / (top + bottom) };
    })()`);
    async function verifyStage() {
      for (const [width, height] of [
        [1200, 800],
        [800, 600],
      ]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        for (const theme of ["dark", "light"]) {
          if (!(await cdp.eval(`document.documentElement.classList.contains("${theme}")`))) {
            await cdp.eval(`manager.fireEvent.click(manager.button(/^切换到.*主题$/))`);
          }
          assert.equal(await cdp.eval(`document.documentElement.classList.contains("${theme}")`), true);
          const metrics = await stage();
          assert.equal(metrics.active, true);
          assert.equal(metrics.display, "flex");
          assert.ok(
            metrics.totalSpace > 100 && metrics.ratio >= 0.36 && metrics.ratio <= 0.44,
            `管理器 ${width} ${theme} 应为 4:6：${JSON.stringify(metrics)}`,
          );
        }
      }
    }
    await verifyStage();
    await cdp.eval(`manager.reject(manager.loads[0], "读取失败")`);
    await verifyStage();
    await cdp.eval(`manager.fireEvent.click(manager.button("重试读取"))`);
    await waitForCondition(cdp, "manager.loads.length === 2");
    await cdp.eval(`manager.load("r1")`);
    assert.equal(await cdp.eval(`!!manager.prompt() && !document.querySelector("main .ui-state-stage")`), true);
    assert.equal(await cdp.eval(`getComputedStyle(document.querySelector("main section.screen")).display`), "grid");
  });

  test("管理器行为：连续保存串行提交，第二次使用上次回执版本，不丢失期间的编辑", async t => {
    const cdp = await openManager(t);
    await cdp.eval(`manager.load("r1", {layeredCompactionEnabled: true})`);
    await cdp.eval(`manager.fireEvent.click(manager.toggle("保留最近一轮原始记录"))`);
    await waitForCondition(cdp, "manager.writes.length === 1");
    await cdp.eval(`manager.fireEvent.click(manager.toggle("使用独立压缩模型"))`);
    await cdp.eval(`manager.fireEvent.change(manager.prompt(), {target: {value: "新输入"}})`);
    assert.deepEqual(await cdp.eval("manager.writes.map(w => w.revision)"), ["r1"]);
    await cdp.eval(`manager.reply(0, "r2")`);
    await waitForCondition(cdp, "manager.writes.length === 2");
    assert.deepEqual(
      await cdp.eval(`manager.writes.map(({revision, args: {settings: s}}) =>
      [revision, s.layeredCompactionRetainRecentRoundEnabled, s.layeredCompactionModelOverrideEnabled])`),
      [
        ["r1", true, false],
        ["r2", true, true],
      ],
    );
    await cdp.eval(`manager.reply(1, "r3")`);
    assert.equal(await cdp.eval(`manager.toggle("使用独立压缩模型").getAttribute("aria-checked")`), "true");
    assert.equal(await cdp.eval("manager.prompt().value"), "新输入");
  });

  test("管理器行为：配置版本冲突时保留草稿，刷新确认前不重发", async t => {
    const cdp = await openManager(t);
    await cdp.eval(`manager.load("r1")`);
    await cdp.eval(`manager.fireEvent.change(manager.prompt(), {target: {value: "草稿 A"}})`);
    await cdp.eval(`manager.fireEvent.click(manager.button("保存提示词"))`);
    await waitForCondition(cdp, "manager.writes.length === 1");
    assert.equal(await cdp.eval(`manager.writes[0].args.settings.layeredCompactionPromptOverride`), "草稿 A");
    await cdp.eval(`manager.reject(manager.writes[0], "配置版本冲突")`);
    assert.equal(await cdp.eval(`manager.prompt().value`), "草稿 A");
    assert.match(await cdp.eval(`document.getElementById("notice").textContent`), /配置版本冲突/);
    await cdp.eval(`manager.fireEvent.click(manager.button("保存提示词"))`);
    await waitForCondition(cdp, `document.getElementById("notice").textContent.includes("尚未确认")`);
    assert.equal(await cdp.eval("manager.writes.length"), 1);
  });

  test("管理器行为：写入结果未知时停止提交，刷新后按新版本恢复", async t => {
    const cdp = await openManager(t, "localProxy");
    const toggle = `manager.fireEvent.click(manager.toggle("随 Elves 启动"))`;
    await cdp.eval(`manager.load("r1")`);
    await cdp.eval(toggle);
    await waitForCondition(cdp, "manager.writes.length === 1");
    await cdp.eval(`manager.reject(manager.writes[0], "连接中断")`);
    await cdp.eval(toggle);
    await waitForCondition(cdp, `document.getElementById("notice").textContent.includes("尚未确认")`);
    assert.equal(await cdp.eval("manager.writes.length"), 1);
    await cdp.eval(`manager.fireEvent.click(manager.button("刷新当前页面"))`);
    await waitForCondition(cdp, "manager.loads.length === 2");
    await cdp.eval(`manager.load("r3")`);
    await cdp.eval(toggle);
    await waitForCondition(cdp, "manager.writes.length === 2");
    assert.equal(await cdp.eval("manager.writes[1].revision"), "r3");
    await cdp.eval(`manager.reply(1, "r4")`);
  });

  test("管理器行为：配置已落盘但代理同步失败，保留已保存的开关并推进版本", async t => {
    const cdp = await openManager(t, "localProxy");
    await cdp.eval(`manager.load("r1", {localProxyStartupEnabled: true})`);
    await cdp.eval(`manager.fireEvent.click(manager.toggle("随 Elves 启动"))`);
    await waitForCondition(cdp, "manager.writes.length === 1");
    await cdp.eval(`manager.reply(0, "r2", "failed")`);
    assert.match(await cdp.eval(`document.getElementById("notice").textContent`), /代理同步失败/);
    assert.equal(await cdp.eval(`manager.toggle("随 Elves 启动").getAttribute("aria-checked")`), "false");
    await cdp.eval(`manager.fireEvent.click(manager.toggle("启用本地代理"))`);
    await waitForCondition(cdp, "manager.writes.length === 2");
    assert.deepEqual(await cdp.eval(`[manager.writes[1].revision, manager.writes[1].args.settings.localProxyStartupEnabled]`), ["r2", false]);
    await cdp.eval(`manager.reply(1, "r3")`);
  });

  test("管理器行为：键盘提示不被无关移出事件关闭，Esc 先关提示再关弹窗", async t => {
    const cdp = await openManager(t);
    await cdp.eval(`manager.openModal()`);
    await cdp.eval(`manager.fireEvent.focusIn(manager.button("名称"))`);
    assert.equal(await cdp.eval("manager.tooltip()"), null);
    await cdp.eval(`manager.fireEvent.keyDown(document.body, {key: "Tab"})`);
    await cdp.eval(`manager.fireEvent.focusIn(manager.button("名称"))`);
    await cdp.eval(`manager.fireEvent.mouseOut(manager.button("地址"))`);
    assert.equal(await cdp.eval("manager.tooltip()"), "名称说明");
    await cdp.eval(`manager.fireEvent.keyDown(manager.button("名称"), {key:"Escape"})`);
    assert.equal(await cdp.eval("manager.tooltip()"), null);
    assert.equal(await cdp.eval(`!!manager.screen.queryByRole("dialog")`), true);
    await cdp.eval(`manager.fireEvent.keyDown(manager.button("名称"), {key:"Escape"})`);
    assert.equal(await cdp.eval(`!!manager.screen.queryByRole("dialog")`), false);
  });

  test("管理器行为：相邻提示延迟出现，按下、失焦、禁用或移除锚点后清理", async t => {
    const cdp = await openManager(t);
    await cdp.eval("manager.openModal()");
    const hover = async name => {
      const start = await cdp.eval(`(() => {
        const start = performance.now();
        manager.fireEvent.mouseOver(manager.button("${name}"));
        return start;
      })()`);
      await waitForCondition(cdp, `manager.tooltip() === "${name}说明"`);
      assert.ok((await cdp.eval("performance.now()")) - start >= 300, "管理器 hover 气泡延迟必须至少 300ms");
    };
    await hover("名称");
    await cdp.eval(`manager.moveToNextAnchor()`);
    await waitForCondition(cdp, `manager.tooltip() === "地址说明"`);
    await cdp.eval(`manager.button("地址").addEventListener("pointerdown", e => e.stopPropagation(), {once:true})`);
    await cdp.eval(`manager.fireEvent.pointerDown(manager.button("地址"))`);
    assert.equal(await cdp.eval("manager.tooltip()"), null);
    await cdp.eval(`manager.fireEvent.keyDown(document.body, {key:"Tab"})`);
    for (const [name, event] of [
      ["名称", "manager.fireEvent.blur(window)"],
      ["名称", `manager.button("名称").disabled = true`],
      ["地址", `manager.button("地址").remove()`],
    ]) {
      await cdp.eval(`manager.fireEvent.focusIn(manager.button("${name}"))`);
      assert.equal(await cdp.eval("manager.tooltip()"), `${name}说明`);
      await cdp.eval(event);
      await waitForCondition(cdp, "manager.tooltip() === null");
    }
  });

  test("管理器行为：打开模态窗时立即移除活动菜单、日期浮层和正在退场的菜单", async t => {
    const cdp = await openManager(t);
    // 动态验证浮层清理注册表：单点清理异常不阻断其余浮层清理，注销后不再触发
    const cleanupEvents = await cdp.eval(`(() => {
      const events = [];
      const offA = manager.registerFloatingOverlayDismiss(() => {
        events.push("a");
        throw new Error("simulated cleanup error");
      });
      const offB = manager.registerFloatingOverlayDismiss(() => {
        events.push("b");
      });
      manager.dismissFloatingOverlays();
      const first = [...events];
      offA();
      events.length = 0;
      manager.dismissFloatingOverlays();
      const second = [...events];
      offB();
      events.length = 0;
      manager.dismissFloatingOverlays();
      const third = [...events];
      return { first, second, third };
    })()`);
    assert.deepEqual(cleanupEvents, { first: ["a", "b"], second: ["b"], third: [] });

    for (const [prepare, selector] of [
      ["manager.openMenu()", ".elves-menu-popup.manager-fixture-menu:not([data-ending-style])"],
      ["manager.openCalendar()", ".elves-menu-popup.manager-fixture-calendar:not([data-ending-style])"],
      ["manager.openMenu(); manager.closeMenu()", ".elves-menu-popup.manager-fixture-menu[data-ending-style]"],
    ]) {
      const result = await cdp.eval(`(() => {
        ${prepare};
        const overlay = document.querySelector("${selector}");
        if (!overlay) return null;
        manager.openModal();
        return [overlay.isConnected, manager.screen.getByRole("dialog").contains(document.activeElement)];
      })()`);
      assert.deepEqual(result, [false, true], selector);
      await cdp.eval(`manager.fireEvent.keyDown(document.activeElement, {key:"Escape"})`);
    }
  });

  test("管理器行为：共享菜单立即打开、120ms 淡出后卸载", async t => {
    const cdp = await openManager(t);
    const metrics = await cdp.eval(`(() => {
      manager.openMenu();
      const menu = document.querySelector(".elves-menu-popup.manager-fixture-menu:not([data-ending-style])");
      const style = getComputedStyle(menu);
      const opened = [Number(style.opacity), style.transitionProperty, menu.getAnimations().length];
      manager.closeMenu();
      const animations = menu.getAnimations();
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = 45;
      }
      const middle = Number(style.opacity);
      const durations = style.transitionDuration.split(",").map(item => item.trim());
      for (const animation of animations) animation.play();
      return {opened, durations, animationCount: animations.length, middle};
    })()`);
    assert.deepEqual(metrics.opened, [1, "none", 0]);
    assert.ok(metrics.animationCount > 0, "关闭菜单应启动淡出过渡动画");
    assert.equal(
      metrics.durations.every(duration => duration === "0.12s"),
      true,
      `退场过渡时长应统一为 0.12s：${JSON.stringify(metrics.durations)}`,
    );
    assert.ok(metrics.middle > 0 && metrics.middle < 1, `淡出中段应半透明：${metrics.middle}`);
    await waitForCondition(cdp, `!document.querySelector(".elves-menu-popup.manager-fixture-menu")`);
  });

  test("管理器行为：直连 @elves/ui 按钮变体（含 danger-soft）与 360px～760px 窄屏收缩对齐基线", async t => {
    const cdp = await openManager(t, "relay");
    await cdp.eval(`manager.load("r1")`);
    await cdp.eval(`manager.mountButtonVariantsPreview()`);

    for (const theme of ["dark", "light"]) {
      if (!(await cdp.eval(`document.documentElement.classList.contains("${theme}")`))) {
        await cdp.eval(`manager.fireEvent.click(manager.button(/^切换到.*主题$/))`);
      }
      const report = await cdp.eval(`(() => {
        const probe = document.createElement("span");
        probe.style.border = "1px solid color-mix(in srgb, var(--danger) 45%, transparent)";
        probe.style.background = "color-mix(in srgb, var(--danger) 12%, transparent)";
        probe.style.color = "var(--danger)";
        document.body.append(probe);
        const expected = getComputedStyle(probe);
        const expectedTokens = {
          bg: expected.backgroundColor,
          border: expected.borderTopColor,
          color: expected.color,
        };
        probe.remove();

        const read = (testId) => {
          const el = document.querySelector('[data-testid="' + testId + '"]');
          const cs = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          const svg = el.querySelector("svg");
          const svgRect = svg ? svg.getBoundingClientRect() : null;
          return {
            variant: el.dataset.variant,
            bg: cs.backgroundColor,
            border: cs.borderTopColor,
            color: cs.color,
            opacity: Number(cs.opacity),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            svgWidth: svgRect ? Math.round(svgRect.width) : null,
            svgHeight: svgRect ? Math.round(svgRect.height) : null,
          };
        };

        return {
          expectedTokens,
          dangerSoft: read("variant-danger-soft"),
          dangerSoftDisabled: read("variant-danger-soft-disabled"),
          primary: read("variant-primary"),
          secondary: read("variant-secondary"),
          ghost: read("variant-ghost"),
          iconSm: read("variant-icon-sm"),
          iconMd: read("variant-icon-md"),
        };
      })()`);

      assert.equal(report.dangerSoft.variant, "danger-soft", `${theme} 主题下 data-variant 必须为 danger-soft`);
      assert.equal(report.dangerSoft.bg, report.expectedTokens.bg, `${theme} 主题下 danger-soft 背景色必须为 12% danger 混色`);
      assert.equal(report.dangerSoft.border, report.expectedTokens.border, `${theme} 主题下 danger-soft 边框色必须为 45% danger 混色`);
      assert.equal(report.dangerSoft.color, report.expectedTokens.color, `${theme} 主题下 danger-soft 文字色必须为 --danger`);
      assert.notEqual(report.dangerSoft.bg, report.secondary.bg, `${theme} 主题下 danger-soft 绝不得退化为 secondary 底色`);

      assert.equal(report.dangerSoftDisabled.variant, "danger-soft");
      assert.equal(report.dangerSoftDisabled.bg, report.expectedTokens.bg);
      assert.equal(report.dangerSoftDisabled.opacity, 0.45);

      assert.equal(report.primary.variant, "primary");
      assert.equal(report.primary.height, 36);
      assert.ok(report.primary.width >= 54, `md 按钮最小宽 >= 54px：${report.primary.width}`);
      assert.equal(report.secondary.variant, "secondary");
      assert.equal(report.secondary.height, 32);
      assert.ok(report.secondary.width >= 48, `sm 按钮最小宽 >= 48px：${report.secondary.width}`);
      assert.equal(report.ghost.variant, "ghost");
      assert.equal(report.iconSm.width, 32);
      assert.equal(report.iconSm.height, 32);
      assert.equal(report.iconSm.svgWidth, 16);
      assert.equal(report.iconSm.svgHeight, 16);
      assert.equal(report.iconMd.width, 36);
      assert.equal(report.iconMd.height, 36);
      assert.equal(report.iconMd.svgWidth, 16);
      assert.equal(report.iconMd.svgHeight, 16);
    }

    await cdp.eval(`manager.fireEvent.click(document.querySelector('[data-testid="variant-danger-soft"]'))`);
    assert.equal(await cdp.eval("window.manager.dangerSoftClicks"), 1, "danger-soft 按钮点击回调应正常执行");

    // 校验 360px～760px 连续线性收缩令牌（1200px 桌面态 vs 390px 窄屏态）
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
    const desktopPad = await cdp.eval(`parseFloat(getComputedStyle(document.querySelector('[data-testid="variant-primary"]')).paddingLeft)`);
    assert.equal(desktopPad, 10, "桌面端按钮水平内边距应为 10px");

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
    const narrowPad = await cdp.eval(`parseFloat(getComputedStyle(document.querySelector('[data-testid="variant-primary"]')).paddingLeft)`);
    assert.ok(narrowPad > 5 && narrowPad < 6, `390px 视口按钮水平内边距应按连续公式收缩至约 5.375px，实测：${narrowPad}`);
  });

  test("管理器行为：三页核心交互（渠道管理、本地代理、上下文压缩）直连 @elves/ui 完整工作", async t => {
    const cdp = await openManager(t, "relay");
    await cdp.eval(`manager.setMockData({
      proxyStatus: {
        status: "ok",
        message: "运行正常",
        enabled: true,
        startupEnabled: true,
        listening: true,
        host: "127.0.0.1",
        port: 45221,
        lanListening: false,
        lanAddresses: [],
        activeTargetType: "single",
        activeRelayId: "relay-1",
        activeRelayName: "主中转",
        aggregateRelayName: null,
        upstreamBaseUrl: "https://relay.example.com/v1",
        logPath: "C:/elves/proxy.log",
        latestRequestAtMs: 1734000000000,
        recentCount: 2,
      },
      proxyLogs: [
        {
          id: "log-1",
          state: "completed",
          transport: "http",
          timestampMs: 1734000000000,
          method: "POST",
          path: "/v1/responses",
          model: "gpt-5.4",
          reasoningEffort: "high",
          reasoningTokens: 1200,
          outputTokens: 600,
          relayName: "主中转",
          inboundProtocol: "responses",
          outboundProtocol: "responses",
          passthrough: true,
          upstreamTransport: "ws_delta",
          statusCode: 200,
          outcome: "succeeded",
          firstTokenMs: 320,
          durationMs: 1500,
          stream: true,
          requestBytes: 1024,
          responseBytes: 2048,
          responseTruncated: false,
          layeredCompactionTriggered: true,
          independentCompactionModel: "gpt-5.4-mini",
        },
        {
          id: "log-2",
          state: "completed",
          transport: "http",
          timestampMs: 1734000010000,
          method: "POST",
          path: "/v1/messages",
          model: "claude-sonnet-4-6",
          reasoningEffort: "low",
          reasoningTokens: 0,
          outputTokens: 200,
          relayName: "主中转",
          inboundProtocol: "anthropic",
          outboundProtocol: "anthropic",
          passthrough: true,
          upstreamTransport: "http",
          statusCode: 200,
          outcome: "succeeded",
          firstTokenMs: 180,
          durationMs: 800,
          stream: false,
          requestBytes: 512,
          responseBytes: 1024,
          responseTruncated: false,
        },
      ],
      logDetails: {
        "log-1": {
          id: "log-1",
          state: "completed",
          transport: "http",
          timestampMs: 1734000000000,
          method: "POST",
          path: "/v1/responses",
          endpoint: "https://relay.example.com/v1/responses",
          model: "gpt-5.4",
          reasoningEffort: "high",
          reasoningTokens: 1200,
          outputTokens: 600,
          relayName: "主中转",
          inboundProtocol: "responses",
          outboundProtocol: "responses",
          passthrough: true,
          upstreamTransport: "ws_delta",
          statusCode: 200,
          outcome: "succeeded",
          firstTokenMs: 320,
          durationMs: 1500,
          stream: true,
          requestBytes: 1024,
          responseBytes: 2048,
          responseTruncated: false,
          layeredCompactionTriggered: true,
          requestBody: JSON.stringify({ model: "gpt-5.4", input: "hello" }),
          responseBody: JSON.stringify({ id: "resp_1", status: "completed", output_text: "world" }),
          layeredCompactionBeforeResponseBody: JSON.stringify({ summary: "压缩前摘要内容" }),
        },
      },
      activeRelayModels: ["gpt-5.4-mini", "claude-haiku-4-5"],
      activeRouteName: "主中转",
      probeProtocols: [
        { protocol: "responses", supported: true, baseUrl: "https://relay.example.com/v1", latencyMs: 120, statusCode: 200, message: "OK" },
        { protocol: "anthropic", supported: false, baseUrl: "https://relay.example.com", latencyMs: 210, statusCode: 404, message: "Not Found" },
      ],
      defaultPrompt: "默认上下文压缩交接提示词全文",
    })`);
    await cdp.eval(`manager.load("r1")`);

    // 1. 校验三页导航结构（绝不引入远程会话或会话管理页）
    const navLabels = await cdp.eval(`Array.from(document.querySelectorAll("nav.nav .nav-item .nav-label")).map(el => el.textContent.trim())`);
    assert.deepEqual(navLabels, ["渠道管理", "本地代理", "上下文压缩"]);

    // 2. 渠道管理：新建渠道 -> API Key 显隐 -> 四协议探测 -> 保存 -> 切换启用 -> 删除确认
    await cdp.eval(`manager.fireEvent.click(manager.button("新建上游渠道"))`);
    await cdp.eval(`manager.fireEvent.change(document.getElementById("gw-channel-name"), { target: { value: "主中转" } })`);
    await cdp.eval(`manager.fireEvent.change(document.getElementById("gw-channel-url"), { target: { value: "https://relay.example.com/v1" } })`);
    await cdp.eval(`manager.fireEvent.change(document.getElementById("gw-channel-key"), { target: { value: "sk-test-123" } })`);
    assert.equal(await cdp.eval(`document.getElementById("gw-channel-key").type`), "password");
    await cdp.eval(`manager.fireEvent.click(manager.button("显示 API Key"))`);
    assert.equal(await cdp.eval(`document.getElementById("gw-channel-key").type`), "text");
    await cdp.eval(`manager.fireEvent.click(manager.button("探测协议"))`);
    await waitForCondition(cdp, `document.body.textContent.includes("四协议探测完成")`);
    await cdp.eval(`manager.fireEvent.click(manager.button("保存渠道"))`);
    await waitForCondition(cdp, "manager.writes.length === 1");
    assert.equal(await cdp.eval(`manager.writes[0].args.settings.relayProfiles[0].name`), "主中转");
    await cdp.eval(`manager.reply(0, "r2")`);
    await waitForCondition(cdp, `document.body.textContent.includes("上游渠道池（1）")`);

    // 删除渠道走 @elves/ui ConfirmDialog（危险态）
    await cdp.eval(`manager.fireEvent.click(manager.button("删除渠道 主中转"))`);
    await waitForCondition(cdp, `Boolean(manager.screen.queryByRole("dialog"))`);
    const dangerConfirmBtn = await cdp.eval(`manager.button("删除渠道").dataset.variant`);
    assert.equal(dangerConfirmBtn, "danger", "危险确认弹窗主按钮应为 danger 实心红");
    await cdp.eval(`manager.fireEvent.click(manager.button("取消"))`);
    await waitForCondition(cdp, `!manager.screen.queryByRole("dialog")`);

    // 3. 本地代理页：三开关 + 模型筛选 Select 与高推理按钮 32px 等高 + 日志详情弹窗 + Segmented 32px 等高 + 清空确认
    await cdp.eval(`manager.fireEvent.click(manager.button("本地代理"))`);
    await waitForCondition(cdp, `document.body.textContent.includes("请求日志（2）")`);
    const filterAlignment = await cdp.eval(`(() => {
      const sel = document.getElementById("proxy-log-model-filter").getBoundingClientRect();
      const ratio = document.querySelector(".proxy-iq-ratio-item").getBoundingClientRect();
      return { selH: Math.round(sel.height), ratioH: Math.round(ratio.height), sameRow: Math.abs(sel.top - ratio.top) <= 1 };
    })()`);
    assert.deepEqual(filterAlignment, { selH: 32, ratioH: 32, sameRow: true }, "模型筛选与高推理按钮必须同行 32px 等高对齐");

    // 展开模型筛选 Select 并选择 gpt-5.4
    await cdp.eval(`manager.fireEvent.click(document.getElementById("proxy-log-model-filter"))`);
    await waitForCondition(cdp, `Boolean(document.querySelector('[role="listbox"]'))`);
    await cdp.eval(`manager.fireEvent.click(Array.from(document.querySelectorAll('[role="option"]')).find(el => el.textContent.includes("gpt-5.4")))`);
    await waitForCondition(cdp, `document.body.textContent.includes("请求日志（1）")`);

    // 打开请求详情弹窗，核对 Segmented 与复制按钮 32px 等高并切换分段
    await cdp.eval(`manager.fireEvent.click(manager.button("查看"))`);
    await waitForCondition(cdp, `Boolean(document.getElementById("proxy-log-detail-title"))`);
    const detailAlignment = await cdp.eval(`(() => {
      const seg = document.querySelector('.proxy-detail-pane-actions [role="tablist"]').getBoundingClientRect();
      const copyBtn = manager.button("复制返回").getBoundingClientRect();
      return { segH: Math.round(seg.height), copyH: Math.round(copyBtn.height) };
    })()`);
    assert.deepEqual(detailAlignment, { segH: 32, copyH: 32 }, "请求详情分段器与复制按钮必须 32px 等高");
    await cdp.eval(`manager.fireEvent.click(manager.screen.getByRole("tab", { name: "压缩前摘要" }))`);
    await waitForCondition(cdp, `document.body.textContent.includes("压缩前摘要内容")`);
    await cdp.eval(`manager.fireEvent.keyDown(document.activeElement, { key: "Escape" })`);
    await waitForCondition(cdp, `!document.getElementById("proxy-log-detail-title")`);

    // 清空日志走危险确认弹窗
    await cdp.eval(`manager.fireEvent.click(manager.button("清空日志"))`);
    await waitForCondition(cdp, `Boolean(manager.screen.queryByRole("dialog"))`);
    await cdp.eval(
      `manager.fireEvent.click(Array.from(document.querySelectorAll('[role="dialog"] button')).find(btn => btn.textContent.trim() === "清空日志"))`,
    );
    await waitForCondition(cdp, `document.body.textContent.includes("暂无代理请求日志")`);

    // 4. 上下文压缩页：总开关 + 保留目标 UnitInput + 独立压缩模型 Segmented/Select + 默认提示词 ContainerDialog
    await cdp.eval(`manager.fireEvent.click(manager.button("上下文压缩"))`);
    await waitForCondition(cdp, `Boolean(manager.prompt())`);
    await cdp.eval(`manager.fireEvent.click(manager.toggle("启用本地上下文压缩"))`);
    await waitForCondition(cdp, "manager.writes.length === 2");
    await cdp.eval(`manager.reply(1, "r3")`);

    await cdp.eval(`manager.fireEvent.click(manager.toggle("保留最近一轮原始记录"))`);
    await waitForCondition(cdp, "manager.writes.length === 3");
    await cdp.eval(`manager.reply(2, "r4")`);

    // UnitInput 非法值校验
    await cdp.eval(`(() => {
      const input = manager.screen.getByRole("textbox", { name: "保留最近一轮目标 token 数" });
      manager.fireEvent.change(input, { target: { value: "500" } });
      manager.fireEvent.blur(input);
    })()`);
    await waitForCondition(cdp, `Boolean(document.getElementById("compaction-retain-tokens-error"))`);
    await cdp.eval(`(() => {
      const input = manager.screen.getByRole("textbox", { name: "保留最近一轮目标 token 数" });
      manager.fireEvent.change(input, { target: { value: "32000" } });
      manager.fireEvent.blur(input);
    })()`);
    await waitForCondition(cdp, "manager.writes.length === 4");
    assert.equal(await cdp.eval(`manager.writes[3].args.settings.layeredCompactionRetainTokens`), 32000);
    await cdp.eval(`manager.reply(3, "r5")`);

    // 开启独立压缩模型并测试 Segmented + Select
    await cdp.eval(`manager.fireEvent.click(manager.toggle("使用独立压缩模型"))`);
    await waitForCondition(cdp, "manager.writes.length === 5");
    await cdp.eval(`manager.reply(4, "r6")`);
    await waitForCondition(cdp, `Boolean(manager.screen.queryByRole("tab", { name: "默认使用" }))`);
    await cdp.eval(`manager.fireEvent.click(manager.screen.getByRole("tab", { name: "默认使用" }))`);
    await waitForCondition(cdp, "manager.writes.length === 6");
    assert.equal(await cdp.eval(`manager.writes[5].args.settings.layeredCompactionModelUsage`), "default");
    await cdp.eval(`manager.reply(5, "r7")`);

    // 查看默认提示词弹窗并载入到编辑器
    await cdp.eval(`manager.fireEvent.click(manager.button("查看默认提示词"))`);
    await waitForCondition(cdp, `Boolean(manager.screen.queryByRole("dialog"))`);
    await cdp.eval(`manager.fireEvent.click(manager.button("载入到编辑器作为起点"))`);
    await waitForCondition(cdp, `!manager.screen.queryByRole("dialog")`);
    assert.equal(await cdp.eval(`manager.prompt().value`), "默认上下文压缩交接提示词全文");
  });
});
