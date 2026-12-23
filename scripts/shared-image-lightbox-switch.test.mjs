// 真实无头 Chromium 端到端回归：SharedImageLightbox 多图左右平滑切换
// 覆盖：
// 1. 首开未加载慢图保持 .media-preview-loading 并在超延迟后显示加载指示，就绪后聚焦关闭按钮；
// 2. 切到未加载慢图时 <dialog> 不关闭重开、不重播整窗淡入动画、保留上一张画面与常驻操作按钮，仅超延迟才显示深色毛玻璃加载胶囊；
// 3. 切回同会话已加载图片时（即使响应为 Cache-Control: private, no-store）直接显示、零重请求、零加载指示、零闪烁；
// 4. 快图（< loadDelayMs）全程不闪现加载指示；快速连切竞态下迟到的慢图不得覆盖当前目标；
// 5. 失败图清空旧画面并展示错误提示且不污染已加载缓存，切回已加载图仍立即可用；
// 6. 切换后点空白关闭按当前激活图片像素区域判定，关闭后归还焦点给触发按钮；PC 与手机及浅/深主题均通过。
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

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const WORKSPACE_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");

const VIRTUAL_ENTRY_ID = "\0virtual:shared-image-lightbox-switch-entry.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@/styles/workspace-app.css";
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@elves/ui";
import { SharedImageLightbox } from "@/workspace/media/SharedImageLightbox";

const ITEMS = [
  { url: "/api/workspace/media/img-a", alt: "图片 A" },
  { url: "/api/workspace/media/img-b", alt: "图片 B" },
  { url: "/api/workspace/media/img-fast", alt: "快图 C" },
  { url: "/api/workspace/media/img-slow", alt: "慢图 D" },
  { url: "/api/workspace/media/img-err", alt: "坏图 E" },
];

function FixtureApp() {
  const triggerRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [loadDelayMs, setLoadDelayMs] = useState(80);
  const [theme, setTheme] = useState("dark");

  React.useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  React.useEffect(() => {
    window.__lightboxSwitch = {
      openAt(nextIdx, delay = 80) {
        setLoadDelayMs(delay);
        setIndex(nextIdx);
        setOpen(true);
      },
      goTo(nextIdx) {
        setIndex(nextIdx);
      },
      close() {
        setOpen(false);
      },
      setTheme(nextTheme) {
        setTheme(nextTheme);
      },
      getState() {
        return { open, index };
      },
    };
    return () => {
      delete window.__lightboxSwitch;
    };
  }, [open, index]);

  const current = ITEMS[index] || ITEMS[0];
  return (
    <TooltipProvider>
      <main style={{ padding: 24 }}>
        <button ref={triggerRef} id="open-trigger" type="button" onClick={() => { setIndex(0); setOpen(true); }}>
          打开预览
        </button>
        <SharedImageLightbox
          open={open}
          onOpenChange={setOpen}
          src={current.url}
          originalSrc={current.url}
          alt={current.alt}
          loadDelayMs={loadDelayMs}
          loadTimeoutMs={5000}
          canPrev={index > 0}
          canNext={index < ITEMS.length - 1}
          onPrev={() => setIndex(prev => Math.max(0, prev - 1))}
          onNext={() => setIndex(prev => Math.min(ITEMS.length - 1, prev + 1))}
          returnFocusTo={triggerRef.current}
        />
      </main>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("stage")).render(<FixtureApp />);
`;

function buildSvgBuffer(color, width = 800, height = 500, label = "") {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="${color}"/>
    <text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" font-size="36" fill="#111">${label}</text>
  </svg>`;
  return Buffer.from(svg, "utf8");
}

async function buildFixtureRoutes() {
  const result = await build({
    configFile: false,
    root: WORKSPACE_ROOT,
    logLevel: "silent",
    plugins: [
      {
        name: "virtual-lightbox-switch-entry",
        resolveId(id) {
          if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID;
          return null;
        },
        load(id) {
          if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_CODE;
          return null;
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: [
        { find: "@", replacement: path.join(WORKSPACE_ROOT, "src") },
        { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "styles")}/$1` },
        { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "lib")}/$1` },
        { find: "@elves/ui", replacement: path.join(UI_SRC_ROOT, "index.ts") },
      ],
    },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      rolldownOptions: {
        input: VIRTUAL_ENTRY_ID,
        output: {
          format: "es",
          entryFileNames: "lightbox-fixture.js",
          assetFileNames: assetInfo => (assetInfo.names?.some(name => name.endsWith(".css")) ? "lightbox-fixture.css" : "assets/[name]-[hash][extname]"),
        },
      },
    },
  });

  const outputs = Array.isArray(result) ? result.flatMap(item => item.output) : result.output;
  const routes = Object.create(null);
  let hasCss = false;
  for (const file of outputs) {
    if (file.fileName === "lightbox-fixture.css") hasCss = true;
    const contentType = DEFAULT_HARNESS_MIME_TYPES[path.extname(file.fileName)] ?? "application/octet-stream";
    routes[`/${file.fileName}`] = { contentType, body: file.type === "chunk" ? file.code : file.source };
  }
  routes["/__lightbox-switch-fixture.html"] = {
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/style.css">
  ${hasCss ? '<link rel="stylesheet" href="/lightbox-fixture.css">' : ""}
</head>
<body style="margin:0;background:var(--bg,#111);color:var(--text,#eee);">
  <div id="stage"></div>
  <script type="module" src="/lightbox-fixture.js"></script>
</body>
</html>`,
  };
  return routes;
}

async function startFixtureServer(routes) {
  const counts = new Map();
  const mediaDefs = {
    "/api/workspace/media/img-a": { delayMs: 220, status: 200, body: buildSvgBuffer("#ffffff", 900, 540, "A") },
    "/api/workspace/media/img-b": { delayMs: 280, status: 200, body: buildSvgBuffer("#e0f2fe", 640, 820, "B") },
    "/api/workspace/media/img-fast": { delayMs: 20, status: 200, body: buildSvgBuffer("#dcfce7", 720, 480, "FAST") },
    "/api/workspace/media/img-slow": { delayMs: 420, status: 200, body: buildSvgBuffer("#fef3c7", 800, 520, "SLOW") },
    "/api/workspace/media/img-err": { delayMs: 60, status: 404, body: Buffer.from("not found", "utf8") },
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const media = mediaDefs[urlPath];
    if (media) {
      counts.set(urlPath, (counts.get(urlPath) ?? 0) + 1);
      await new Promise(resolve => setTimeout(resolve, media.delayMs));
      if (media.status !== 200) {
        res.writeHead(media.status, { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" });
        res.end(media.body);
        return;
      }
      res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "private, no-store" });
      res.end(media.body);
      return;
    }
    const entry = routes[urlPath];
    if (entry) {
      res.writeHead(200, { "content-type": entry.contentType });
      res.end(entry.body);
      return;
    }
    await serveHarnessStaticAsset(res, urlPath, { assetRoot: HARNESS_ROOT });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getCount: urlPath => counts.get(urlPath) ?? 0,
    resetCounts: () => counts.clear(),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test("SharedImageLightbox 多图左右切换：保活不闪烁、已加载零请求直显、未加载才显示加载态、竞态与关闭回焦", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }

  const routes = await buildFixtureRoutes();
  const server = await startFixtureServer(routes);
  let browser = null;
  let cdp = null;

  try {
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-lightbox-switch-",
      windowSize: "1280,860",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `${server.baseUrl}/__lightbox-switch-fixture.html` });
    await waitForPageCondition(cdp, `Boolean(window.__lightboxSwitch && document.getElementById("open-trigger"))`, { timeoutMs: 10000 });

    // 1. 首开慢图 A：进入 .media-preview-loading，超 80ms 后显示加载指示，就绪后聚焦关闭按钮
    await cdp.eval(`(() => { document.getElementById("open-trigger").focus(); window.__lightboxSwitch.openAt(0, 80); })()`);
    await waitForPageCondition(cdp, `Boolean(document.getElementById("image-preview-dialog"))`, { timeoutMs: 3000 });
    const initialLoading = await cdp.eval(`document.getElementById("image-preview-dialog").classList.contains("media-preview-loading")`);
    assert.equal(initialLoading, true, "首开未加载图片应保持 .media-preview-loading 隐藏整窗壳");

    await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-image-preview-loading="true"]'))`, { timeoutMs: 2000 });
    await waitForPageCondition(
      cdp,
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") === "/api/workspace/media/img-a"`,
      { timeoutMs: 3000 },
    );
    await new Promise(r => setTimeout(r, 40));
    const afterOpen = await cdp.eval(`(() => {
      const dlg = document.getElementById("image-preview-dialog");
      window.__dlgStats = { closes: 0, anims: 0, animNames: [] };
      dlg.addEventListener("close", () => { window.__dlgStats.closes += 1; });
      dlg.addEventListener("animationstart", event => {
        if (event.target === dlg || event.animationName === "image-preview-appear") {
          window.__dlgStats.anims += 1;
          window.__dlgStats.animNames.push(event.animationName);
        }
      });
      const closeBtn = dlg.querySelector('[data-role="media-lightbox-close"]');
      const cr = closeBtn.getBoundingClientRect();
      return {
        focusedClose: document.activeElement === closeBtn,
        closeTopRight: { x: cr.x, y: cr.y, w: cr.width, h: cr.height },
      };
    })()`);
    assert.equal(afterOpen.focusedClose, true, "首开退出 loading 后初始焦点应落到关闭按钮");

    // 2. 点击「下一张图片」切到未加载慢图 B：保持弹窗开启、保留旧图 A、超 80ms 才出现深色毛玻璃加载胶囊、不抢回焦点
    await cdp.eval(`(() => {
      const nextBtn = document.querySelector('button[aria-label="下一张图片"]');
      nextBtn.focus();
      nextBtn.click();
    })()`);
    const duringSwitchImmediate = await cdp.eval(`(() => {
      const dlg = document.getElementById("image-preview-dialog");
      const activeImg = dlg.querySelector('img[data-active-preview="true"]');
      const closeBtn = dlg.querySelector('[data-role="media-lightbox-close"]');
      return {
        open: dlg.open,
        hasLoadingHideClass: dlg.classList.contains("media-preview-loading"),
        activeSrc: activeImg?.getAttribute("data-original-src") || "",
        closeVisible: getComputedStyle(closeBtn).visibility === "visible",
        hasSpinnerImmediately: Boolean(document.querySelector('[data-image-preview-loading="true"]')),
      };
    })()`);
    assert.equal(duringSwitchImmediate.open, true, "切图时 <dialog> 必须保持开启");
    assert.equal(duringSwitchImmediate.hasLoadingHideClass, false, "切图期间不得重新添加 .media-preview-loading 隐藏整窗");
    assert.equal(duringSwitchImmediate.activeSrc, "/api/workspace/media/img-a", "切到未加载图 B 时须保留上一张图 A 防闪黑");
    assert.equal(duringSwitchImmediate.closeVisible, true, "切图期间关闭按钮必须保持可见");
    assert.equal(duringSwitchImmediate.hasSpinnerImmediately, false, "切换瞬间未超过 loadDelayMs 不应立刻闪出加载提示");

    await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-image-preview-loading="true"]'))`, { timeoutMs: 1500 });
    const pillStyle = await cdp.eval(`(() => {
      const wrap = document.querySelector('[data-image-preview-loading="true"]');
      const label = wrap?.querySelector('.media-preview-loading-label');
      return {
        zIndex: wrap ? getComputedStyle(wrap).zIndex : "",
        bg: label ? getComputedStyle(label).backgroundColor : "",
        borderRadius: label ? getComputedStyle(label).borderRadius : "",
      };
    })()`);
    assert.equal(pillStyle.zIndex, "4", "切图加载指示应位于关闭/箭头按钮之上（z-index: 4）");
    assert.match(pillStyle.bg, /rgba?\(0,\s*0,\s*0/, "切图加载提示应使用深色半透明胶囊底保证在浅色图上可读");

    await waitForPageCondition(
      cdp,
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") === "/api/workspace/media/img-b"`,
      { timeoutMs: 3000 },
    );
    await new Promise(r => setTimeout(r, 40));
    const afterSwitchB = await cdp.eval(`(() => {
      const cr = document.querySelector('[data-role="media-lightbox-close"]').getBoundingClientRect();
      return {
        stats: window.__dlgStats,
        hasLoading: Boolean(document.querySelector('[data-image-preview-loading="true"]')),
        focusLabel: document.activeElement?.getAttribute("aria-label") || "",
        closeRect: { x: cr.x, y: cr.y, w: cr.width, h: cr.height },
      };
    })()`);
    assert.equal(afterSwitchB.stats.closes, 0, "切图期间不得触发 dialog close 事件");
    assert.equal(afterSwitchB.stats.anims, 0, "切图期间不得重播整窗淡入动画");
    assert.equal(afterSwitchB.hasLoading, false, "图片 B 就绪后加载胶囊必须移除");
    assert.equal(afterSwitchB.focusLabel, "下一张图片", "切图完成后不得把焦点从下一张按钮抢回关闭按钮");
    assert.equal(Math.round(afterSwitchB.closeRect.x), Math.round(afterOpen.closeTopRight.x), "切图前后关闭按钮位置不得偏移");

    // 3. 切回已加载图 A（服务端返回 no-store）：零重请求、零加载提示、直接显示
    const countABefore = server.getCount("/api/workspace/media/img-a");
    assert.equal(countABefore, 1, "首次打开应仅请求 1 次 img-a");
    const backCheck = await cdp.eval(`(async () => {
      let loadingSeen = false;
      const obs = new MutationObserver(() => {
        if (document.querySelector('[data-image-preview-loading="true"]')) loadingSeen = true;
      });
      obs.observe(document.getElementById("image-preview-dialog"), { childList: true, subtree: true });
      document.querySelector('button[aria-label="上一张图片"]').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const active = document.querySelector('#image-preview-dialog img[data-active-preview="true"]');
      const immediateSrc = active?.getAttribute("data-original-src") || "";
      const immediateNw = active?.naturalWidth || 0;
      await new Promise(r => setTimeout(r, 120));
      obs.disconnect();
      return { immediateSrc, immediateNw, loadingSeen, stats: window.__dlgStats };
    })()`);
    assert.equal(backCheck.immediateSrc, "/api/workspace/media/img-a", "切回已加载图 A 应立即显示 A");
    assert.ok(backCheck.immediateNw > 0, "切回已加载图 A 时 naturalWidth 应大于 0");
    assert.equal(backCheck.loadingSeen, false, "切回已加载图 A 不得出现加载指示");
    assert.equal(server.getCount("/api/workspace/media/img-a"), 1, "即使服务端返回 no-store，同会话切回已加载图 A 也不得重发请求");
    assert.equal(backCheck.stats.closes, 0);
    assert.equal(backCheck.stats.anims, 0);

    // 4. 切到快图 C（20ms < 80ms）：全程不闪现加载指示
    const fastCheck = await cdp.eval(`(async () => {
      let loadingSeen = false;
      const obs = new MutationObserver(() => {
        if (document.querySelector('[data-image-preview-loading="true"]')) loadingSeen = true;
      });
      obs.observe(document.getElementById("image-preview-dialog"), { childList: true, subtree: true });
      window.__lightboxSwitch.goTo(2);
      await new Promise(r => setTimeout(r, 180));
      obs.disconnect();
      const active = document.querySelector('#image-preview-dialog img[data-active-preview="true"]');
      return { loadingSeen, src: active?.getAttribute("data-original-src") || "" };
    })()`);
    assert.equal(fastCheck.src, "/api/workspace/media/img-fast");
    assert.equal(fastCheck.loadingSeen, false, "快图在 loadDelayMs 内完成时不得闪现加载提示");

    // 5. 竞态：切到超慢图 D 后 50ms 立即切回 A，等待 D 返回后仍须停留在 A
    await cdp.eval(`(async () => {
      window.__lightboxSwitch.goTo(3);
      await new Promise(r => setTimeout(r, 50));
      window.__lightboxSwitch.goTo(0);
    })()`);
    await new Promise(r => setTimeout(r, 550));
    const afterRace = await cdp.eval(
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") || ""`,
    );
    assert.equal(afterRace, "/api/workspace/media/img-a", "迟到的慢图 D 不得覆盖当前目标图 A");

    // 6. 失败图 E：清空旧图显示错误提示，不污染缓存，切回 A 立即可用，切回 E 会重试
    const errCountBefore = server.getCount("/api/workspace/media/img-err");
    await cdp.eval(`window.__lightboxSwitch.goTo(4)`);
    await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-image-preview-error="true"]'))`, { timeoutMs: 2500 });
    const errState = await cdp.eval(`(() => ({
      activeCount: document.querySelectorAll('#image-preview-dialog img[data-active-preview="true"]').length,
      errorText: document.querySelector('[data-image-preview-error="true"]')?.textContent || "",
    }))()`);
    assert.equal(errState.activeCount, 0, "切到失败图时必须隐藏旧画面以免误导");
    assert.match(errState.errorText, /图片不可用/);
    await cdp.eval(`window.__lightboxSwitch.goTo(0)`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") === "/api/workspace/media/img-a"`,
      { timeoutMs: 1000 },
    );
    assert.equal(server.getCount("/api/workspace/media/img-a"), 1, "失败后切回已加载图 A 仍不得重发请求");
    await cdp.eval(`window.__lightboxSwitch.goTo(4)`);
    await waitForPageCondition(cdp, `Boolean(document.querySelector('[data-image-preview-error="true"]'))`, { timeoutMs: 2500 });
    assert.equal(server.getCount("/api/workspace/media/img-err"), errCountBefore + 2, "失败图不应进入已加载缓存，切回时须重新请求");

    // 7. 切到已加载图 B 后检验点图片不关闭、点空白关闭并归还触发器焦点，同时校验手机视口 + 浅色主题
    await cdp.eval(`window.__lightboxSwitch.goTo(1)`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") === "/api/workspace/media/img-b"`,
      { timeoutMs: 1000 },
    );
    const clickImgResult = await cdp.eval(`(() => {
      const dlg = document.getElementById("image-preview-dialog");
      const img = dlg.querySelector('img[data-active-preview="true"]');
      const r = img.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      img.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
      img.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
      img.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
      return { stillOpen: dlg.open };
    })()`);
    assert.equal(clickImgResult.stillOpen, true, "切图后点击当前激活图片内部不得误关灯箱");

    const clickBackdropResult = await cdp.eval(`(async () => {
      const dlg = document.getElementById("image-preview-dialog");
      dlg.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 2, clientX: 8, clientY: 8 }));
      dlg.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 2, clientX: 8, clientY: 8 }));
      dlg.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, clientX: 8, clientY: 8 }));
      await new Promise(r => setTimeout(r, 80));
      return {
        closed: !document.getElementById("image-preview-dialog"),
        bodyModalOpen: document.body.classList.contains("modal-open"),
        focusedTrigger: document.activeElement?.id === "open-trigger",
      };
    })()`);
    assert.equal(clickBackdropResult.closed, true, "切图后点击空白遮罩必须关闭灯箱");
    assert.equal(clickBackdropResult.bodyModalOpen, false, "关闭灯箱后应移除 body.modal-open");
    assert.equal(clickBackdropResult.focusedTrigger, true, "关闭灯箱后应归还触发器焦点");

    // 8. 手机 390×844 + 浅色主题下验证切换不关闭重开、无动画重播
    server.resetCounts();
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.eval(`window.__lightboxSwitch.setTheme("light"); window.__lightboxSwitch.openAt(0, 80);`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") === "/api/workspace/media/img-a"`,
      { timeoutMs: 3000 },
    );
    await cdp.eval(`(() => {
      const dlg = document.getElementById("image-preview-dialog");
      window.__mobileStats = { closes: 0, anims: 0, animNames: [] };
      dlg.addEventListener("close", () => { window.__mobileStats.closes += 1; });
      dlg.addEventListener("animationstart", event => {
        if (event.target === dlg || event.animationName === "image-preview-appear") {
          window.__mobileStats.anims += 1;
          window.__mobileStats.animNames.push(event.animationName);
        }
      });
      window.__lightboxSwitch.goTo(1);
    })()`);
    await waitForPageCondition(
      cdp,
      `document.querySelector('#image-preview-dialog img[data-active-preview="true"]')?.getAttribute("data-original-src") === "/api/workspace/media/img-b"`,
      { timeoutMs: 3000 },
    );
    const mobileStats = await cdp.eval(`window.__mobileStats`);
    assert.equal(mobileStats.closes, 0, "手机端浅色主题切图不得关闭重开 dialog");
    assert.equal(mobileStats.anims, 0, "手机端浅色主题切图不得重播整窗淡入动画");

    // 9. 手机端模拟 Android 沉浸式安全区后，居中弹窗关闭按钮不得叠加 --safe-area-top/--safe-area-right，始终贴预览可视区右上角内侧 4px
    const mobileCloseCheck = await cdp.eval(`(() => {
      document.documentElement.style.setProperty("--safe-area-top", "38px");
      document.documentElement.style.setProperty("--safe-area-right", "12px");
      const panel = document.querySelector("#image-preview-dialog .image-preview-panel");
      const closeBtn = document.querySelector('#image-preview-dialog [data-role="media-lightbox-close"]');
      const cs = getComputedStyle(closeBtn);
      const pcs = getComputedStyle(panel);
      const pr = panel.getBoundingClientRect();
      const cr = closeBtn.getBoundingClientRect();
      document.documentElement.style.removeProperty("--safe-area-top");
      document.documentElement.style.removeProperty("--safe-area-right");
      return {
        top: cs.top,
        right: cs.right,
        offsetFromPanelTop: Math.round(cr.top - pr.top),
        offsetFromPanelRight: Math.round(pr.right - cr.right),
        panelPadTop: pcs.paddingTop,
        panelPadRight: pcs.paddingRight,
      };
    })()`);
    assert.equal(mobileCloseCheck.top, "10px", "手机端关闭按钮 top 应为 10px，不得叠加 --safe-area-top");
    assert.equal(mobileCloseCheck.right, "12px", "手机端关闭按钮 right 应为 12px，不得叠加 --safe-area-right");
    assert.equal(mobileCloseCheck.offsetFromPanelTop, 10, "手机端关闭按钮距 panel 顶边应为 10px（距可视区顶 4px）");
    assert.equal(mobileCloseCheck.offsetFromPanelRight, 12, "手机端关闭按钮距 panel 右边应为 12px（距可视区右 4px）");
  } finally {
    if (cdp) cdp.close();
    if (browser) await browser.close();
    await server.close();
  }
});
