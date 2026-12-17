// HTML 安全沙盒隔离预览验收（对齐 6072e9be6 scripts/html-preview.test.mjs 全 7 个用例）：
// 针对新版 React 工作区阅读器（readerModels / readerStore / readerController / HtmlPreviewView / FileDetailView / WorkspaceReader）
// 与真实无头 Chromium 验证隔离源 URL 白名单、跨源沙盒属性、非桌面降级、>4 MiB 大 HTML 降级、403 失败重试/回源码、
// 跨标签 LRU 3 槽保活与租约撤销，以及真实浏览器隔离源 Cookie/父窗口/API/顶层导航安全边界。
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
import { DEFAULT_HARNESS_MIME_TYPES } from "./harness-browser-static-server.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");
const WORKSPACE_SRC_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace", "src");
const VALID_HEX_40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");

const {
  HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX,
  HTML_PREVIEW_MAX_KEPT_ALIVE,
  HTML_PREVIEW_SANDBOX,
  collectKeptAliveHtmlPreviewTabs,
  createReaderStore,
  isHtmlFilePath,
  isSafeHtmlPreviewUrl,
} = readerStoreMod;

const VIRTUAL_ENTRY_ID = "\0virtual:html-preview-fixture.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@elves/ui/styles/workspace.css";
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@elves/ui";
import {
  WorkspaceReader,
  createReaderStore,
  type ReaderFileContent,
  type ReaderHtmlPreviewContent,
} from "@/workspace/reader/index";
import { createReaderController } from "@/workspace/runtime/readerController";

interface FixtureControl {
  store: ReturnType<typeof createReaderStore>;
  setAllowHtmlPreview: (next: boolean) => void;
  setPreviewResponder: (fn: (path: string, seq: number) => Promise<ReaderHtmlPreviewContent>) => void;
  setFileResponder: (fn: (path: string, ctx?: { window?: unknown }) => Promise<ReaderFileContent>) => void;
  getRevokedLeases: () => Array<{ leaseId: string; previewUrl?: string; reason: string }>;
  getExternalOpens: () => Array<{ path: string; previewUrl?: string }>;
  getPreviewRequests: () => Array<{ path: string; scopeKey: string }>;
  getReloadCount: () => number;
}

function HtmlPreviewFixtureApp() {
  const [store] = useState(() => createReaderStore({ storage: null }));
  const [allowHtmlPreview, setAllowHtmlPreview] = useState(true);
  const [authEpoch, setAuthEpoch] = useState(1);

  const stateRef = React.useRef({
    revokedLeases: [] as Array<{ leaseId: string; previewUrl?: string; reason: string }>,
    externalOpens: [] as Array<{ path: string; previewUrl?: string }>,
    previewRequests: [] as Array<{ path: string; scopeKey: string }>,
    reloadSeq: 0,
    previewResponder: async (filePath: string, seq: number): Promise<ReaderHtmlPreviewContent> => ({
      path: filePath,
      leaseId: \`lease-\${seq}\`,
      previewUrl: \`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-\${seq}/\${filePath}\`,
      reloadSeq: seq,
    }),
    fileResponder: async (filePath: string, _ctx?: { window?: unknown }): Promise<ReaderFileContent> => ({
      path: filePath,
      text: "<!doctype html><html><body>source</body></html>",
      size: 48,
    }),
  });

  useEffect(() => {
    const api: FixtureControl & {
      setAuthEpoch: (n: number) => void;
      createReaderStore: typeof createReaderStore;
      createReaderController: typeof createReaderController;
    } = {
      store,
      createReaderStore,
      createReaderController,
      setAllowHtmlPreview,
      setAuthEpoch,
      setPreviewResponder: fn => {
        stateRef.current.previewResponder = fn;
      },
      setFileResponder: fn => {
        stateRef.current.fileResponder = fn;
      },
      getRevokedLeases: () => [...stateRef.current.revokedLeases],
      getExternalOpens: () => [...stateRef.current.externalOpens],
      getPreviewRequests: () => [...stateRef.current.previewRequests],
      getReloadCount: () => stateRef.current.reloadSeq,
    };
    (window as unknown as Record<string, unknown>).__htmlPreviewFixture = api;
  }, [store]);

  return (
    <TooltipProvider>
      <div style={{ width: "100vw", height: "100vh", display: "flex" }}>
        <main style={{ flex: 1, minWidth: 240 }} />
        <WorkspaceReader
          store={store}
          authEpoch={authEpoch}
          isDesktopClient
          isMobile={false}
          allowHtmlPreview={allowHtmlPreview}
          onRevokeHtmlPreviewLease={(leaseId, previewUrl, reason) => {
            stateRef.current.revokedLeases.push({ leaseId, previewUrl, reason });
          }}
          onOpenExternalHtml={(filePath, previewUrl) => {
            stateRef.current.externalOpens.push({ path: filePath, previewUrl });
          }}
          onLoadHtmlPreview={async ctx => {
            stateRef.current.previewRequests.push({ path: ctx.path, scopeKey: ctx.scopeKey });
            stateRef.current.reloadSeq += 1;
            return await stateRef.current.previewResponder(ctx.path, stateRef.current.reloadSeq);
          }}
          onLoadFile={async ctx => {
            return await stateRef.current.fileResponder(ctx.path, ctx);
          }}
        />
      </div>
    </TooltipProvider>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<HtmlPreviewFixtureApp />);
`;

let cachedFixtureRoutesPromise = null;
async function getHtmlFixtureRoutes() {
  if (!cachedFixtureRoutesPromise) {
    cachedFixtureRoutesPromise = (async () => {
      const result = await build({
        root: REPO_ROOT,
        configFile: false,
        logLevel: "error",
        plugins: [
          {
            name: "virtual-html-preview-fixture",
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
            { find: "@", replacement: WORKSPACE_SRC_ROOT },
            { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "styles")}/$1` },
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
              entryFileNames: "fixture.js",
              assetFileNames: assetInfo => (assetInfo.names?.some(n => n.endsWith(".css")) ? "fixture.css" : "assets/[name]-[hash][extname]"),
            },
          },
        },
      });
      const outputs = Array.isArray(result) ? result.flatMap(item => item.output) : result.output;
      const routes = Object.create(null);
      let hasCss = false;
      for (const file of outputs) {
        if (file.fileName === "fixture.css") hasCss = true;
        const contentType = DEFAULT_HARNESS_MIME_TYPES[path.extname(file.fileName)] ?? "application/octet-stream";
        routes[`/${file.fileName}`] = { contentType, body: file.type === "chunk" ? file.code : file.source };
      }
      routes["/"] = {
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html><head><meta charset="utf-8">${hasCss ? '<link rel="stylesheet" href="/fixture.css">' : ""}</head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
      };
      return routes;
    })();
  }
  return cachedFixtureRoutesPromise;
}

async function withHtmlFixtureBrowser(fn) {
  const exe = await findHeadlessBrowserExecutable();
  assert.ok(exe, "必须存在可用无头浏览器以执行真实 React DOM 验收");
  const routes = await getHtmlFixtureRoutes();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const hit = routes[pathname];
    if (!hit) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": hit.contentType, "Cache-Control": "no-store" });
    res.end(hit.body);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const browser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-html-fixture-" });
  let cdp = null;
  try {
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitForPageCondition(cdp, "Boolean(window.__htmlPreviewFixture)", 10000);
    await fn({ cdp, port });
  } finally {
    try {
      cdp?.close();
    } catch {}
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

async function evalInPage(cdp, expression) {
  const wrapped = `(async () => { const p = Promise.resolve(${expression}); window.__evalPin = p; try { return await p; } finally { if (window.__evalPin === p) window.__evalPin = null; } })()`;
  const res = await cdp.send("Runtime.evaluate", { expression: wrapped, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "page evaluation failed");
  }
  return res.result?.value;
}

test("HTML 扩展名与隔离预览地址校验严格拦截非法主机和协议", () => {
  for (const okPath of ["index.html", "DOCS/PAGE.HTML", "nested/view.htm", "legacy/form.XHTML", "./sub\\demo.html"]) {
    assert.equal(isHtmlFilePath(okPath), true, `应识别为 HTML 文件: ${okPath}`);
  }
  for (const nonHtml of ["", "app.js", "style.css", "README.md", "demo.html.bak", "report.xml", "html", ".html.txt"]) {
    assert.equal(isHtmlFilePath(nonHtml), false, `不应识别为 HTML 文件: ${nonHtml}`);
  }

  const validUrl = `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/temp/demo.html`;
  assert.equal(isSafeHtmlPreviewUrl(validUrl), true);
  assert.equal(isSafeHtmlPreviewUrl(`http://elves-preview-${VALID_HEX_40.toUpperCase()}.localhost:8080/preview/abc/index.html?reload=1`), true);

  const invalidUrls = [
    // 1. 非 http 协议
    `https://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html`,
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    // 2. 非 localhost 主机
    `http://elves-preview-${VALID_HEX_40}.example.com:45223/preview/lease-1/demo.html`,
    "http://127.0.0.1:45223/preview/lease-1/demo.html",
    // 3. 非法前缀
    `http://preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html`,
    // 4. 非法十六进制长度 / 非十六进制字符
    `http://elves-preview-${VALID_HEX_40.slice(0, 39)}.localhost:45223/preview/lease-1/demo.html`,
    `http://elves-preview-${VALID_HEX_40}a.localhost:45223/preview/lease-1/demo.html`,
    `http://elves-preview-${"g".repeat(40)}.localhost:45223/preview/lease-1/demo.html`,
    // 5. 非 /preview/ 路径
    `http://elves-preview-${VALID_HEX_40}.localhost:45223/api/session`,
    `http://elves-preview-${VALID_HEX_40}.localhost:45223/index.html`,
    // 6. 带凭据 user:pass@
    `http://user:pass@elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html`,
    `http://token@elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html`,
    // 7. 缺少端口
    `http://elves-preview-${VALID_HEX_40}.localhost/preview/lease-1/demo.html`,
    // 8. 控制字符或反斜杠
    `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html\n`,
    `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1\\demo.html`,
  ];
  for (const bad of invalidUrls) {
    assert.equal(isSafeHtmlPreviewUrl(bad), false, `必须严格拦截非法隔离预览 URL: ${bad}`);
  }
  assert.equal(HTML_PREVIEW_SANDBOX, "allow-scripts");
  assert.equal(HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX, "allow-scripts allow-same-origin allow-forms");
});

test("本机桌面端 HTML 默认跨源隔离预览，统一提供预览/源码切换、刷新及租约撤销（无安全沙盒与浏览器打开按钮）", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    // 1) Controller + Store 完整协议链路（外路径透传、刷新撤旧租约、带行号临时源码、切换设备/授权立即撤销）
    const ctrlResult = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        const calls = [];
        let leaseSeq = 0;
        const store = fx.createReaderStore({ storage: null });
        const transport = {
          request: async (endpoint, options = {}) => {
            calls.push({ method: options.method || "GET", endpoint, body: options.body });
            if (endpoint === "/api/workspace/html-preview-session" && (options.method || "POST") === "POST") {
              leaseSeq += 1;
              return {
                ok: true,
                leaseId: \`ctrl-lease-\${leaseSeq}\`,
                url: \`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/ctrl-lease-\${leaseSeq}/\${encodeURIComponent(options.body?.path || "demo.html")}\`,
              };
            }
            if (endpoint.startsWith("/api/workspace/html-preview-session/") && options.method === "DELETE") {
              return { ok: true };
            }
            if (endpoint === "/api/workspace/preview" || endpoint === "/api/workspace/file") {
              return { ok: true, path: options.body?.path, text: "<p>hello</p>", size: 12 };
            }
            return { ok: true };
          },
        };
        const controller = fx.createReaderController({
          transport,
          readerStore: store,
          getCapabilities: () => ({ workspaceFilePreview: true, workspaceHtmlPreview: true, workspaceChangesLive: false }),
        });

        const identity = { scopeKey: "thread:desk-1", threadId: "desk-1" };
        store.getState().setActiveSessionScope(identity.scopeKey);
        const previewTabId = await controller.openHtmlPreviewTab(identity, "E:/external/demo.html");
        await controller.openHtmlPreviewTab(identity, "E:/external/demo.html", { reloadSeq: 1 });
        const sourceTabId = await controller.openFileTab(identity, "E:/external/demo.html", { line: 12 });
        const sourceTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === sourceTabId);
        const reset = store.getState().resetForAuthChange(2);
        return {
          previewTabId,
          sourceTabId,
          sourceKind: sourceTab?.kind,
          sourceLine: sourceTab?.line,
          sourceViewMode: sourceTab?.viewMode,
          revokedOnReset: reset.revokedLeases,
          calls,
        };
      })()`,
    );

    assert.ok(ctrlResult.previewTabId);
    const firstPost = ctrlResult.calls.find(c => c.endpoint === "/api/workspace/html-preview-session" && c.method === "POST");
    assert.equal(firstPost?.body?.path, "E:/external/demo.html");
    assert.ok(
      ctrlResult.calls.some(c => c.method === "DELETE" && c.endpoint === "/api/workspace/html-preview-session/ctrl-lease-1"),
      "刷新换新租约后必须 DELETE 撤销旧租约",
    );
    assert.ok(ctrlResult.sourceTabId && ctrlResult.sourceTabId !== ctrlResult.previewTabId);
    assert.equal(ctrlResult.sourceKind, "file");
    assert.equal(ctrlResult.sourceLine, 12);
    assert.equal(ctrlResult.sourceViewMode, "source");
    assert.equal(ctrlResult.revokedOnReset, 1);
    assert.ok(ctrlResult.calls.some(c => c.method === "DELETE" && c.endpoint === "/api/workspace/html-preview-session/ctrl-lease-2"));

    // 2) 真实 React DOM 验证 sandbox / referrerpolicy / 刷新 / 源码切换 / 外部打开 / 主题变化不重建 iframe
    const result = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        fx.store.getState().setActiveSessionScope("thread:dom-1");
        fx.store.getState().openTab({ kind: "html-preview", path: "temp/demo.html" }, "thread:dom-1");
        await new Promise(r => setTimeout(r, 80));
        const frame1 = document.querySelector('[data-reader-view="html-preview"] iframe');
        const sandbox = frame1?.getAttribute("sandbox");
        const refPolicy = frame1?.getAttribute("referrerpolicy");
        const src1 = frame1?.getAttribute("src");
        // 主题变化不重建 iframe 实例
        document.documentElement.dataset.theme = "dark";
        await new Promise(r => setTimeout(r, 30));
        const sameAfterTheme = document.querySelector('[data-reader-view="html-preview"] iframe') === frame1;
        // 2) 真实 React DOM 验证 sandbox / referrerpolicy / 刷新 / 预览与源码统一分段切换 / 无安全沙盒与浏览器打开 / 主题变化不重建 iframe
        const previewHost = document.querySelector('[data-reader-view="html-preview"]');
        const previewText = previewHost?.textContent || "";
        const buttons = [...(previewHost?.querySelectorAll("button") ?? [])];
        const hasOpenBrowserBtn = buttons.some(b => b.textContent?.includes("浏览器打开"));
        const hasSandboxBadge = previewText.includes("安全沙盒");
        // 点击页头刷新图标按钮签发新租约并撤销旧租约
        buttons.find(b => b.getAttribute("aria-label") === "刷新预览" || b.textContent?.includes("刷新"))?.click();
        await new Promise(r => setTimeout(r, 80));
        const src2 = document.querySelector('[data-reader-view="html-preview"] iframe')?.getAttribute("src");
        // 点击「源码」分段选项打开源码标签
        const sourceBtn = [...(previewHost?.querySelectorAll("button, [role='radio']") ?? [])].find(b => b.textContent?.trim() === "源码");
        sourceBtn?.click();
        await new Promise(r => setTimeout(r, 60));
        const fileView = document.querySelector('[data-reader-view="file"]');
        const fileViewOpen = Boolean(fileView);
        const fileControlsText = [...(fileView?.querySelectorAll("button, [role='radio']") ?? [])].map(b => b.textContent?.trim() || "");
        // 更换授权销毁全部 iframe 并撤销租约
        fx.setAuthEpoch(2);
        await new Promise(r => setTimeout(r, 60));
        const iframesAfterAuth = document.querySelectorAll("iframe").length;
        return {
          sandbox,
          refPolicy,
          src1,
          src2,
          sameAfterTheme,
          hasOpenBrowserBtn,
          hasSandboxBadge,
          fileViewOpen,
          fileControlsText,
          iframesAfterAuth,
          revoked: fx.getRevokedLeases(),
        };
      })()`,
    );

    assert.equal(result.sandbox, "allow-scripts allow-same-origin allow-forms");
    assert.equal(result.refPolicy, "no-referrer");
    assert.match(result.src1, /\/preview\/lease-1\/temp\/demo\.html$/);
    assert.match(result.src2, /\/preview\/lease-2\/temp\/demo\.html$/);
    assert.equal(result.sameAfterTheme, true, "主题切换不得重建 HTML 预览 iframe");
    assert.equal(result.hasOpenBrowserBtn, false, "HTML 预览不再显示浏览器打开按钮");
    assert.equal(result.hasSandboxBadge, false, "HTML 预览不再显示安全沙盒徽章");
    assert.equal(result.fileViewOpen, true, "点击源码必须打开源码标签");
    assert.equal(result.fileControlsText.includes("预览"), true, "HTML 源码态应提供与 MD 一致的预览选项");
    assert.equal(result.fileControlsText.includes("源码"), true, "HTML 源码态应提供与 MD 一致的源码选项");
    assert.equal(
      result.fileControlsText.some(t => t.includes("沙盒预览")),
      false,
      "HTML 源码态不得显示沙盒预览按钮",
    );
    assert.equal(result.fileControlsText.includes("行号"), false, "文件源码态不得显示行号开关按钮");
    assert.equal(
      result.fileControlsText.some(t => t === "复制" || t.includes("复制路径")),
      false,
      "文件源码态不得显示复制/复制路径按钮",
    );
    assert.equal(result.iframesAfterAuth, 0, "授权变化后必须彻底销毁 iframe");
    assert.ok(result.revoked.some(r => r.leaseId === "lease-1" && r.reason === "lease-replaced"));
    assert.ok(result.revoked.some(r => r.leaseId === "lease-2" && r.reason === "auth-changed"));
  });
});

test("非桌面端打开 HTML 保持源码模式且绝不请求 HTML 预览租约接口", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    const result = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        fx.setAllowHtmlPreview(false);
        await new Promise(r => setTimeout(r, 30));
        fx.store.getState().setActiveSessionScope("thread:remote-1");
        fx.store.getState().openTab({ kind: "file", path: "docs/page.html" }, "thread:remote-1");
        await new Promise(r => setTimeout(r, 80));
        const fileView = document.querySelector('[data-reader-view="file"]');
        const iframeCount = document.querySelectorAll("iframe").length;
        const buttonsText = [...(fileView?.querySelectorAll("button, [role='radio']") ?? [])].map(b => b.textContent?.trim() || "");
        return {
          hasFileView: Boolean(fileView),
          iframeCount,
          hasPreviewToggle: buttonsText.includes("预览"),
          hasSandboxBtn: buttonsText.some(t => t.includes("沙盒预览")),
          hasOpenBrowserBtn: buttonsText.some(t => t.includes("浏览器打开")),
          previewRequests: fx.getPreviewRequests().length,
        };
      })()`,
    );

    assert.equal(result.hasFileView, true);
    assert.equal(result.iframeCount, 0);
    assert.equal(result.hasPreviewToggle, false, "非桌面端应隐藏 HTML 预览切换选项");
    assert.equal(result.hasSandboxBtn, false, "非桌面端不得显示沙盒预览按钮");
    assert.equal(result.hasOpenBrowserBtn, false);
    assert.equal(result.previewRequests, 0, "非桌面端绝不能请求 HTML 预览租约接口");
  });
});

test("超过 4 MiB 的大 HTML 直接展示源码且无分窗按钮条与 4 MiB 提示条，滚动至底部自动加载并无缝拼接下一段", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    const result = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        const windowReqs = [];
        const makeLines = (prefix, count) =>
          Array.from({ length: count }, (_, idx) => \`<div>\${prefix}-\${idx + 1}</div>\`).join("\\n");
        fx.setFileResponder(async (path, ctx) => {
          const reqWin = ctx?.window || null;
          if (reqWin) windowReqs.push(reqWin);
          if (reqWin?.direction === "next" && reqWin?.offset === 262144) {
            return {
              path,
              text: "\\n" + makeLines("chunk2", 80),
              size: 5 * 1024 * 1024,
              totalBytes: 5 * 1024 * 1024,
              windowStart: 262144,
              windowEnd: 524288,
              windowFirst: 0,
              fileVersion: "huge-html-v1",
              truncated: true,
            };
          }
          return {
            path,
            text: "<!doctype html>\\n" + makeLines("chunk1", 79),
            size: 5 * 1024 * 1024,
            totalBytes: 5 * 1024 * 1024,
            windowStart: 0,
            windowEnd: 262144,
            windowFirst: 0,
            fileVersion: "huge-html-v1",
            truncated: true,
          };
        });
        fx.store.getState().setActiveSessionScope("thread:huge-html");
        fx.store.getState().openTab({ kind: "file", path: "temp/huge.html" }, "thread:huge-html");
        await new Promise(r => setTimeout(r, 120));
        const fileView = document.querySelector('[data-reader-view="file"]');
        const statusText = fileView?.querySelector(".session-tools-status")?.textContent || "";
        const hasWindowBar = Boolean(fileView?.querySelector('[data-reader-text-window-bar="true"]'));
        const buttons = [...(fileView?.querySelectorAll("button, [role='radio']") ?? [])];
        const openBrowserBtn = buttons.find(b => b.textContent?.includes("浏览器打开"));
        const sandboxBtn = buttons.find(b => b.textContent?.includes("沙盒预览"));
        const previewToggle = buttons.find(b => b.textContent?.trim() === "预览");
        const initialReqCount = windowReqs.length;
        const scroller = fileView?.querySelector(".overflow-auto");
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
          scroller.dispatchEvent(new Event("scroll"));
        }
        await new Promise(r => setTimeout(r, 140));
        const tabAfter = fx.store.getState().sessions["thread:huge-html"]?.tabs?.find(t => t.path === "temp/huge.html");
        const mergedLines = (tabAfter?.fileData?.text || "").split("\\n");
        return {
          iframeCount: document.querySelectorAll("iframe").length,
          previewRequests: fx.getPreviewRequests().length,
          hasWindowBar,
          statusText,
          hasOpenBrowserBtn: Boolean(openBrowserBtn),
          hasSandboxBtn: Boolean(sandboxBtn),
          hasPreviewToggle: Boolean(previewToggle),
          initialReqCount,
          windowReqs,
          mergedWindowStart: tabAfter?.fileData?.windowStart ?? -1,
          mergedWindowEnd: tabAfter?.fileData?.windowEnd ?? -1,
          mergedLineCount: mergedLines.length,
          containsChunk2: Boolean(tabAfter?.fileData?.text?.includes("chunk2-80")),
        };
      })()`,
    );

    assert.equal(result.iframeCount, 0);
    assert.equal(result.previewRequests, 0);
    assert.equal(result.hasWindowBar, false, "超过 4 MiB 不再展示手动分窗按钮条");
    assert.equal(result.statusText, "", "超过 4 MiB 不再展示 4 MiB 超限提示条");
    assert.equal(result.hasOpenBrowserBtn, false, "超大 HTML 源码页不再显示浏览器打开按钮");
    assert.equal(result.hasSandboxBtn, false);
    assert.equal(result.hasPreviewToggle, false, "超过 4 MiB 降级为源码时应隐藏预览切换");
    assert.equal(result.initialReqCount, 0, "初始有足够滚动高度时不得提前触发下一段加载");
    assert.equal(result.windowReqs.length, 1, "滚动到底部应自动触发一次 next 请求");
    assert.equal(result.windowReqs[0].direction, "next");
    assert.equal(result.windowReqs[0].offset, 262144);
    assert.equal(result.windowReqs[0].version, "huge-html-v1");
    assert.equal(result.windowReqs[0].mode, "append");
    assert.equal(result.mergedWindowStart, 0);
    assert.equal(result.mergedWindowEnd, 524288);
    assert.equal(result.mergedLineCount, 160);
    assert.equal(result.containsChunk2, true);
  });
});

test("超过 4 MiB 的大日志默认打开末尾并滚至底部，向上滚动自动加载更早分段且保持视口不跳动", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    const result = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        const windowReqs = [];
        const makeLogLines = (prefix, count) =>
          Array.from({ length: count }, (_, idx) => \`2026-12-17T04:00:\${String(idx).padStart(2, "0")}Z INFO \${prefix}-\${idx + 1}\`).join("\\n");
        const TOTAL = 5 * 1024 * 1024;
        const CHUNK = 256 * 1024;
        fx.setFileResponder(async (path, ctx) => {
          const reqWin = ctx?.window || null;
          if (reqWin) windowReqs.push(reqWin);
          if (reqWin?.direction === "prev" && reqWin?.offset === TOTAL - CHUNK) {
            return {
              path,
              text: makeLogLines("earlier", 80) + "\\n",
              size: TOTAL,
              totalBytes: TOTAL,
              windowStart: TOTAL - CHUNK * 2,
              windowEnd: TOTAL - CHUNK,
              windowFirst: 0,
              fileVersion: "big-log-v1",
              truncated: true,
            };
          }
          return {
            path,
            text: makeLogLines("tail", 80),
            size: TOTAL,
            totalBytes: TOTAL,
            windowStart: TOTAL - CHUNK,
            windowEnd: TOTAL,
            windowFirst: 0,
            fileVersion: "big-log-v1",
            truncated: true,
          };
        });
        fx.store.getState().setActiveSessionScope("thread:big-log");
        fx.store.getState().openTab({ kind: "file", path: "logs/runtime.log" }, "thread:big-log");
        await new Promise(r => setTimeout(r, 140));
        const fileView = document.querySelector('[data-reader-view="file"]');
        const scroller = fileView?.querySelector(".overflow-auto");
        const initialScrollTop = scroller?.scrollTop ?? 0;
        const initialScrollHeight = scroller?.scrollHeight ?? 0;
        const initialClientHeight = scroller?.clientHeight ?? 0;
        const initialReqCount = windowReqs.length;
        if (scroller) {
          scroller.scrollTop = 40;
          scroller.dispatchEvent(new Event("scroll"));
        }
        await new Promise(r => setTimeout(r, 160));
        const tabAfter = fx.store.getState().sessions["thread:big-log"]?.tabs?.find(t => t.path === "logs/runtime.log");
        return {
          hasWindowBar: Boolean(fileView?.querySelector('[data-reader-text-window-bar="true"]')),
          initialScrollTop,
          initialScrollHeight,
          initialClientHeight,
          initialReqCount,
          windowReqs,
          scrollTopAfterPrepend: scroller?.scrollTop ?? 0,
          mergedWindowStart: tabAfter?.fileData?.windowStart ?? -1,
          mergedWindowEnd: tabAfter?.fileData?.windowEnd ?? -1,
          containsEarlier: Boolean(tabAfter?.fileData?.text?.includes("earlier-1")),
          containsTail: Boolean(tabAfter?.fileData?.text?.includes("tail-80")),
        };
      })()`,
    );

    assert.equal(result.hasWindowBar, false, "大日志不得展示手动分窗按钮条");
    assert.equal(result.initialReqCount, 0, "首次末尾打开自动滚底期间不得误触发 prev 请求");
    assert.ok(result.initialScrollTop > 0, "大日志默认打开末尾时应自动滚至底部展示最新行");
    assert.equal(result.windowReqs.length, 1, "向上滚至顶部附近应自动触发一次 prev 请求");
    assert.equal(result.windowReqs[0].direction, "prev");
    assert.equal(result.windowReqs[0].mode, "prepend");
    assert.equal(result.windowReqs[0].version, "big-log-v1");
    assert.equal(result.containsEarlier, true);
    assert.equal(result.containsTail, true);
    assert.ok(result.scrollTopAfterPrepend > 500, `前置加载 80 行后应自动补偿 scrollTop 防止视口跳动，实际 scrollTop=${result.scrollTopAfterPrepend}`);
  });
});

test("HTML 预览租约签发失败时显示错误降级操作，支持重试恢复或切换查看源码", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    const result = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        let shouldFail = true;
        fx.setPreviewResponder(async (filePath, seq) => {
          if (shouldFail) throw new Error("不允许在 HTML 预览中访问该路径");
          return {
            path: filePath,
            leaseId: \`recovered-\${seq}\`,
            previewUrl: \`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/recovered-\${seq}/\${filePath}\`,
            reloadSeq: seq,
          };
        });
        fx.setFileResponder(async path => ({ path, text: "<p>source fallback</p>", size: 22 }));
        fx.store.getState().setActiveSessionScope("thread:err-html");
        fx.store.getState().openTab({ kind: "html-preview", path: "temp/demo.html" }, "thread:err-html");
        await new Promise(r => setTimeout(r, 80));

        const errBox1 = document.querySelector(".session-files-html-error");
        const errText1 = errBox1?.textContent || "";
        const errBtns1 = [...(errBox1?.querySelectorAll("button") ?? [])];
        const hasRetry = errBtns1.some(b => b.textContent?.includes("重试"));
        const hasSource = errBtns1.some(b => b.textContent?.includes("查看源码"));
        const hasBrowser = errBtns1.some(b => b.textContent?.includes("浏览器打开"));

        // 重试成功恢复沙箱 iframe
        shouldFail = false;
        errBtns1.find(b => b.textContent?.includes("重试"))?.click();
        await new Promise(r => setTimeout(r, 80));
        const recoveredFrameSrc = document.querySelector('[data-reader-view="html-preview"] iframe')?.getAttribute("src") || "";

        // 再次失败并切换查看源码
        shouldFail = true;
        const tabId = fx.store.getState().sessions["thread:err-html"].activeTabId;
        fx.store.getState().updateTab(tabId, { htmlPreviewData: null, loadState: "error", errorMessage: "再次失败" }, "thread:err-html");
        await new Promise(r => setTimeout(r, 40));
        const errBox2 = document.querySelector(".session-files-html-error");
        [...(errBox2?.querySelectorAll("button") ?? [])].find(b => b.textContent?.includes("查看源码"))?.click();
        await new Promise(r => setTimeout(r, 80));
        const sourceText = document.querySelector('[data-reader-view="file"]')?.textContent || "";

        return { errText1, hasRetry, hasSource, hasBrowser, recoveredFrameSrc, sourceText };
      })()`,
    );

    assert.match(result.errText1, /不允许在 HTML 预览中访问该路径/);
    assert.equal(result.hasRetry, true);
    assert.equal(result.hasSource, true);
    assert.equal(result.hasBrowser, false, "错误降级卡片不再显示浏览器打开按钮");
    assert.match(result.recoveredFrameSrc, /\/preview\/recovered-\d+\/temp\/demo\.html$/);
    assert.match(result.sourceText, /source fallback/);
  });
});

test("跨标签 LRU 最多保活 3 个活跃 HTML iframe，切回被淘汰标签自动重建，释放与授权切换立即撤销租约", async () => {
  assert.equal(HTML_PREVIEW_MAX_KEPT_ALIVE, 3);
  const revoked = [];
  const store = createReaderStore({
    storage: null,
    onRevokeHtmlPreviewLease: (leaseId, previewUrl, reason) => revoked.push({ leaseId, previewUrl, reason }),
  });
  store.getState().setActiveSessionScope("thread:lru");

  const ids = [];
  for (let i = 1; i <= 4; i += 1) {
    const res = store.getState().openTab({
      kind: "html-preview",
      path: `p${i}.html`,
      htmlPreviewData: {
        path: `p${i}.html`,
        leaseId: `lru-lease-${i}`,
        previewUrl: `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lru-lease-${i}/p${i}.html`,
      },
    });
    ids.push(res.tab.id);
  }

  // 仅保留最近活跃的 3 个（p2/p3/p4），p1 被 LRU 淘汰出保活层
  const kept1 = collectKeptAliveHtmlPreviewTabs(store.getState().sessions, { activeScopeKey: "thread:lru" });
  assert.equal(kept1.length, 3);
  assert.deepEqual(kept1.map(e => e.tab.path).sort(), ["p2.html", "p3.html", "p4.html"]);

  // 切回被淘汰的 p1，p1 重新进入保活层并淘汰次老 p2
  store.getState().selectTab(ids[0], "thread:lru");
  const kept2 = collectKeptAliveHtmlPreviewTabs(store.getState().sessions, { activeScopeKey: "thread:lru" });
  assert.equal(kept2.length, 3);
  assert.ok(kept2.some(e => e.tab.path === "p1.html"));
  assert.equal(
    kept2.some(e => e.tab.path === "p2.html"),
    false,
  );

  // disposeAllSessions（对应 pagehide）立即撤销全部 4 个租约
  const disposeRes = store.getState().disposeAllSessions();
  assert.equal(disposeRes.revokedLeases, 4);
  assert.deepEqual(revoked.map(r => r.leaseId).sort(), ["lru-lease-1", "lru-lease-2", "lru-lease-3", "lru-lease-4"]);
  assert.ok(revoked.every(r => r.reason === "page-dispose"));
});

test("真实无头 Chromium 验证本机隔离源跨目录资源、独立存储及 Cookie/父窗口/API/导航沙箱边界", async () => {
  const exe = await findHeadlessBrowserExecutable();
  assert.ok(exe, "必须存在可用无头浏览器以执行真实隔离源沙箱边界验证");

  const leaseId = "lease-chromium-e2e";
  const serverLog = { previewCookies: [], mainApiHits: 0 };
  const routes = await getHtmlFixtureRoutes();

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "").toLowerCase();
    const port = server.address().port;
    const previewHost = `elves-preview-${VALID_HEX_40}.localhost:${port}`;
    const url = new URL(req.url || "/", `http://${host || `127.0.0.1:${port}`}`);

    if (host === previewHost) {
      serverLog.previewCookies.push(req.headers.cookie || "");
      if (!url.pathname.startsWith("/preview/")) {
        res.writeHead(403, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(JSON.stringify({ ok: false, error: "隔离预览来源不允许访问工作区接口或页面" }));
        return;
      }
      const previewHeaders = contentType => ({
        "Content-Type": contentType,
        "Content-Disposition": "inline",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Content-Security-Policy": [
          "sandbox allow-scripts allow-same-origin allow-forms",
          "default-src 'self' data: blob:",
          "style-src 'self' 'unsafe-inline' https: data:",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
          "img-src 'self' https: data: blob:",
          "font-src 'self' https: data: blob:",
          "media-src 'self' https: data: blob:",
          "connect-src 'self'",
          "frame-src 'none'",
          "object-src 'none'",
          "worker-src 'none'",
          "base-uri 'none'",
          `frame-ancestors http://127.0.0.1:${port}`,
          "form-action 'none'",
        ].join("; "),
      });
      if (url.pathname === `/preview/${leaseId}/temp/demo.html`) {
        res.writeHead(200, previewHeaders("text/html; charset=utf-8"));
        res.end(
          `<!doctype html><html><head><link rel="stylesheet" href="../assets/theme.css"></head><body><script type="module" src="../assets/app.mjs"></script></body></html>`,
        );
        return;
      }
      if (url.pathname === `/preview/${leaseId}/assets/theme.css`) {
        res.writeHead(200, previewHeaders("text/css; charset=utf-8"));
        res.end("body { background-color: rgb(18, 52, 86); }");
        return;
      }
      if (url.pathname === `/preview/${leaseId}/assets/data.json`) {
        res.writeHead(200, previewHeaders("application/json; charset=utf-8"));
        res.end(JSON.stringify({ ok: true, count: 42 }));
        return;
      }
      if (url.pathname === `/preview/${leaseId}/assets/app.mjs`) {
        res.writeHead(200, previewHeaders("application/javascript; charset=utf-8"));
        res.end(`
          (async () => {
            const report = {
              origin: location.origin,
              cssBg: getComputedStyle(document.body).backgroundColor,
              cookie: document.cookie,
              localStorageOk: false,
              relativeFetchOk: false,
              relativeFetchCount: null,
              parentBlocked: false,
              mainApiBlocked: false,
              previewApiStatus: null,
              alertNonBlocking: false,
              topNavBlocked: false,
            };
            try {
              localStorage.setItem("elves_preview_k", "v1");
              report.localStorageOk = localStorage.getItem("elves_preview_k") === "v1";
            } catch {}
            try {
              const r = await fetch("../assets/data.json");
              const j = await r.json();
              report.relativeFetchOk = r.ok && j.ok === true;
              report.relativeFetchCount = j.count;
            } catch {}
            try { void window.parent.document.title; } catch { report.parentBlocked = true; }
            try { await fetch("http://127.0.0.1:${port}/api/session", { credentials: "include" }); } catch { report.mainApiBlocked = true; }
            try { report.previewApiStatus = (await fetch("/api/session")).status; } catch { report.previewApiStatus = -1; }
            try { alert("blocked"); report.alertNonBlocking = true; } catch { report.alertNonBlocking = true; }
            try { window.top.location.href = "http://127.0.0.1:${port}/hijacked"; } catch { report.topNavBlocked = true; }
            window.parent.postMessage({ type: "preview-e2e-report", report }, "http://127.0.0.1:${port}");
          })();
        `);
        return;
      }
      res.writeHead(404);
      res.end("not found");
      return;
    }

    if (url.pathname === "/api/session") {
      serverLog.mainApiHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === "/") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; frame-src 'self' http://*.localhost:${port}`,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": "elves_desktop=super-secret-desktop-cookie; Path=/; HttpOnly; SameSite=Strict",
      });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body>
        <div id="root"></div>
        <script>
          window.__report = null;
          window.addEventListener("message", ev => {
            if (ev.data?.type === "preview-e2e-report") window.__report = { origin: ev.origin, ...ev.data.report, mainHref: location.href };
          });
        </script>
        <script type="module" src="/fixture.js"></script>
      </body></html>`);
      return;
    }

    const hit = routes[url.pathname];
    if (hit) {
      res.writeHead(200, { "Content-Type": hit.contentType, "Cache-Control": "no-store" });
      res.end(hit.body);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const previewUrl = `http://elves-preview-${VALID_HEX_40}.localhost:${port}/preview/${leaseId}/temp/demo.html`;
  const browser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-html-preview-e2e-" });
  let cdp = null;
  try {
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await waitForPageCondition(cdp, "Boolean(window.__htmlPreviewFixture)", 10000);

    // 经真实 React WorkspaceReader + HtmlPreviewView 挂载隔离源 iframe
    await evalInPage(
      cdp,
      `(() => {
        const fx = window.__htmlPreviewFixture;
        fx.store.getState().setActiveSessionScope("thread:e2e");
        fx.store.getState().openTab({
          kind: "html-preview",
          path: "temp/demo.html",
          htmlPreviewData: { path: "temp/demo.html", leaseId: ${JSON.stringify(leaseId)}, previewUrl: ${JSON.stringify(previewUrl)} },
        }, "thread:e2e");
      })()`,
    );

    await waitForPageCondition(cdp, "Boolean(window.__report)", 10000);
    const report = await evalInPage(cdp, "window.__report");
    assert.ok(report, "隔离源 iframe 未在超时内完成渲染并上报实测结果");
    assert.equal(report.origin, `http://elves-preview-${VALID_HEX_40}.localhost:${port}`);
    assert.equal(report.cssBg, "rgb(18, 52, 86)");
    assert.equal(report.relativeFetchOk, true);
    assert.equal(report.relativeFetchCount, 42);
    assert.equal(report.localStorageOk, true);
    assert.equal(report.cookie, "");
    assert.ok(serverLog.previewCookies.every(cookie => cookie === ""));
    assert.equal(report.parentBlocked, true);
    assert.equal(report.mainApiBlocked, true);
    assert.equal(serverLog.mainApiHits, 0);
    assert.equal(report.previewApiStatus, 403);
    assert.equal(report.alertNonBlocking, true);
    assert.equal(report.topNavBlocked, true);
    assert.equal(report.mainHref, `http://127.0.0.1:${port}/`);
  } finally {
    try {
      cdp?.close();
    } catch {}
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
