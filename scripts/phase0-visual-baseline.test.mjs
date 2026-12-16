// Phase 0 视觉与严格 CSP 无头 Chromium 黄金基线测试：
// 1. 复现生产级严格 CSP（default-src 'self'; script-src 'self'; style-src 'self' ...），验证 React 19 + Base UI + Tailwind v4 Island 零 CSP 违规、零异常；
// 2. 对比加载 /app/workspace-islands.css 前后既有 Vanilla UI 控件（body / .ui-button / .ui-input / .ui-badge）计算样式，保证 0 像素回归；
// 3. 覆盖 PC（1366×768）与手机（390×844）× 浅色/深色主题，验证 @theme 变量实时跟随、DESIGN.md Button 尺寸与 1.5x 比例、PopoverMenu 10 项自动搜索及 overlay-coordinator Esc 协同。

import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { launchHeadlessBrowser, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable } from "./harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";
import "./harness-test-safety.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

// 与 crates/elves-assets/src/lib.rs 保持一致的生产 CSP 响应头（2026-12-16 D8 选项 A：放开样式内联以兼容 @pierre/diffs@1.7.3，脚本仍严格限制为 'self'）
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; " +
  "style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; " +
  "base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

const PROBE_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Elves Phase 0 Baseline</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <main id="vanilla-fixture">
    <button id="v-btn-sec" class="ui-button ui-button--secondary ui-button--md" type="button">次按钮</button>
    <button id="v-btn-pri" class="ui-button ui-button--primary ui-button--md" type="button">主按钮</button>
    <input id="v-input" class="ui-input ui-input--md" type="text" value="示例">
    <span id="v-badge" class="ui-badge ui-badge--info ui-badge--md">运行中</span>
  </main>
  <section id="island-host"></section>
  <script type="module" src="/__phase0_probe.js"></script>
</body>
</html>
`;

const PROBE_JS = `
const cspViolations = [];
const runtimeErrors = [];
document.addEventListener("securitypolicyviolation", ev => {
  cspViolations.push({
    directive: ev.violatedDirective,
    effective: ev.effectiveDirective,
    blockedURI: ev.blockedURI,
    sourceFile: ev.sourceFile,
  });
});
window.addEventListener("error", ev => runtimeErrors.push(String(ev.message || ev.error)));
window.addEventListener("unhandledrejection", ev => runtimeErrors.push(String(ev.reason)));

let islandsMod = null;

document.addEventListener("keydown", ev => {
  if (ev.key === "Escape" && !ev.isComposing && islandsMod?.workspaceStores?.closeTopReactOverlay("escape")) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }
}, true);

function ensureWorkspaceIslandsCss() {
  const existing = document.querySelector('link[data-workspace-islands-css="true"]');
  if (existing) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/app/workspace-islands.css";
    link.dataset.workspaceIslandsCss = "true";
    link.onload = () => resolve();
    link.onerror = () => reject(new Error("加载 /app/workspace-islands.css 失败"));
    document.head.append(link);
  });
}

function snapshotVanillaStyles() {
  const pick = (el, props) => {
    const cs = getComputedStyle(el);
    const out = {};
    for (const p of props) out[p] = cs.getPropertyValue(p).trim();
    return out;
  };
  const props = ["background-color", "color", "border-top-width", "border-top-style", "border-radius", "height", "padding-left", "padding-right", "font-size", "line-height"];
  return {
    body: pick(document.body, ["background-color", "color", "margin-top", "font-family"]),
    secBtn: pick(document.getElementById("v-btn-sec"), props),
    priBtn: pick(document.getElementById("v-btn-pri"), props),
    input: pick(document.getElementById("v-input"), props),
    badge: pick(document.getElementById("v-badge"), ["background-color", "color", "height", "border-radius", "font-size"]),
  };
}

let mountedHandle = null;

window.__PHASE0__ = {
  cspViolations,
  runtimeErrors,
  snapshotVanillaStyles,
  async mountProbe() {
    await ensureWorkspaceIslandsCss();
    if (!islandsMod) islandsMod = await import("/app/workspace-islands.js");
    islandsMod.workspaceStores.syncFromCoreState({ connected: true, activeRoute: "sessions" });
    const host = document.getElementById("island-host");
    mountedHandle = islandsMod.mountIsland(host, "smoke-probe", { title: "Phase 0 基线" });
    return true;
  },
  setTheme(mode) {
    document.documentElement.dataset.theme = mode;
  },
  unmountProbe() {
    mountedHandle?.unmount?.();
    mountedHandle = null;
  },
};
`;

async function startStrictCspServer() {
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const headers = { "Content-Security-Policy": STRICT_CSP, "Cache-Control": "no-store" };
    if (pathname === "/__phase0_probe.html") {
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" });
      res.end(PROBE_HTML);
      return;
    }
    if (pathname === "/__phase0_probe.js") {
      res.writeHead(200, { ...headers, "Content-Type": "application/javascript; charset=utf-8" });
      res.end(PROBE_JS);
      return;
    }
    res.setHeader("Content-Security-Policy", STRICT_CSP);
    await serveHarnessStaticAsset(res, pathname, { assetRoot });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test("Phase 0 黄金基线：严格 CSP 下 React 19 Island 零报错、零样式回归，PC/手机与浅/深主题全部达标", async () => {
  const exePath = await findHeadlessBrowserExecutable();
  assert.ok(exePath, "需要可用的无头 Chromium 执行 Phase 0 黄金基线验证");

  const server = await startStrictCspServer();
  const browser = await launchHeadlessBrowser(exePath, { prefix: "elves-phase0-", windowSize: "1366,768" });

  try {
    const viewports = [
      { label: "pc", width: 1366, height: 768, mobile: false },
      { label: "mobile", width: 390, height: 844, mobile: true },
    ];

    for (const vp of viewports) {
      const session = await browser.openIsolatedPage(vp);
      const { cdp } = session;
      try {
        await cdp.send("Page.navigate", { url: `${server.origin}/__phase0_probe.html` });
        await waitForPageCondition(cdp, "Boolean(window.__PHASE0__)");

        // 1) 记录加载工作区现代前端 CSS 前的 Vanilla UI 样式基线
        const beforeStyles = await cdp.eval("window.__PHASE0__.snapshotVanillaStyles()");

        // 2) 动态按需挂载 smoke-probe Island（注入 /app/workspace-islands.css + /app/workspace-islands.js）
        const mounted = await cdp.eval("window.__PHASE0__.mountProbe()");
        assert.equal(mounted, true, `[${vp.label}] smoke-probe Island 必须成功挂载`);
        await waitForPageCondition(cdp, "Boolean(document.querySelector('#island-host button'))");

        // 3) 校验加载工作区现代 CSS 后，既有 Vanilla UI 控件计算样式 100% 零回归
        const afterStyles = await cdp.eval("window.__PHASE0__.snapshotVanillaStyles()");
        assert.deepEqual(afterStyles, beforeStyles, `[${vp.label}] 加载 /app/workspace-islands.css 后不得改变任何既有 Vanilla UI 控件样式`);

        // 4) 校验 DESIGN.md Button 尺寸规格（md=36px，宽 >= 54px = 1.5x 高）及锁宽加载态零抖动
        const btnMetrics = await cdp.eval(`(() => {
          const primary = document.querySelector('[data-testid="smoke-btn-primary"]');
          const loadingBtn = document.querySelector('[data-testid="smoke-btn-loading"]');
          const rect = primary?.getBoundingClientRect();
          const loadRect = loadingBtn?.getBoundingClientRect();
          return rect && loadRect
            ? { width: Math.round(rect.width), height: Math.round(rect.height), loadWidthBefore: Math.round(loadRect.width) }
            : null;
        })()`);
        assert.ok(btnMetrics, `[${vp.label}] 应渲染 @elves/ui 主操作按钮`);
        assert.equal(btnMetrics.height, 36, `[${vp.label}] md 按钮外框高度必须为 36px`);
        assert.ok(btnMetrics.width >= 54, `[${vp.label}] md 按钮最小宽度必须 >= 54px（1.5x 高），实得 ${btnMetrics.width}`);

        // 切换加载态后，锁宽提交按钮宽度必须严格保持不变（DESIGN.md 第 30 / 49 条）
        await cdp.eval(`document.querySelector('[data-testid="smoke-btn-secondary"]')?.click()`);
        await waitForPageCondition(cdp, `document.querySelector('[data-testid="smoke-btn-loading"]')?.getAttribute("aria-busy") === "true"`);
        const loadWidthAfter = await cdp.eval(`Math.round(document.querySelector('[data-testid="smoke-btn-loading"]').getBoundingClientRect().width)`);
        assert.equal(loadWidthAfter, btnMetrics.loadWidthBefore, `[${vp.label}] 按钮进入 loading 后宽度不得变化`);

        // 5) 校验浅色 <-> 深色主题同步到 Zustand themeStore 与页面背景令牌
        const lightTheme = await cdp.eval(`(() => ({
          bg: getComputedStyle(document.body).backgroundColor,
          badgeText: document.querySelector('[data-testid="smoke-theme-badge"]')?.textContent || "",
          connText: document.querySelector('[data-testid="smoke-connection-badge"]')?.textContent || "",
        }))()`);
        assert.match(lightTheme.bg, /rgb\(255,\s*255,\s*255\)/, `[${vp.label}] 浅色主题背景应为白色`);
        assert.match(lightTheme.connText, /在线/, `[${vp.label}] coreStateStore.connected=true 必须实时同步至 Zustand sessionStore`);

        await cdp.eval('window.__PHASE0__.setTheme("dark")');
        await waitForPageCondition(cdp, '(document.querySelector(\'[data-testid="smoke-theme-badge"]\')?.textContent || "").includes("dark")');

        // 6) 校验 PopoverMenu 10 项触发自动搜索（MENU_SEARCH_AUTO_THRESHOLD = 9）及 Esc 协同关闭
        const menuOpened = await cdp.eval(`(() => {
          const trigger = document.querySelector('[data-testid="smoke-menu-trigger"]');
          if (!trigger) return false;
          trigger.click();
          return true;
        })()`);
        assert.equal(menuOpened, true, `[${vp.label}] 应能触发 PopoverMenu 打开`);
        await waitForPageCondition(cdp, 'Boolean(document.querySelector(".elves-menu-popup input"))');

        // 按 Esc 经 overlay-coordinator + Base UI 关闭菜单
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        await waitForPageCondition(
          cdp,
          '!document.querySelector(".elves-menu-popup") || document.querySelector(".elves-menu-popup")?.hasAttribute("data-ending-style")',
        );

        // 7) 校验严格 CSP 下 0 违规、0 运行时错误、0 未捕获异常
        const health = await cdp.eval("({ csp: window.__PHASE0__.cspViolations, errors: window.__PHASE0__.runtimeErrors })");
        assert.deepEqual(health.csp, [], `[${vp.label}] 严格 CSP 下不得出现任何安全策略违规`);
        assert.deepEqual(health.errors, [], `[${vp.label}] 不得出现运行时错误`);
        assert.deepEqual(cdp.exceptions, [], `[${vp.label}] CDP 不得捕获未处理异常`);

        // 8) 卸载 Island 并确认无异常
        await cdp.eval("window.__PHASE0__.unmountProbe()");
      } finally {
        await session.close();
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
});
