// HTML 安全沙盒隔离预览验收（对齐 6072e9be6 scripts/html-preview.test.mjs 全 7 个用例）：
// 针对新版 React 工作区阅读器（readerModels / readerStore / readerController / HtmlPreviewView / FileDetailView / WorkspaceReader）
// 与真实无头 Chromium 验证隔离源 URL 白名单、跨源沙盒属性、非桌面降级、>4 MiB 大 HTML 降级、403 失败重试/回源码、
// 跨标签 LRU 3 槽保活与租约撤销，以及真实浏览器隔离源 Cookie/父窗口/API/顶层导航安全边界。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { buildVirtualWorkspaceFixtureRoutes, respondVirtualFixtureRoute } from "./fixtures/logic-parity-test-helpers.mjs";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { getPropertyKeyName, hasAstNode, parseTsxFile, unwrapTsExpr } from "./harness-ast.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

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
  FileDetailView,
  FilesTreeView,
  WorkspaceReader,
  createReaderStore,
  useReaderStore,
  type ReaderFileContent,
  type ReaderHtmlPreviewContent,
  type ReaderTab,
} from "@/workspace/reader/index";
import { buildReaderFileContextMenuItems } from "@/workspace/reader/ReaderFileContextMenu";
import { FilePreviewStandaloneApp } from "@/workspace/FilePreviewStandaloneApp";
import { createReaderController } from "@/workspace/runtime/readerController";
import { createFetchRuntimeTransport } from "@/workspace/runtime/runtimeTransport";
import { useWorkspaceRuntime } from "@/workspace/runtime/useWorkspaceRuntime";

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
      mountStandalone: (props: React.ComponentProps<typeof FilePreviewStandaloneApp>) => () => void;
    } = {
      store,
      createReaderStore,
      createReaderController,
      createFetchRuntimeTransport,
      buildReaderFileContextMenuItems,
      mountDefaultProbe: (fetchImpl: typeof fetch) => {
        const container = document.createElement("div");
        container.id = "default-html-probe-root";
        document.body.appendChild(container);
        const probeRoot = createRoot(container);
        const probeStore = createReaderStore({ storage: null });
        const defaultPreviewReqs: string[] = [];
        const fileTab: ReaderTab = {
          id: "probe-file-1",
          kind: "file",
          scopeKey: "thread:default-probe",
          dedupeKey: "file::thread:default-probe::docs/default.html",
          title: "default.html",
          path: "docs/default.html",
          viewMode: "source",
          wrapLines: false,
          showLineNumbers: true,
          loadState: "ready",
          scrollTop: 0,
          filterQuery: "",
          expandedDirs: [],
          createdAt: 1,
          lastActiveAt: 1,
          fileData: { path: "docs/default.html", text: "<h1>default</h1>", size: 16 },
        };
        const filesTab: ReaderTab = {
          id: "probe-files-1",
          kind: "files",
          scopeKey: "thread:default-probe",
          dedupeKey: "files::thread:default-probe",
          title: "文件",
          path: "",
          viewMode: "preview",
          wrapLines: false,
          showLineNumbers: true,
          loadState: "ready",
          scrollTop: 0,
          filterQuery: "",
          expandedDirs: [],
          createdAt: 2,
          lastActiveAt: 2,
          filesData: [{ path: "docs/default.html", name: "default.html", isDirectory: false, size: 16 }],
        };
        function RuntimeProbe() {
          const runtime = useWorkspaceRuntime({
            fetchImpl,
            subscribeEvents: () => () => {},
            onNotice: () => {},
          });
          useEffect(() => {
            (window as unknown as Record<string, unknown>).__defaultProbeApi = {
              probeStore,
              readerStore: useReaderStore,
              runtimeReader: runtime.controllers.reader,
              getDefaultPreviewReqs: () => [...defaultPreviewReqs],
            };
          }, [runtime.controllers.reader]);
          return (
            <TooltipProvider>
              <div data-probe="default-reader" style={{ width: 900, height: 400, display: "flex" }}>
                <WorkspaceReader
                  store={probeStore}
                  isDesktopClient
                  isMobile={false}
                  onLoadFiles={async () => [{ path: "docs/default.html", name: "default.html", isDirectory: false, size: 16 }]}
                  onLoadFile={async ctx => ({ path: ctx.path, text: "<h1>default</h1>", size: 16 })}
                  onLoadHtmlPreview={async ctx => {
                    defaultPreviewReqs.push(ctx.path);
                    return {
                      path: ctx.path,
                      leaseId: "unexpected-default-lease",
                      previewUrl: \`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/unexpected-default-lease/\${ctx.path}\`,
                    };
                  }}
                />
              </div>
              <div data-probe="default-file-detail" style={{ width: 600, height: 240 }}>
                <FileDetailView
                  tab={fileTab}
                  onChangeViewMode={() => {}}
                  onToggleWrapLines={() => {}}
                  onOpenHtmlPreview={p => {
                    defaultPreviewReqs.push(p);
                  }}
                />
              </div>
              <div data-probe="default-files-tree" style={{ width: 400, height: 240 }}>
                <FilesTreeView
                  tab={filesTab}
                  onFilterChange={() => {}}
                  onToggleDir={() => {}}
                  onOpenFile={() => {}}
                  onOpenHtmlPreview={p => {
                    defaultPreviewReqs.push(p);
                  }}
                  onItemContextMenu={() => {}}
                />
              </div>
            </TooltipProvider>
          );
        }
        probeRoot.render(<RuntimeProbe />);
        return () => {
          probeRoot.unmount();
          container.remove();
          delete (window as unknown as Record<string, unknown>).__defaultProbeApi;
        };
      },
      mountLruDomHarness: (fetchImpl: typeof fetch) => {
        const container = document.createElement("div");
        container.id = "lru-dom-root";
        document.body.appendChild(container);
        const lruRoot = createRoot(container);
        const lruStore = createReaderStore({ storage: null });
        const transport = createFetchRuntimeTransport({ fetchImpl });
        const lruController = createReaderController({
          transport,
          readerStore: lruStore,
          getCapabilities: () => ({ workspaceFilePreview: true, workspaceHtmlPreview: true, workspaceChangesLive: false }),
        });
        function LruHarness() {
          useEffect(() => {
            (window as unknown as Record<string, unknown>).__lruDomApi = {
              store: lruStore,
              controller: lruController,
            };
          }, []);
          return (
            <TooltipProvider>
              <div style={{ width: 960, height: 480, display: "flex" }}>
                <WorkspaceReader
                  store={lruStore}
                  isDesktopClient
                  isMobile={false}
                  allowHtmlPreview
                  onRevokeHtmlPreviewLease={(leaseId, _url, reason) =>
                    void lruController.revokeHtmlPreviewLease(leaseId, { keepalive: reason === "page-dispose" })
                  }
                  onLoadHtmlPreview={async ctx => {
                    const tabId = await lruController.openHtmlPreviewTab({ scopeKey: ctx.scopeKey, threadId: ctx.scopeKey.replace(/^thread:/, "") }, ctx.path);
                    const loaded = lruStore.getState().sessions[ctx.scopeKey]?.tabs.find(t => t.id === tabId);
                    return loaded?.htmlPreviewData ?? { path: ctx.path };
                  }}
                />
              </div>
            </TooltipProvider>
          );
        }
        lruRoot.render(<LruHarness />);
        return () => {
          lruRoot.unmount();
          lruController.dispose();
          container.remove();
          delete (window as unknown as Record<string, unknown>).__lruDomApi;
        };
      },
      mountStandalone: props => {
        const container = document.createElement("div");
        container.id = "standalone-preview-root";
        document.body.appendChild(container);
        const standaloneRoot = createRoot(container);
        standaloneRoot.render(
          <TooltipProvider>
            <FilePreviewStandaloneApp {...props} />
          </TooltipProvider>,
        );
        return () => {
          standaloneRoot.unmount();
          container.remove();
        };
      },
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
    cachedFixtureRoutesPromise = buildVirtualWorkspaceFixtureRoutes({
      repoRoot: REPO_ROOT,
      pluginName: "virtual-html-preview-fixture",
      virtualEntryId: VIRTUAL_ENTRY_ID,
      virtualEntryCode: VIRTUAL_ENTRY_CODE,
    });
  }
  return cachedFixtureRoutesPromise;
}

async function withHtmlFixtureBrowser(fn) {
  const exe = await findHeadlessBrowserExecutable();
  assert.ok(exe, "必须存在可用无头浏览器以执行真实 React DOM 验收");
  const routes = await getHtmlFixtureRoutes();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    respondVirtualFixtureRoute(res, routes, pathname);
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
  for (const okPath of [
    "index.html",
    "temp/DEMO.HTM",
    "docs/report.xhtml",
    "a/b/c.HTML",
    "DOCS/PAGE.HTML",
    "nested/view.htm",
    "legacy/form.XHTML",
    "./sub\\demo.html",
  ]) {
    assert.equal(isHtmlFilePath(okPath), true, `应识别为 HTML 文件: ${okPath}`);
  }
  for (const nonHtml of ["", "app.js", "style.css", "README.md", "index.html.bak", "demo.html.bak", "report.xml", "html", ".html.txt"]) {
    assert.equal(isHtmlFilePath(nonHtml), false, `不应识别为 HTML 文件: ${nonHtml}`);
  }

  const validUrl = `http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/temp/demo.html`;
  assert.equal(isSafeHtmlPreviewUrl(validUrl), true);
  assert.equal(isSafeHtmlPreviewUrl(`http://elves-preview-${VALID_HEX_40.toUpperCase()}.localhost:8080/preview/abc/index.html?reload=1`), true);

  const invalidUrls = [
    // 0. 空字符串
    "",
    // 1. 非 http 协议
    `https://elves-preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html`,
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    // 2. 非 localhost 主机 / 伪造二级域名
    `http://elves-preview-${VALID_HEX_40}.example.com:45223/preview/lease-1/demo.html`,
    `http://elves-preview-${VALID_HEX_40}.evil.localhost:45223/preview/lease-1/index.html`,
    "http://127.0.0.1:45223/preview/lease-1/demo.html",
    // 3. 非法前缀
    `http://preview-${VALID_HEX_40}.localhost:45223/preview/lease-1/demo.html`,
    // 4. 非法十六进制长度 / 非十六进制字符
    "http://elves-preview-short.localhost:45223/preview/lease-1/index.html",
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
        const tabCountAfterLine = store.getState().sessions[identity.scopeKey].tabs.length;
        // 再切回预览获取第 3 个租约，随后切换授权验证立即撤销
        const restoredPreviewTabId = await controller.openHtmlPreviewTab(identity, "E:/external/demo.html");
        const tabCountAfterRestore = store.getState().sessions[identity.scopeKey].tabs.length;
        const reset = store.getState().resetForAuthChange(2);
        return {
          previewTabId,
          sourceTabId,
          restoredPreviewTabId,
          tabCountAfterLine,
          tabCountAfterRestore,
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
    assert.equal(ctrlResult.sourceTabId, ctrlResult.previewTabId, "同路径 HTML 带行号切源码必须复用原标签页，不得新开第二个标签");
    assert.equal(ctrlResult.restoredPreviewTabId, ctrlResult.previewTabId, "再切回预览必须仍为同一个标签页");
    assert.equal(ctrlResult.tabCountAfterLine, 1, "切到带行号源码后该文件只能有 1 个标签页");
    assert.equal(ctrlResult.tabCountAfterRestore, 1, "切回预览后该文件只能有 1 个标签页");
    assert.equal(ctrlResult.sourceKind, "file");
    assert.equal(ctrlResult.sourceLine, 12);
    assert.equal(ctrlResult.sourceViewMode, "source");
    assert.ok(
      ctrlResult.calls.some(c => c.method === "DELETE" && c.endpoint === "/api/workspace/html-preview-session/ctrl-lease-2"),
      "同标签切到源码时必须立即 DELETE 撤销原预览租约",
    );
    assert.equal(ctrlResult.revokedOnReset, 1);
    assert.ok(ctrlResult.calls.some(c => c.method === "DELETE" && c.endpoint === "/api/workspace/html-preview-session/ctrl-lease-3"));

    // 2) 真实 React DOM 验证 sandbox / referrerpolicy / 刷新 / 同标签原地预览与源码分段切换 / 无安全沙盒与浏览器打开 / 主题变化不重建 iframe
    let result;
    try {
      await evalInPage(
        cdp,
        `(() => {
          const fx = window.__htmlPreviewFixture;
          fx.store.getState().setActiveSessionScope("thread:dom-1");
          fx.store.getState().openTab({ kind: "html-preview", path: "temp/demo.html" }, "thread:dom-1");
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `/\\/preview\\/lease-1\\/temp\\/demo\\.html$/.test(document.querySelector('[data-reader-view="html-preview"] iframe')?.getAttribute("src") || "")`,
        { timeoutMs: 7000 },
      );
      const step1 = await evalInPage(
        cdp,
        `(async () => {
          const fx = window.__htmlPreviewFixture;
          const initialTabId = fx.store.getState().sessions["thread:dom-1"].activeTabId;
          const initialTabCount = document.querySelectorAll('[data-workspace-reader="desktop"] .workspace-reader-tabs [role="tab"]').length;
          const frame1 = document.querySelector('[data-reader-view="html-preview"] iframe');
          window.__htmlPreviewThemeFrame1 = frame1;
          const sandbox = frame1?.getAttribute("sandbox");
          const refPolicy = frame1?.getAttribute("referrerpolicy");
          const src1 = frame1?.getAttribute("src");
          // 主题变化不重建 iframe 实例（双 rAF 确认主题更新已落盘后断言同节点）
          document.documentElement.dataset.theme = "dark";
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const sameAfterTheme = document.querySelector('[data-reader-view="html-preview"] iframe') === window.__htmlPreviewThemeFrame1;
          const previewHost = document.querySelector('[data-reader-view="html-preview"]');
          const previewText = previewHost?.textContent || "";
          const buttons = [...(previewHost?.querySelectorAll("button") ?? [])];
          const hasOpenBrowserBtn = buttons.some(b => b.textContent?.includes("浏览器打开"));
          const hasSandboxBadge = previewText.includes("安全沙盒");
          // 点击页头刷新图标按钮签发新租约并撤销旧租约
          buttons.find(b => b.getAttribute("aria-label") === "刷新预览" || b.textContent?.includes("刷新"))?.click();
          return { initialTabId, initialTabCount, sandbox, refPolicy, src1, sameAfterTheme, hasOpenBrowserBtn, hasSandboxBadge };
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `(() => {
          const src = document.querySelector('[data-reader-view="html-preview"] iframe')?.getAttribute("src") || "";
          const revoked = window.__htmlPreviewFixture.getRevokedLeases();
          return /\\/preview\\/lease-2\\/temp\\/demo\\.html$/.test(src) && revoked.some(r => r.leaseId === "lease-1" && r.reason === "lease-replaced");
        })()`,
        { timeoutMs: 7000 },
      );
      const src2 = await evalInPage(
        cdp,
        `(() => {
          const previewHost = document.querySelector('[data-reader-view="html-preview"]');
          const src = previewHost?.querySelector("iframe")?.getAttribute("src") ?? null;
          // 点击「源码」分段选项在同一个标签内原地切到源码（LP-0187：切源码立即撤销当前 HTML 预览租约 lease-2 并销毁 iframe）
          const sourceBtn = [...(previewHost?.querySelectorAll("button, [role='radio']") ?? [])].find(b => b.textContent?.trim() === "源码");
          sourceBtn?.click();
          return src;
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `(() => {
          const fileView = document.querySelector('[data-reader-view="file"]');
          const iframes = document.querySelectorAll("iframe").length;
          const revoked = window.__htmlPreviewFixture.getRevokedLeases();
          return Boolean(fileView) && iframes === 0 && revoked.some(r => r.leaseId === "lease-2");
        })()`,
        { timeoutMs: 7000 },
      );
      const stepSource = await evalInPage(
        cdp,
        `(() => {
          const fx = window.__htmlPreviewFixture;
          const sourceTabId = fx.store.getState().sessions["thread:dom-1"].activeTabId;
          const tabCountAfterSource = document.querySelectorAll('[data-workspace-reader="desktop"] .workspace-reader-tabs [role="tab"]').length;
          const iframesInSource = document.querySelectorAll("iframe").length;
          const fileView = document.querySelector('[data-reader-view="file"]');
          const fileViewOpen = Boolean(fileView);
          const fileControlsText = [...(fileView?.querySelectorAll("button, [role='radio']") ?? [])].map(b => b.textContent?.trim() || "");
          // 点击「预览」分段在同一个标签内原地切回预览（拿新租约 lease-3），再更换授权销毁全部 iframe 并按 auth-changed 撤销 lease-3
          const previewBtn = [...(fileView?.querySelectorAll("button, [role='radio']") ?? [])].find(b => b.textContent?.trim() === "预览");
          previewBtn?.click();
          return { sourceTabId, tabCountAfterSource, iframesInSource, fileViewOpen, fileControlsText };
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `/\\/preview\\/lease-3\\/temp\\/demo\\.html$/.test(document.querySelector('[data-reader-view="html-preview"] iframe')?.getAttribute("src") || "")`,
        { timeoutMs: 7000 },
      );
      const stepBack = await evalInPage(
        cdp,
        `(() => {
          const fx = window.__htmlPreviewFixture;
          const restoredTabId = fx.store.getState().sessions["thread:dom-1"].activeTabId;
          const tabCountAfterBackToPreview = document.querySelectorAll('[data-workspace-reader="desktop"] .workspace-reader-tabs [role="tab"]').length;
          const iframesAfterBackToPreview = document.querySelectorAll("iframe").length;
          fx.setAuthEpoch(2);
          return { restoredTabId, tabCountAfterBackToPreview, iframesAfterBackToPreview };
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `(() => {
          const iframes = document.querySelectorAll("iframe").length;
          const revoked = window.__htmlPreviewFixture.getRevokedLeases();
          return iframes === 0 && revoked.some(r => r.leaseId === "lease-3" && r.reason === "auth-changed");
        })()`,
        { timeoutMs: 7000 },
      );
      const stepAuth = await evalInPage(
        cdp,
        `(() => ({
          iframesAfterAuth: document.querySelectorAll("iframe").length,
          revoked: window.__htmlPreviewFixture.getRevokedLeases(),
        }))()`,
      );
      result = {
        ...step1,
        src2,
        ...stepSource,
        ...stepBack,
        ...stepAuth,
      };
    } finally {
      await evalInPage(cdp, `(() => { delete window.__htmlPreviewThemeFrame1; })()`).catch(() => {});
    }

    assert.equal(result.initialTabCount, 1, "打开 HTML 文件初始只应有 1 个标签页");
    assert.equal(result.tabCountAfterSource, 1, "点击「源码」必须在同一个标签页内原地切换，绝不打开第二个标签页");
    assert.equal(result.sourceTabId, result.initialTabId, "点击「源码」后应保持同一个标签 ID");
    assert.equal(result.iframesInSource, 0, "切换到「源码」后必须立即销毁原预览 iframe");
    assert.equal(result.tabCountAfterBackToPreview, 1, "点击「预览」必须在同一个标签页内原地切回，绝不打开第二个标签页");
    assert.equal(result.restoredTabId, result.initialTabId, "点击「预览」后应保持同一个标签 ID");
    assert.equal(result.iframesAfterBackToPreview, 1, "切回「预览」后必须重新挂载隔离沙盒 iframe");
    assert.equal(result.sandbox, "allow-scripts allow-same-origin allow-forms");
    assert.equal(result.refPolicy, "no-referrer");
    assert.match(result.src1, /\/preview\/lease-1\/temp\/demo\.html$/);
    assert.match(result.src2, /\/preview\/lease-2\/temp\/demo\.html$/);
    assert.equal(result.sameAfterTheme, true, "主题切换不得重建 HTML 预览 iframe");
    assert.equal(result.hasOpenBrowserBtn, false, "HTML 预览不再显示浏览器打开按钮");
    assert.equal(result.hasSandboxBadge, false, "HTML 预览不再显示安全沙盒徽章");
    assert.equal(result.fileViewOpen, true, "点击源码必须在同标签内切换到源码视图");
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
    assert.ok(
      result.revoked.some(r => r.leaseId === "lease-2"),
      "LP-0187：切源码必须立即撤销原 HTML 预览租约 lease-2",
    );
    assert.ok(result.revoked.some(r => r.leaseId === "lease-3" && r.reason === "auth-changed"));
  });
});

test("非桌面端打开 HTML 保持源码模式且绝不请求 HTML 预览租约接口", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        fx.setAllowHtmlPreview(false);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        fx.store.getState().setActiveSessionScope("thread:remote-1");
        fx.store.getState().openTab({ kind: "file", path: "docs/page.html" }, "thread:remote-1");
      })()`,
    );
    await waitForPageCondition(
      cdp,
      `(() => {
        const fileView = document.querySelector('[data-reader-view="file"]');
        const tab = window.__htmlPreviewFixture.store.getState().sessions["thread:remote-1"]?.tabs.find(t => t.path === "docs/page.html");
        return Boolean(fileView && tab?.loadState === "ready");
      })()`,
      { timeoutMs: 7000 },
    );
    const result = await evalInPage(
      cdp,
      `(() => {
        const fx = window.__htmlPreviewFixture;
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

    // 搬自 6072e9be6 scripts/html-preview.test.mjs:353 & session-files.js:1191（LP-0347）：
    // 未声明 workspaceHtmlPreview（undefined / 初始 capabilities={}）及组件省略 allowHtmlPreview 时，必须默认关闭 HTML 隔离预览，绝不请求租约。
    let defaultProbeResult;
    await evalInPage(
      cdp,
      `(() => {
        const fx = window.__htmlPreviewFixture;
        const runtimeCalls = [];
        const unmountProbe = fx.mountDefaultProbe(async (input, init = {}) => {
          const url = typeof input === "string" ? input : input.url;
          const pathname = new URL(url, window.location.origin).pathname;
          const method = (init.method || "GET").toUpperCase();
          runtimeCalls.push({ method, pathname });
          const jsonResp = (data, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
          if (pathname === "/api/session") {
            return jsonResp({ ok: true, authenticated: true, transport: "remote", device: { id: "dev-omit-html" }, capabilities: {} });
          }
          if (pathname === "/api/workspace/preview" || pathname === "/api/workspace/file") {
            return jsonResp({ ok: true, kind: "text", path: "docs/undeclared.html", text: "<h1>remote</h1>", size: 15 });
          }
          if (pathname === "/api/workspace/html-preview-session") {
            return jsonResp({
              ok: true,
              leaseId: "should-not-issue",
              url: \`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/should-not-issue/docs/undeclared.html\`,
            });
          }
          return jsonResp({ ok: true });
        });
        const standaloneCalls = [];
        const unmountStandalone = fx.mountStandalone({
          initialTarget: { kind: "file", path: "temp/standalone-omit.html", threadId: "thread-omit-1" },
          hostDeps: {
            allowNonDesktopPreview: true,
            fetchImpl: async (input, init = {}) => {
              const url = typeof input === "string" ? input : input.url;
              const pathname = new URL(url, window.location.origin).pathname;
              standaloneCalls.push({ method: (init.method || "GET").toUpperCase(), pathname });
              const jsonResp = (data, status = 200) =>
                new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
              if (pathname === "/api/session") {
                return jsonResp({ transport: "desktop", device: { id: "dev-sa-omit" }, capabilities: { workspaceFilePreview: true } });
              }
              if (pathname === "/api/workspace/preview" || pathname === "/api/workspace/file") {
                return jsonResp({ ok: true, kind: "text", path: "temp/standalone-omit.html", text: "<h1>sa</h1>", size: 11 });
              }
              return jsonResp({ ok: true });
            },
          },
        });
        window.__defaultProbeTestState = { runtimeCalls, standaloneCalls, unmountProbe, unmountStandalone };
      })()`,
    );
    try {
      await waitForPageCondition(
        cdp,
        `(() => {
          const st = window.__defaultProbeTestState;
          const api = window.__defaultProbeApi;
          const standaloneFileView = document.querySelector('#standalone-preview-root [data-reader-view="file"]');
          return Boolean(
            api &&
              st?.runtimeCalls.some(c => c.pathname === "/api/session") &&
              st?.standaloneCalls.some(c => c.pathname === "/api/session") &&
              standaloneFileView,
          );
        })()`,
        { timeoutMs: 7000 },
      );

      // 1) 未传 allowHtmlPreview 的 WorkspaceReader 从文件树点击 HTML 文件，应保持源码模式不请求租约
      await evalInPage(
        cdp,
        `(() => {
          const api = window.__defaultProbeApi;
          api.probeStore.getState().setActiveSessionScope("thread:default-reader");
          api.probeStore.getState().openTab({ kind: "files" }, "thread:default-reader");
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `[...document.querySelectorAll('[data-probe="default-reader"] button')].some(b => b.textContent?.includes("default.html"))`,
        { timeoutMs: 7000 },
      );
      await evalInPage(
        cdp,
        `(() => {
          const readerEl = document.querySelector('[data-probe="default-reader"]');
          const fileRowBtn = [...(readerEl?.querySelectorAll("button") ?? [])].find(b => b.textContent?.includes("default.html"));
          fileRowBtn?.click();
        })()`,
      );
      await waitForPageCondition(
        cdp,
        `(() => {
          const tabs = window.__defaultProbeApi.probeStore.getState().sessions["thread:default-reader"]?.tabs ?? [];
          const tab = tabs.find(t => t.path === "docs/default.html");
          return Boolean(tab && tab.loadState === "ready");
        })()`,
        { timeoutMs: 7000 },
      );

      defaultProbeResult = await evalInPage(
        cdp,
        `(async () => {
          const fx = window.__htmlPreviewFixture;
          const api = window.__defaultProbeApi;
          const { runtimeCalls, standaloneCalls } = window.__defaultProbeTestState;
          const readerEl = document.querySelector('[data-probe="default-reader"]');
          const readerTabs = api.probeStore.getState().sessions["thread:default-reader"]?.tabs ?? [];
          const openedReaderTab = readerTabs.find(t => t.path === "docs/default.html");

          // 2) 未传 allowHtmlPreview 的 FileDetailView 不应渲染「预览」切换项
          const fileDetailEl = document.querySelector('[data-probe="default-file-detail"]');
          const fileDetailBtns = [...(fileDetailEl?.querySelectorAll("button, [role='radio']") ?? [])].map(b => b.textContent?.trim() || "");

          // 3) 未传 allowHtmlPreview 的 FilesTreeView 不应渲染 HTML 快捷预览按钮
          const filesTreeEl = document.querySelector('[data-probe="default-files-tree"]');
          const filesTreeQuickPreview = Boolean(filesTreeEl?.querySelector('[aria-label*="预览"]'));

          // 4) 未传 allowHtmlPreview 的 buildReaderFileContextMenuItems 不应包含 html-preview 项
          const ctxItems = fx.buildReaderFileContextMenuItems({
            target: { kind: "file", path: "docs/default.html" },
            isDesktopClient: true,
            onOpenInRightTab: () => {},
            onOpenHtmlPreview: () => {},
            copyText: () => {},
          });
          const hasCtxHtmlPreview = ctxItems.some(item => item.value === "html-preview");

          // 5) useWorkspaceRuntime 在服务端未声明 workspaceHtmlPreview（capabilities={}）时打开 HTML 应保持源码不请求租约
          api.readerStore.getState().setActiveSessionScope("thread:omit-cap");
          const rtTabId = await api.runtimeReader.openFileTab({ scopeKey: "thread:omit-cap", threadId: "omit-cap" }, "docs/undeclared.html");
          const rtTab = api.readerStore.getState().sessions["thread:omit-cap"]?.tabs.find(t => t.id === rtTabId);

          // 6) FilePreviewStandaloneApp 服务端省略 workspaceHtmlPreview 时应保持源码不请求租约
          const standaloneEl = document.querySelector("#standalone-preview-root");
          const standaloneFileView = standaloneEl?.querySelector('[data-reader-view="file"]');
          const standaloneBtns = [...(standaloneFileView?.querySelectorAll("button, [role='radio']") ?? [])].map(b => b.textContent?.trim() || "");

          return {
            openedReaderTabKind: openedReaderTab?.kind ?? null,
            readerIframeCount: readerEl?.querySelectorAll("iframe").length ?? -1,
            defaultPreviewReqs: api.getDefaultPreviewReqs(),
            fileDetailHasPreview: fileDetailBtns.includes("预览"),
            filesTreeQuickPreview,
            hasCtxHtmlPreview,
            rtTabKind: rtTab?.kind ?? null,
            rtPreviewLeaseCalls: runtimeCalls.filter(c => c.pathname === "/api/workspace/html-preview-session").length,
            standaloneHasFileView: Boolean(standaloneFileView),
            standaloneIframeCount: standaloneEl?.querySelectorAll("iframe").length ?? -1,
            standaloneHasPreviewToggle: standaloneBtns.includes("预览"),
            standalonePreviewLeaseCalls: standaloneCalls.filter(c => c.pathname === "/api/workspace/html-preview-session").length,
          };
        })()`,
      );
    } finally {
      await evalInPage(
        cdp,
        `(() => {
          const st = window.__defaultProbeTestState;
          if (st) {
            st.unmountStandalone?.();
            st.unmountProbe?.();
            delete window.__defaultProbeTestState;
          }
        })()`,
      ).catch(() => {});
    }

    assert.equal(defaultProbeResult.openedReaderTabKind, "file", "WorkspaceReader 缺省 allowHtmlPreview 时打开 HTML 必须保持源码模式");
    assert.equal(defaultProbeResult.readerIframeCount, 0, "WorkspaceReader 缺省 allowHtmlPreview 时不得创建 iframe");
    assert.deepEqual(defaultProbeResult.defaultPreviewReqs, [], "组件缺省 allowHtmlPreview 时绝不触发 HTML 预览加载");
    assert.equal(defaultProbeResult.fileDetailHasPreview, false, "FileDetailView 缺省 allowHtmlPreview 时不得显示 HTML 预览切换");
    assert.equal(defaultProbeResult.filesTreeQuickPreview, false, "FilesTreeView 缺省 allowHtmlPreview 时不得显示 HTML 快捷预览按钮");
    assert.equal(defaultProbeResult.hasCtxHtmlPreview, false, "ReaderFileContextMenu 缺省 allowHtmlPreview 时不得显示 HTML 预览菜单项");
    assert.equal(defaultProbeResult.rtTabKind, "file", "useWorkspaceRuntime 未声明 workspaceHtmlPreview 时打开 HTML 必须保持源码模式");
    assert.equal(defaultProbeResult.rtPreviewLeaseCalls, 0, "useWorkspaceRuntime 未声明 workspaceHtmlPreview 时绝不请求租约接口");
    assert.equal(defaultProbeResult.standaloneHasFileView, true, "独立预览窗省略 workspaceHtmlPreview 时必须保持源码视图");
    assert.equal(defaultProbeResult.standaloneIframeCount, 0, "独立预览窗省略 workspaceHtmlPreview 时不得创建 iframe");
    assert.equal(defaultProbeResult.standaloneHasPreviewToggle, false, "独立预览窗省略 workspaceHtmlPreview 时不得显示 HTML 预览切换");
    assert.equal(defaultProbeResult.standalonePreviewLeaseCalls, 0, "独立预览窗省略 workspaceHtmlPreview 时绝不请求租约接口");

    // AST 核对 WorkspaceRootApp 与 useWorkspaceRuntime 均严格按 === true 判定 workspaceHtmlPreview（禁止 !== false，抗排版与局部变量重构）
    const rootAppAst = parseTsxFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "WorkspaceRootApp.tsx"));
    const runtimeAst = parseTsxFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "runtime", "useWorkspaceRuntime.ts"));
    const isStrictTrueCapCheck = (expr, capName) => {
      const node = unwrapTsExpr(expr);
      if (node?.type !== "BinaryExpression" || node.operator !== "===") return false;
      const right = unwrapTsExpr(node.right);
      const left = unwrapTsExpr(node.left);
      return (
        right?.type === "Literal" &&
        right.value === true &&
        left?.type === "MemberExpression" &&
        getPropertyKeyName(left.property, left.computed, true) === capName
      );
    };
    const hasLooseNotFalseCheck = (program, capName) =>
      hasAstNode(program, node => {
        if (node.type !== "BinaryExpression" || node.operator !== "!==") return false;
        const right = unwrapTsExpr(node.right);
        const left = unwrapTsExpr(node.left);
        return (
          right?.type === "Literal" &&
          right.value === false &&
          left?.type === "MemberExpression" &&
          getPropertyKeyName(left.property, left.computed, true) === capName
        );
      });
    assert.equal(
      hasAstNode(
        rootAppAst.program,
        node =>
          node.type === "Property" &&
          getPropertyKeyName(node.key, node.computed, true) === "allowHtmlPreview" &&
          isStrictTrueCapCheck(node.value, "workspaceHtmlPreview"),
      ),
      true,
      "WorkspaceRootApp 必须严格以 workspaceHtmlPreview === true 传递 allowHtmlPreview",
    );
    assert.equal(hasLooseNotFalseCheck(rootAppAst.program, "workspaceHtmlPreview"), false, "WorkspaceRootApp 禁止使用 workspaceHtmlPreview !== false");
    assert.equal(
      hasAstNode(
        runtimeAst.program,
        node =>
          node.type === "Property" &&
          getPropertyKeyName(node.key, node.computed, true) === "workspaceHtmlPreview" &&
          isStrictTrueCapCheck(node.value, "workspaceHtmlPreview"),
      ),
      true,
      "useWorkspaceRuntime 必须严格以 workspaceHtmlPreview === true 透传能力开关",
    );
    assert.equal(hasLooseNotFalseCheck(runtimeAst.program, "workspaceHtmlPreview"), false, "useWorkspaceRuntime 禁止使用 workspaceHtmlPreview !== false");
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

test("HTML 预览租约签发失败及非法地址/空态降级操作：保留顶部预览/源码切换，降级态提供重试与浏览器打开（搬自 6072e9be6 scripts/html-preview.test.mjs:427 & LP-0187）", async () => {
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
        errBtns1.find(b => b.textContent?.includes("浏览器打开"))?.click();
        const opensAfterError = fx.getExternalOpens().map(item => ({ path: item.path, previewUrl: item.previewUrl ?? null }));

        // 重试成功恢复沙箱 iframe
        shouldFail = false;
        errBtns1.find(b => b.textContent?.includes("重试"))?.click();
        await new Promise(r => setTimeout(r, 80));
        const recoveredFrameSrc = document.querySelector('[data-reader-view="html-preview"] iframe')?.getAttribute("src") || "";

        // 再次失败后通过顶部「源码」分段切回源码视图，并确认错误容器已隐藏清除
        shouldFail = true;
        const tabId = fx.store.getState().sessions["thread:err-html"].activeTabId;
        fx.store.getState().updateTab(tabId, { htmlPreviewData: null, loadState: "error", errorMessage: "再次失败" }, "thread:err-html");
        await new Promise(r => setTimeout(r, 40));
        const errBox2 = document.querySelector(".session-files-html-error");
        const errBox2Btns = [...(errBox2?.querySelectorAll("button") ?? [])];
        const secondHasBrowser = errBox2Btns.some(b => b.textContent?.includes("浏览器打开"));
        const previewHost = document.querySelector('[data-reader-view="html-preview"]');
        [...(previewHost?.querySelectorAll("button, [role='radio']") ?? [])].find(b => b.textContent?.trim() === "源码")?.click();
        await new Promise(r => setTimeout(r, 80));
        const visibleErrAfterSource = [...document.querySelectorAll(".session-files-html-error")].some(el => {
          const keepalive = el.closest("[data-html-keepalive-tab]");
          return !keepalive || !keepalive.hidden;
        });
        const sourceText = document.querySelector('[data-reader-view="file"]')?.textContent || "";

        // 非法预览地址拦截态：提供「浏览器打开」而非「查看源码」
        const blockedRes = fx.store.getState().openTab(
          {
            kind: "html-preview",
            path: "temp/blocked.html",
            loadState: "ready",
            htmlPreviewData: { path: "temp/blocked.html", previewUrl: "http://127.0.0.1:45223/evil.html" },
          },
          "thread:err-html",
        );
        fx.store.getState().selectTab(blockedRes.tab.id, "thread:err-html");
        await new Promise(r => setTimeout(r, 60));
        const blockedHost = document.querySelector('[data-reader-view="html-preview"][data-file-path="temp/blocked.html"]');
        const blockedBodyBtns = [...(blockedHost?.querySelectorAll(".relative button") ?? [])];
        const blockedHasSource = blockedBodyBtns.some(b => b.textContent?.includes("查看源码"));
        const blockedHasBrowser = blockedBodyBtns.some(b => b.textContent?.includes("浏览器打开"));
        const opensBeforeBlocked = fx.getExternalOpens().length;
        blockedBodyBtns.find(b => b.textContent?.includes("浏览器打开"))?.click();
        const opensAfterBlocked = fx
          .getExternalOpens()
          .slice(opensBeforeBlocked)
          .map(item => ({ path: item.path, previewUrl: item.previewUrl ?? null }));

        // 空状态：提供「浏览器打开」而非「查看源码」
        const emptyRes = fx.store.getState().openTab(
          {
            kind: "html-preview",
            path: "temp/empty.html",
            loadState: "ready",
            htmlPreviewData: null,
          },
          "thread:err-html",
        );
        fx.store.getState().selectTab(emptyRes.tab.id, "thread:err-html");
        await new Promise(r => setTimeout(r, 60));
        const emptyHost = document.querySelector('[data-reader-view="html-preview"][data-file-path="temp/empty.html"]');
        const emptyBodyBtns = [...(emptyHost?.querySelectorAll(".relative button") ?? [])];
        const emptyHasSource = emptyBodyBtns.some(b => b.textContent?.includes("查看源码"));
        const emptyHasBrowser = emptyBodyBtns.some(b => b.textContent?.includes("浏览器打开"));
        const opensBeforeEmpty = fx.getExternalOpens().length;
        emptyBodyBtns.find(b => b.textContent?.includes("浏览器打开"))?.click();
        const opensAfterEmpty = fx
          .getExternalOpens()
          .slice(opensBeforeEmpty)
          .map(item => ({ path: item.path, previewUrl: item.previewUrl ?? null }));

        return {
          errText1,
          hasRetry,
          hasSource,
          hasBrowser,
          opensAfterError,
          recoveredFrameSrc,
          secondHasBrowser,
          visibleErrAfterSource,
          sourceText,
          blockedHasSource,
          blockedHasBrowser,
          opensAfterBlocked,
          emptyHasSource,
          emptyHasBrowser,
          opensAfterEmpty,
        };
      })()`,
    );

    assert.match(result.errText1, /不允许在 HTML 预览中访问该路径/);
    assert.equal(result.hasRetry, true);
    assert.equal(result.hasSource, false, "错误降级卡片不再显示查看源码按钮（LP-0187 用户裁决）");
    assert.equal(result.hasBrowser, true, "错误降级卡片必须显示浏览器打开按钮（LP-0187 用户裁决）");
    assert.deepEqual(result.opensAfterError, [{ path: "temp/demo.html", previewUrl: null }]);
    assert.match(result.recoveredFrameSrc, /\/preview\/recovered-\d+\/temp\/demo\.html$/);
    assert.equal(result.secondHasBrowser, true);
    assert.equal(result.visibleErrAfterSource, false, "切回源码后错误降级容器不得继续可见");
    assert.match(result.sourceText, /source fallback/);
    assert.equal(result.blockedHasSource, false, "非法地址拦截态不再显示查看源码按钮");
    assert.equal(result.blockedHasBrowser, true, "非法地址拦截态必须显示浏览器打开按钮");
    assert.deepEqual(result.opensAfterBlocked, [{ path: "temp/blocked.html", previewUrl: null }]);
    assert.equal(result.emptyHasSource, false, "暂无预览内容空态不再显示查看源码按钮");
    assert.equal(result.emptyHasBrowser, true, "暂无预览内容空态必须显示浏览器打开按钮");
    assert.deepEqual(result.opensAfterEmpty, [{ path: "temp/empty.html", previewUrl: null }]);
  });
});

test("独立预览窗 FilePreviewStandaloneApp HTML 预览降级态点击浏览器打开调用 /api/workspace/open-browser（LP-0187）", async () => {
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    const result = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        const requests = [];
        const unmount = fx.mountStandalone({
          initialTarget: { kind: "file", path: "temp/standalone.html", threadId: "thread-standalone-1" },
          hostDeps: {
            allowNonDesktopPreview: true,
            fetchImpl: async (input, init = {}) => {
              const url = typeof input === "string" ? input : input.url;
              const pathname = new URL(url, window.location.origin).pathname;
              const method = (init.method || "GET").toUpperCase();
              const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
              requests.push({ method, pathname, body });
              const jsonResp = (data, status = 200) =>
                new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
              if (pathname === "/api/session") {
                return jsonResp({
                  transport: "desktop",
                  device: { id: "dev-standalone-1" },
                  capabilities: { workspaceFilePreview: true, workspaceHtmlPreview: true },
                });
              }
              if (pathname === "/api/workspace/preview" || pathname === "/api/workspace/file") {
                return jsonResp({ ok: true, kind: "text", path: "temp/standalone.html", text: "<h1>standalone</h1>", size: 19 });
              }
              if (pathname === "/api/workspace/html-preview-session" && method === "POST") {
                return jsonResp({ ok: false, message: "租约签发被拒绝" }, 403);
              }
              if (pathname === "/api/workspace/open-browser" && method === "POST") {
                return jsonResp({ ok: true });
              }
              return jsonResp({ ok: true });
            },
          },
        });
        try {
          await new Promise(r => setTimeout(r, 200));
          const standalone = document.querySelector("#standalone-preview-root");
          const errBox = standalone?.querySelector(".session-files-html-error");
          const btns = [...(errBox?.querySelectorAll("button") ?? [])];
          const hasRetry = btns.some(b => b.textContent?.includes("重试"));
          const hasSource = btns.some(b => b.textContent?.includes("查看源码"));
          const browserBtn = btns.find(b => b.textContent?.includes("浏览器打开"));
          browserBtn?.click();
          await new Promise(r => setTimeout(r, 80));
          // 在独立预览窗内切到源码再核验正常展示源码内容
          const sourceSeg = [...(standalone?.querySelectorAll("button, [role='radio']") ?? [])].find(b => b.textContent?.trim() === "源码");
          sourceSeg?.click();
          await new Promise(r => setTimeout(r, 120));
          const standaloneSourceText = standalone?.querySelector('[data-reader-view="file"]')?.textContent || "";
          return {
            hasErrBox: Boolean(errBox),
            hasRetry,
            hasSource,
            hasBrowser: Boolean(browserBtn),
            standaloneSourceText,
            openBrowserCalls: requests.filter(r => r.pathname === "/api/workspace/open-browser"),
          };
        } finally {
          unmount();
        }
      })()`,
    );

    assert.equal(result.hasErrBox, true, "独立预览窗租约失败应展示错误降级卡片");
    assert.equal(result.hasRetry, true);
    assert.equal(result.hasSource, false, "独立预览窗错误降级卡片不得保留查看源码按钮");
    assert.equal(result.hasBrowser, true, "独立预览窗错误降级卡片必须提供浏览器打开按钮");
    assert.match(result.standaloneSourceText, /standalone/, "独立预览窗原地切到源码后必须正常展示源码内容");
    assert.equal(result.openBrowserCalls.length, 1, "点击浏览器打开必须调用 POST /api/workspace/open-browser");
    assert.equal(result.openBrowserCalls[0].method, "POST");
    assert.deepEqual(result.openBrowserCalls[0].body, {
      threadId: "thread-standalone-1",
      path: "temp/standalone.html",
    });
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

  // fix4 G1-E（LP-0347）：runtimeTransport 收到 keepalive: true（如 pagehide DELETE 撤销租约）必须绕过 scheduleRequest 直发 fetch，避免被 request-scheduler 窗口卸载守卫拒收
  const { createFetchRuntimeTransport } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts");
  let schedulerCalled = 0;
  const keepaliveFetches = [];
  const transport = createFetchRuntimeTransport({
    scheduleRequest: async () => {
      schedulerCalled += 1;
      throw Object.assign(new Error("窗口已卸载"), { name: "AbortError" });
    },
    fetchImpl: async (url, init = {}) => {
      keepaliveFetches.push({ url, method: init.method, keepalive: Boolean(init.keepalive) });
      return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  await transport.request("/api/workspace/html-preview-session/lru-lease-1", { method: "DELETE", keepalive: true, preferWsRead: false });
  assert.equal(schedulerCalled, 0, "keepalive: true 请求必须绕过 scheduleRequest 防止 pagehide 期间被卸载守卫拒收");
  assert.deepEqual(keepaliveFetches, [{ url: "/api/workspace/html-preview-session/lru-lease-1", method: "DELETE", keepalive: true }]);

  // 搬自 6072e9be6 scripts/html-preview.test.mjs:492-616（LP-0347）：
  // 真实 React DOM 验证 3 槽 LRU 淘汰挂起占位（/挂起/）、切回自动重建并淘汰次老标签、pagehide 触发 keepalive DELETE 与单标签关闭销毁 iframe。
  await withHtmlFixtureBrowser(async ({ cdp }) => {
    let domRes;
    await evalInPage(
      cdp,
      `(() => {
        const fx = window.__htmlPreviewFixture;
        const revokedCalls = [];
        const keepaliveRevoked = [];
        let seq = 0;
        const unmount = fx.mountLruDomHarness(async (input, init = {}) => {
          const url = typeof input === "string" ? input : input.url;
          const pathname = new URL(url, window.location.origin).pathname;
          const method = (init.method || "GET").toUpperCase();
          const jsonResp = (data, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
          if (pathname === "/api/workspace/html-preview-session" && method === "POST") {
            seq += 1;
            const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
            const leaseId = \`lru-lease-\${seq}\`;
            return jsonResp({
              ok: true,
              leaseId,
              origin: \`http://elves-preview-${VALID_HEX_40}.localhost:45223\`,
              url: \`http://elves-preview-${VALID_HEX_40}.localhost:45223/preview/\${leaseId}/\${body.path || "page.html"}\`,
            });
          }
          if (pathname.startsWith("/api/workspace/html-preview-session/") && method === "DELETE") {
            if (init.keepalive) keepaliveRevoked.push(pathname);
            revokedCalls.push({ pathname, keepalive: Boolean(init.keepalive) });
            return jsonResp({ ok: true, removed: true });
          }
          return jsonResp({ ok: true });
        });
        window.__lruDomTestState = { unmount, revokedCalls, keepaliveRevoked, tabIds: [], frame2Ref: null, frame3Ref: null, extraId: null, extraFrame: null };
      })()`,
    );
    try {
      await waitForPageCondition(cdp, `Boolean(window.__lruDomApi && document.querySelector("#lru-dom-root"))`, { timeoutMs: 7000 });
      for (let i = 1; i <= 4; i += 1) {
        const openedId = await evalInPage(
          cdp,
          `(async () => {
            const { store: lruStore, controller: lruController } = window.__lruDomApi;
            const scopeKey = ${JSON.stringify(`thread:lru-${i}`)};
            lruStore.getState().setActiveSessionScope(scopeKey);
            const id = await lruController.openHtmlPreviewTab({ scopeKey, threadId: ${JSON.stringify(`lru-${i}`)} }, ${JSON.stringify(`temp/page-${i}.html`)});
            window.__lruDomTestState.tabIds.push({ scopeKey, id });
            return id;
          })()`,
        );
        await waitForPageCondition(
          cdp,
          `Boolean(document.querySelector(\`#lru-dom-root [data-html-keepalive-tab=\${JSON.stringify(${JSON.stringify(openedId)})}] iframe\`))`,
          { timeoutMs: 7000 },
        );
      }
      await waitForPageCondition(
        cdp,
        `(() => {
          const root = document.querySelector("#lru-dom-root");
          const tabIds = window.__lruDomTestState.tabIds;
          const slotOf = id => root?.querySelector(\`[data-html-keepalive-tab="\${id}"]\`) ?? null;
          const s0 = slotOf(tabIds[0].id);
          return Boolean(
            root &&
              root.querySelectorAll("iframe").length === 3 &&
              s0 &&
              s0.getAttribute("data-html-suspended") === "true" &&
              !s0.querySelector("iframe") &&
              slotOf(tabIds[1].id)?.querySelector("iframe") &&
              slotOf(tabIds[2].id)?.querySelector("iframe") &&
              slotOf(tabIds[3].id)?.querySelector("iframe"),
          );
        })()`,
        { timeoutMs: 7000 },
      );

      const after4 = await evalInPage(
        cdp,
        `(() => {
          const st = window.__lruDomTestState;
          const { store: lruStore } = window.__lruDomApi;
          const root = document.querySelector("#lru-dom-root");
          const slotOf = id => root?.querySelector(\`[data-html-keepalive-tab="\${id}"]\`) ?? null;
          const slot0Before = slotOf(st.tabIds[0].id);
          const slot1Before = slotOf(st.tabIds[1].id);
          const slot2Before = slotOf(st.tabIds[2].id);
          const slot3Before = slotOf(st.tabIds[3].id);
          st.frame2Ref = slot2Before?.querySelector("iframe") ?? null;
          st.frame3Ref = slot3Before?.querySelector("iframe") ?? null;
          const snapshot = {
            totalIframes: root?.querySelectorAll("iframe").length ?? -1,
            slot0Exists: Boolean(slot0Before),
            slot0Iframe: Boolean(slot0Before?.querySelector("iframe")),
            slot0Suspended: slot0Before?.getAttribute("data-html-suspended"),
            slot0Text: slot0Before?.textContent?.trim() || "",
            slot1Iframe: Boolean(slot1Before?.querySelector("iframe")),
            slot2Iframe: Boolean(slot2Before?.querySelector("iframe")),
            slot3Iframe: Boolean(slot3Before?.querySelector("iframe")),
          };
          // 切回最老被淘汰标签 tabs[0]：自动重建 iframe，淘汰次老隐藏标签 tabs[1]，tabs[2]/tabs[3] 原 iframe 不重建
          lruStore.getState().setActiveSessionScope(st.tabIds[0].scopeKey);
          lruStore.getState().selectTab(st.tabIds[0].id, st.tabIds[0].scopeKey);
          return snapshot;
        })()`,
      );

      await waitForPageCondition(
        cdp,
        `(() => {
          const root = document.querySelector("#lru-dom-root");
          const tabIds = window.__lruDomTestState.tabIds;
          const slotOf = id => root?.querySelector(\`[data-html-keepalive-tab="\${id}"]\`) ?? null;
          const s0 = slotOf(tabIds[0].id);
          const s1 = slotOf(tabIds[1].id);
          return Boolean(
            root &&
              root.querySelectorAll("iframe").length === 3 &&
              s0?.querySelector("iframe") &&
              s0.getAttribute("data-html-suspended") === "false" &&
              s1 &&
              !s1.querySelector("iframe") &&
              s1.getAttribute("data-html-suspended") === "true",
          );
        })()`,
        { timeoutMs: 7000 },
      );

      const afterRevisit = await evalInPage(
        cdp,
        `(() => {
          const st = window.__lruDomTestState;
          const root = document.querySelector("#lru-dom-root");
          const slotOf = id => root?.querySelector(\`[data-html-keepalive-tab="\${id}"]\`) ?? null;
          const slot0After = slotOf(st.tabIds[0].id);
          const slot1After = slotOf(st.tabIds[1].id);
          const slot2After = slotOf(st.tabIds[2].id);
          const slot3After = slotOf(st.tabIds[3].id);
          const snapshot = {
            totalIframes: root?.querySelectorAll("iframe").length ?? -1,
            slot0Iframe: Boolean(slot0After?.querySelector("iframe")),
            slot0Suspended: slot0After?.getAttribute("data-html-suspended"),
            slot1Exists: Boolean(slot1After),
            slot1Iframe: Boolean(slot1After?.querySelector("iframe")),
            slot1Suspended: slot1After?.getAttribute("data-html-suspended"),
            slot1Text: slot1After?.textContent?.trim() || "",
            slot2SameFrame: slot2After?.querySelector("iframe") === st.frame2Ref && Boolean(st.frame2Ref),
            slot3SameFrame: slot3After?.querySelector("iframe") === st.frame3Ref && Boolean(st.frame3Ref),
          };
          // 模拟 pagehide 卸载：触发 keepalive DELETE 撤销全部 4 个活跃预览租约
          window.dispatchEvent(new Event("pagehide"));
          return snapshot;
        })()`,
      );

      await waitForPageCondition(cdp, `window.__lruDomTestState.keepaliveRevoked.length === 4`, { timeoutMs: 7000 });
      const keepaliveAfterPageHide = await evalInPage(
        cdp,
        `(async () => {
          const st = window.__lruDomTestState;
          const keepaliveSnapshot = [...st.keepaliveRevoked];
          // 单独打开第 5 个标签并关闭：立即销毁 iframe 且调用 DELETE 撤销租约
          const { store: lruStore, controller: lruController } = window.__lruDomApi;
          lruStore.getState().setActiveSessionScope("thread:lru-extra");
          st.extraId = await lruController.openHtmlPreviewTab({ scopeKey: "thread:lru-extra", threadId: "lru-extra" }, "temp/extra.html");
          return keepaliveSnapshot;
        })()`,
      );

      await waitForPageCondition(
        cdp,
        `(() => {
          const root = document.querySelector("#lru-dom-root");
          const id = window.__lruDomTestState.extraId;
          return Boolean(id && root?.querySelector(\`[data-html-keepalive-tab="\${id}"] iframe\`));
        })()`,
        { timeoutMs: 7000 },
      );

      const extraHadFrame = await evalInPage(
        cdp,
        `(() => {
          const st = window.__lruDomTestState;
          const { store: lruStore } = window.__lruDomApi;
          const root = document.querySelector("#lru-dom-root");
          const extraSlotBefore = root?.querySelector(\`[data-html-keepalive-tab="\${st.extraId}"]\`) ?? null;
          st.extraFrame = extraSlotBefore?.querySelector("iframe") ?? null;
          lruStore.getState().closeTab(st.extraId, "thread:lru-extra");
          return Boolean(st.extraFrame);
        })()`,
      );

      await waitForPageCondition(
        cdp,
        `(() => {
          const st = window.__lruDomTestState;
          const root = document.querySelector("#lru-dom-root");
          const slot = root?.querySelector(\`[data-html-keepalive-tab="\${st.extraId}"]\`);
          const revokedExtra = st.revokedCalls.some(c => c.pathname === "/api/workspace/html-preview-session/lru-lease-5");
          return !slot && !st.extraFrame?.isConnected && revokedExtra;
        })()`,
        { timeoutMs: 7000 },
      );

      const extraAfterClose = await evalInPage(
        cdp,
        `(() => {
          const st = window.__lruDomTestState;
          const root = document.querySelector("#lru-dom-root");
          return {
            extraFrameConnectedAfterClose: Boolean(st.extraFrame?.isConnected),
            extraSlotAfterClose: Boolean(root?.querySelector(\`[data-html-keepalive-tab="\${st.extraId}"]\`)),
            revokedPaths: st.revokedCalls.map(c => c.pathname),
          };
        })()`,
      );

      domRes = {
        after4,
        afterRevisit,
        keepaliveAfterPageHide,
        extraHadFrame,
        ...extraAfterClose,
      };
    } finally {
      await evalInPage(
        cdp,
        `(() => {
          const st = window.__lruDomTestState;
          if (st) {
            st.unmount?.();
            delete window.__lruDomTestState;
          }
        })()`,
      ).catch(() => {});
    }

    assert.equal(domRes.after4.totalIframes, 3, "DOM 中同时保活的活跃 HTML iframe 最多 3 个");
    assert.equal(domRes.after4.slot0Exists, true, "超出上限 3 后最老隐藏标签应保留挂起占位容器");
    assert.equal(domRes.after4.slot0Iframe, false, "超出上限 3 后最老隐藏标签 iframe 应被回收");
    assert.equal(domRes.after4.slot0Suspended, "true");
    assert.match(domRes.after4.slot0Text, /挂起/);
    assert.equal(domRes.after4.slot1Iframe, true);
    assert.equal(domRes.after4.slot2Iframe, true);
    assert.equal(domRes.after4.slot3Iframe, true);

    assert.equal(domRes.afterRevisit.totalIframes, 3, "切回被淘汰标签后 DOM 中仍应维持最多 3 个活跃 iframe");
    assert.equal(domRes.afterRevisit.slot0Iframe, true, "切回被淘汰标签后应自动重建 iframe");
    assert.equal(domRes.afterRevisit.slot0Suspended, "false");
    assert.equal(domRes.afterRevisit.slot1Exists, true, "重建后次老隐藏标签应进入挂起占位");
    assert.equal(domRes.afterRevisit.slot1Iframe, false, "重建后应淘汰下一个最老隐藏标签保持上限 3");
    assert.equal(domRes.afterRevisit.slot1Suspended, "true");
    assert.match(domRes.afterRevisit.slot1Text, /挂起/);
    assert.equal(domRes.afterRevisit.slot2SameFrame, true, "未淘汰标签 tabs[2] 必须复用原 iframe 不重建");
    assert.equal(domRes.afterRevisit.slot3SameFrame, true, "未淘汰标签 tabs[3] 必须复用原 iframe 不重建");

    assert.equal(domRes.keepaliveAfterPageHide.length, 4, "pagehide 应为全部 4 个活跃预览触发 keepalive 租约撤销");
    assert.equal(domRes.extraHadFrame, true);
    assert.equal(domRes.extraFrameConnectedAfterClose, false, "关闭单标签后原 iframe 必须立即从 DOM 销毁");
    assert.equal(domRes.extraSlotAfterClose, false, "关闭单标签后对应保活容器必须移除");
    assert.ok(domRes.revokedPaths.includes("/api/workspace/html-preview-session/lru-lease-5"), "关闭单标签必须立即 DELETE 撤销租约");
  });
});

// 注：后端 `crates/elves-harness/src/http_api.rs:879-919` 对隔离 Host 访问 /api/* 返回 403、主 Host 访问 /preview/* 返回 403
// 以及服务端响应头下发逻辑，由 Rust 端 `crates/elves-harness/src/workspace/html_preview_tests.rs` 的
// `desktop_html_preview_end_to_end_isolation_assets_and_revocation` 承担真实端到端校验。
// 本用例在真实无头 Chromium 中验证三项浏览器与前端行为：
// 1) React `WorkspaceReader` + `HtmlPreviewView` 渲染的 `<iframe sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer">`
//    在跨源隔离场景下的真实浏览器边界（跨目录资源、独立存储、Cookie 隔离、父窗口阻断、alert/top 导航沙箱拦截）；
// 2) 真实无头 Chromium 收到隔离预览响应头 `Content-Security-Policy: ... connect-src 'self'` 后，在浏览器层拦截跨源访问主站 API（`mainApiBlocked === true` 且 `serverLog.mainApiHits === 0`）；
// 3) 前端 `createReaderController.openHtmlPreviewTab` + `HtmlPreviewView` 面对 HTTP 403 租约拒绝响应时的降级卡片行为（仅验证前端处理 403 响应，不冒充 Rust 后端策略校验）。
test("真实无头 Chromium 验证隔离源 iframe 沙箱与 CSP 跨源 API 阻断边界及前端处理 403 租约拒绝响应", async () => {
  const exe = await findHeadlessBrowserExecutable();
  assert.ok(exe, "必须存在可用无头浏览器以执行真实隔离源沙箱边界验证");

  const leaseId = "lease-chromium-e2e";
  const serverLog = { previewCookies: [], mainApiHits: 0, forbiddenLeaseRequests: 0 };
  const routes = await getHtmlFixtureRoutes();

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || "").toLowerCase();
    const port = server.address().port;
    const previewHost = `elves-preview-${VALID_HEX_40}.localhost:${port}`;
    const url = new URL(req.url || "/", `http://${host || `127.0.0.1:${port}`}`);

    if (host === previewHost) {
      serverLog.previewCookies.push(req.headers.cookie || "");
      // 保留与后端对齐的预览响应头 CSP（connect-src 'self' 等），由真实 Chromium 浏览器执行跨源访问主站 API 拦截验证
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
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (url.pathname === "/api/workspace/html-preview-session" && req.method === "POST") {
      serverLog.forbiddenLeaseRequests += 1;
      res.writeHead(403, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: false, error: "隔离预览来源不允许访问该路径" }));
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

    // 1) 经真实 React WorkspaceReader + HtmlPreviewView 挂载隔离源 iframe，核验真实 DOM 沙箱属性与跨源隔离边界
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
    const iframeAttrs = await evalInPage(
      cdp,
      `(() => {
        const frame = document.querySelector('[data-reader-view="html-preview"] iframe');
        return frame ? { sandbox: frame.getAttribute("sandbox"), referrerPolicy: frame.getAttribute("referrerpolicy") } : null;
      })()`,
    );
    assert.deepEqual(iframeAttrs, {
      sandbox: "allow-scripts allow-same-origin allow-forms",
      referrerPolicy: "no-referrer",
    });

    const report = await evalInPage(cdp, "window.__report");
    assert.ok(report, "隔离源 iframe 未在超时内完成渲染并上报实测结果");
    assert.equal(report.origin, `http://elves-preview-${VALID_HEX_40}.localhost:${port}`);
    assert.equal(report.cssBg, "rgb(18, 52, 86)");
    assert.equal(report.relativeFetchOk, true);
    assert.equal(report.relativeFetchCount, 42);
    assert.equal(report.localStorageOk, true);
    assert.equal(report.cookie, "");
    assert.ok(serverLog.previewCookies.length > 0 && serverLog.previewCookies.every(cookie => cookie === ""));
    assert.equal(report.parentBlocked, true);
    assert.equal(report.mainApiBlocked, true, "预览页 CSP connect-src 'self' 必须由真实浏览器拦截跨源访问主站 API");
    assert.equal(serverLog.mainApiHits, 0, "浏览器 CSP 阻断跨源请求后主站 /api/session 不得收到任何请求");
    assert.equal(report.alertNonBlocking, true);
    assert.equal(report.topNavBlocked, true);
    assert.equal(report.mainHref, `http://127.0.0.1:${port}/`);

    // 2) 经真实浏览器 fetch + createReaderController.openHtmlPreviewTab + HtmlPreviewView 验证前端收到真实 HTTP 403 响应时的降级行为
    const forbiddenResult = await evalInPage(
      cdp,
      `(async () => {
        const fx = window.__htmlPreviewFixture;
        const unmount = fx.mountLruDomHarness(window.fetch.bind(window));
        try {
          await new Promise(r => setTimeout(r, 40));
          const { store, controller } = window.__lruDomApi;
          store.getState().setActiveSessionScope("thread:forbidden-403");
          const tabId = await controller.openHtmlPreviewTab(
            { scopeKey: "thread:forbidden-403", threadId: "forbidden-403" },
            "temp/forbidden.html",
          );
          await new Promise(r => setTimeout(r, 80));
          const root = document.getElementById("lru-dom-root");
          const tab = store.getState().sessions["thread:forbidden-403"]?.tabs.find(t => t.path === "temp/forbidden.html") ?? null;
          const errBox = root?.querySelector(".session-files-html-error");
          const errBtns = [...(errBox?.querySelectorAll("button") ?? [])].map(b => b.textContent?.trim() || "");
          const modeBtns = [...(root?.querySelectorAll('[data-reader-view="html-preview"] .session-tools-detail-controls button, [role="radio"]') ?? [])].map(
            b => b.textContent?.trim() || "",
          );
          return {
            returnedTabId: tabId,
            loadState: tab?.loadState ?? null,
            errorMessage: tab?.errorMessage ?? "",
            iframeCount: root?.querySelectorAll("iframe").length ?? -1,
            errText: errBox?.textContent || "",
            errBtns,
            modeBtns,
          };
        } finally {
          unmount();
        }
      })()`,
    );
    assert.equal(serverLog.forbiddenLeaseRequests, 1, "前端必须真实向 /api/workspace/html-preview-session 发出租约请求");
    assert.equal(forbiddenResult.returnedTabId, null, "租约 403 拒绝后 openHtmlPreviewTab 应返回 null（requireLoadResult）");
    assert.equal(forbiddenResult.loadState, "error", "收到真实 HTTP 403 后预览标签必须进入 error 态");
    assert.match(forbiddenResult.errorMessage, /隔离预览来源不允许访问该路径/, "403 响应中的服务端错误文案必须透传到前端状态");
    assert.equal(forbiddenResult.iframeCount, 0, "403 拒绝后绝不得挂载未授权预览 iframe");
    assert.match(forbiddenResult.errText, /隔离预览来源不允许访问该路径/, "降级错误卡片应渲染真实 403 报错信息");
    assert.ok(forbiddenResult.errBtns.includes("重试"), "403 降级态应保留重试操作");
    assert.ok(forbiddenResult.modeBtns.includes("源码"), "403 降级态顶部应保留预览/源码切换");
  } finally {
    try {
      cdp?.close();
    } catch {}
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
