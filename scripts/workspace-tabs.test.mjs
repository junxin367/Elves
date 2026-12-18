// 工作区右侧多标签阅读器全量断言回归（覆盖 6072e9be6 scripts/workspace-tabs.test.mjs 全部 94 个用例，
// 以及 harness-ui-state 03/08/16 中归属右侧阅读器、关联会话菜单、富表格/文档、音视频媒体与独立预览窗的核心用例）：
// - 真实无头 Chromium 渲染新版 React 组件（WorkspaceReader / ReaderTabBar / ReaderListViews / ReaderContentViews /
//   MediaAndImagePreviewers / MediaLightboxDialogs / RichFilePreviewers / ReaderExtensionViews / SideSessionMenu /
//   ReaderFileContextMenu / FilePreviewStandaloneApp）；
// - Node 侧直测 Store / Models / session-status / PanelPushController / 样式与协议契约。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES } from "./harness-browser-static-server.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");
const WORKSPACE_SRC_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace", "src");

const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
const sessionStatusMod = await importWorkspaceModule("assets/harness/session-status.js");
const motionMod = await importWorkspaceModule("packages/elves-ui/src/lib/motion.ts");
const panelPushMod = await importWorkspaceModule("apps/elves-workspace/src/engines/panel/panelPushController.ts");
const attachmentsMod = await importWorkspaceModule("apps/elves-workspace/src/engines/markdown/attachments.ts");

const {
  CHANGES_CACHE_MEMORY_LIMIT_BYTES,
  MAX_DIFF_TEXT_BYTES,
  READER_DEFAULT_WIDTH,
  READER_MAX_WIDTH,
  READER_MIN_WIDTH,
  buildDiffTargetKey,
  buildSessionScopeKey,
  buildTabDedupeKey,
  clampReaderWidth,
  clearDiffWrapPreferences,
  createChangesLruCache,
  createDiffRequestGuard,
  createReaderStore,
  deriveTabTitle,
  displayWorkspaceName,
  displayWorkspacePath,
  formatDurationCompact,
  formatSubagentStatusText,
  groupChangesByRepository,
  guardDiffTextLimit,
  isDiffContentMatchingTab,
  isSafeImageSourceUrl,
  isSafeMediaStreamUrl,
  isValidReaderThreadId,
  mergeSideSessionMenuSnapshot,
  normalizeReaderPath,
  readDiffWrapPreference,
  resolveRelativeFileLink,
  resolveSideThreadStatusBadge,
  validRichFilePreview,
  validWorkspaceMediaPath,
  validWorkspaceMediaPosterPath,
  writeDiffWrapPreference,
} = readerStoreMod;

const { normalizeSessionStatus, sessionAttentionState, sessionStatusPresentation } = sessionStatusMod;
const { MOTION_ENTER_MS, MOTION_EXIT_MS, MOTION_EXIT_RATIO, computePanelExitDurationMs } = motionMod;
const { createPanelPushController } = panelPushMod;
const { safeInlineImageSource } = attachmentsMod;

const VIRTUAL_ENTRY_ID = "\0virtual:workspace-tabs-fixture.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@elves/ui/styles/workspace.css";
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "@elves/ui";
import {
  MediaFilePreviewer,
  RichDocumentPreviewer,
  SharedImageLightbox,
  SharedVideoLightbox,
  SideSessionMenu,
  SpreadsheetPreviewer,
  WorkspaceReader,
  closeActiveMediaPreviews,
  computeSideMenuBounds,
  createReaderStore,
  resolveVisibleBackgroundTasks,
  type ReaderBackgroundTaskItem,
  type ReaderFileContent,
  type ReaderLauncherCapabilities,
  type ReaderSessionSlotContext,
  type ReaderTab,
  type SideSessionMenuProps,
  type SideSessionMenuSnapshot,
} from "@/workspace/reader/index";
import {
  PREVIEW_APPEARANCE_KEY,
  PREVIEW_COLOR_TOKENS,
  PREVIEW_FONT_TOKENS,
  PREVIEW_SIZE_TOKENS,
  applyStoredPreviewAppearance,
  isAllowedStandaloneMediaSource,
  parseStandalonePreviewTarget,
} from "@/workspace/FilePreviewStandaloneApp";

function ProbeSessionPane({
  ctx,
  kind,
  onEvent,
}: {
  ctx: ReaderSessionSlotContext;
  kind: "side" | "subagent";
  onEvent: (ev: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    onEventRef.current({ type: "mount", kind, threadId: ctx.threadId, scopeKey: ctx.scopeKey });
    return () => {
      onEventRef.current({ type: "unmount", kind, threadId: ctx.threadId, scopeKey: ctx.scopeKey });
    };
  }, [ctx.scopeKey, ctx.threadId, kind]);

  useEffect(() => {
    onEventRef.current({ type: "visible", kind, threadId: ctx.threadId, scopeKey: ctx.scopeKey, visible: ctx.visible });
  }, [ctx.scopeKey, ctx.threadId, ctx.visible, kind]);

  return (
    <div data-probe-pane={kind} data-probe-thread={ctx.threadId} data-probe-visible={String(ctx.visible)}>
      <div style={{ display: "flex", gap: 6, padding: 6 }}>
        <textarea
          data-probe-draft={ctx.threadId}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          aria-label="侧边草稿"
        />
        <button
          type="button"
          data-probe-open-file={ctx.threadId}
          onClick={() => ctx.onOpenFile?.("src/shared.ts", 42)}
        >
          打开引用文件
        </button>
        <button
          type="button"
          data-probe-open-cross-project={ctx.threadId}
          onClick={() => ctx.onOpenFile?.("src/shared.ts", 7, "proj-cross")}
        >
          打开跨项目文件
        </button>
      </div>
      <div
        ref={scrollRef}
        data-probe-scroll={ctx.threadId}
        style={{ height: 120, overflowY: "auto" }}
      >
        <div style={{ height: 1400 }}>pane-body-{ctx.threadId}</div>
      </div>
    </div>
  );
}

function WorkspaceTabsFixtureApp() {
  const [store] = useState(() => createReaderStore({ storage: null }));
  const [isMobile, setIsMobile] = useState(false);
  const [isAndroid, setIsAndroid] = useState(false);
  const [isDesktopClient, setIsDesktopClient] = useState(true);
  const [authEpoch, setAuthEpoch] = useState(1);
  const [maxAvailableWidth, setMaxAvailableWidth] = useState<number | undefined>(undefined);
  const [connected, setConnected] = useState(true);
  const [readOnly, setReadOnly] = useState(false);
  const [launcherCaps, setLauncherCaps] = useState<ReaderLauncherCapabilities>({
    hasTarget: true,
    canCreateSide: true,
    subagentsEnabled: true,
    taskScopeSupported: true,
    connected: true,
  });

  // 独立受控测点：图片灯箱、视频全屏、关联会话菜单、富文档/表格
  const [standaloneImageModal, setStandaloneImageModal] = useState<{
    open: boolean;
    src: string;
    alt: string;
    sourceOwner?: string;
    allowSvg?: boolean;
    isDiagram?: boolean;
    loadDelayMs?: number;
    loadTimeoutMs?: number;
  }>({ open: false, src: "", alt: "" });

  const [standaloneVideoModal, setStandaloneVideoModal] = useState<{
    open: boolean;
    src: string;
    title: string;
    initialTime?: number;
    autoplay?: boolean;
  }>({ open: false, src: "", title: "" });

  const [menuProps, setMenuProps] = useState<SideSessionMenuProps | null>(null);
  const [extraView, setExtraView] = useState<"none" | "spreadsheet" | "document" | "media">("none");
  const [extraFileData, setExtraFileData] = useState<ReaderFileContent | null>(null);
  const [extraMediaKind, setExtraMediaKind] = useState<"video" | "audio">("video");
  const [extraMediaVisible, setExtraMediaVisible] = useState(true);

  const logsRef = useRef({
    paneEvents: [] as Array<Record<string, unknown>>,
    loadCalls: [] as Array<Record<string, unknown>>,
    chatWheelCount: 0,
    chatEscapeCount: 0,
    stopCalls: [] as Array<string>,
    copiedTexts: [] as Array<string>,
    videoResumes: [] as Array<number | undefined>,
    bgSynced: [] as Array<ReadonlyArray<ReaderBackgroundTaskItem>>,
    createSideCalls: 0,
  });

  const fileResponderRef = useRef<(path: string, ctx: Record<string, unknown>) => Promise<ReaderFileContent>>(async filePath => ({
    path: filePath,
    text: Array.from({ length: 60 }, (_, idx) => \`line \${idx + 1} of \${filePath}\`).join("\\n"),
    size: 1024,
  }));

  useEffect(() => {
    const api = {
      store,
      setIsMobile,
      setIsAndroid,
      setIsDesktopClient,
      setAuthEpoch,
      setMaxAvailableWidth,
      setConnected,
      setReadOnly,
      setLauncherCaps,
      setStandaloneImageModal,
      setStandaloneVideoModal,
      setMenuProps,
      setExtraView,
      setExtraFileData,
      setExtraMediaKind,
      setExtraMediaVisible,
      setFileResponder: (fn: (path: string, ctx: Record<string, unknown>) => Promise<ReaderFileContent>) => {
        fileResponderRef.current = fn;
      },
      getLogs: () => ({
        ...logsRef.current,
        paneEvents: [...logsRef.current.paneEvents],
        loadCalls: [...logsRef.current.loadCalls],
        stopCalls: [...logsRef.current.stopCalls],
        copiedTexts: [...logsRef.current.copiedTexts],
        videoResumes: [...logsRef.current.videoResumes],
        bgSynced: [...logsRef.current.bgSynced],
      }),
      clearLogs: () => {
        logsRef.current.paneEvents = [];
        logsRef.current.loadCalls = [];
        logsRef.current.chatWheelCount = 0;
        logsRef.current.chatEscapeCount = 0;
        logsRef.current.stopCalls = [];
        logsRef.current.copiedTexts = [];
        logsRef.current.videoResumes = [];
        logsRef.current.bgSynced = [];
        logsRef.current.createSideCalls = 0;
      },
      closeActiveMediaPreviews,
      computeSideMenuBounds,
      resolveVisibleBackgroundTasks,
      standaloneHelpers: {
        PREVIEW_APPEARANCE_KEY,
        COLOR_COUNT: PREVIEW_COLOR_TOKENS.size,
        SIZE_COUNT: PREVIEW_SIZE_TOKENS.size,
        FONT_COUNT: PREVIEW_FONT_TOKENS.size,
        applyStoredPreviewAppearance,
        isAllowedStandaloneMediaSource,
        parseStandalonePreviewTarget,
      },
    };
    (window as unknown as Record<string, unknown>).__readerFixture = api;
  }, [store]);

  return (
    <TooltipProvider>
      <div
        id="workspace-shell"
        onWheel={() => {
          logsRef.current.chatWheelCount += 1;
        }}
        onKeyDown={e => {
          if (e.key === "Escape") logsRef.current.chatEscapeCount += 1;
        }}
        style={{ width: "100vw", height: "100vh", display: "flex", overflow: "hidden" }}
      >
        <main id="main-conversation" className="conversation" style={{ flex: 1, minWidth: 260, position: "relative" }}>
          <header className="chat-header" style={{ height: 48, display: "flex", alignItems: "center", justifyContent: "flex-end", padding: "0 12px" }}>
            {menuProps ? (
              <SideSessionMenu
                {...menuProps}
                onBackgroundTasksSync={tasks => {
                  logsRef.current.bgSynced.push(tasks);
                  menuProps.onBackgroundTasksSync?.(tasks);
                }}
              />
            ) : null}
          </header>
          <div id="main-chat-body" style={{ padding: 16 }}>
            <p id="main-chat-text">主会话正文文本</p>
          </div>
          {extraView === "spreadsheet" && extraFileData ? (
            <div id="extra-stage" style={{ height: 320, display: "flex", flexDirection: "column" }}>
              <SpreadsheetPreviewer fileData={extraFileData} />
            </div>
          ) : extraView === "document" && extraFileData ? (
            <div id="extra-stage" style={{ height: 320, display: "flex", flexDirection: "column" }}>
              <RichDocumentPreviewer filePath="doc.docx" fileData={extraFileData} />
            </div>
          ) : extraView === "media" && extraFileData ? (
            <div id="extra-stage" style={{ height: 360, display: "flex", flexDirection: "column" }}>
              <MediaFilePreviewer filePath="clip.mp4" kind={extraMediaKind} fileData={extraFileData} visible={extraMediaVisible} />
            </div>
          ) : null}
        </main>

        <WorkspaceReader
          store={store}
          authEpoch={authEpoch}
          isMobile={isMobile}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroid}
          maxAvailableWidth={maxAvailableWidth}
          sideMenuConnected={connected}
          sideMenuReadOnly={readOnly}
          launcherCapabilities={launcherCaps}
          onCreateSideThread={() => {
            logsRef.current.createSideCalls += 1;
          }}
          onStopBackgroundTask={task => {
            logsRef.current.stopCalls.push(task.id);
          }}
          onCopyText={val => {
            logsRef.current.copiedTexts.push(val);
          }}
          onLoadFiles={async ctx => {
            logsRef.current.loadCalls.push({ kind: "files", scopeKey: ctx.scopeKey, sourceThreadId: ctx.sourceThreadId, sourceProjectId: ctx.sourceProjectId });
            return [
              { path: "src", name: "src", isDirectory: true, children: [{ path: "src/app.ts", name: "app.ts", isDirectory: false }] },
              { path: "Cargo.toml", name: "Cargo.toml", isDirectory: false },
            ];
          }}
          onLoadChanges={async ctx => {
            logsRef.current.loadCalls.push({ kind: "changes", scopeKey: ctx.scopeKey });
            return {
              root: "/repo",
              repositories: [{ path: "", root: "/repo", git: { branch: "main" } }],
              files: [{ path: "src/app.ts", repository: "", section: "unstaged", status: "M", additions: 3, deletions: 1 }],
            };
          }}
          onLoadFile={async ctx => {
            logsRef.current.loadCalls.push({
              kind: "file",
              path: ctx.path,
              line: ctx.line,
              scopeKey: ctx.scopeKey,
              sourceThreadId: ctx.sourceThreadId,
              sourceProjectId: ctx.sourceProjectId,
            });
            return await fileResponderRef.current(ctx.path, ctx as unknown as Record<string, unknown>);
          }}
          onLoadDiff={async ctx => {
            logsRef.current.loadCalls.push({ kind: "diff", path: ctx.path, section: ctx.section, repository: ctx.repository, scopeKey: ctx.scopeKey });
            return {
              path: ctx.path,
              section: ctx.section,
              repository: ctx.repository,
              diffText: "@@ -1,1 +1,1 @@\\n-old\\n+new\\n",
              additions: 1,
              deletions: 1,
            };
          }}
          renderSideSession={ctx => (
            <ProbeSessionPane ctx={ctx} kind="side" onEvent={ev => logsRef.current.paneEvents.push(ev)} />
          )}
          renderSubagent={ctx => (
            <ProbeSessionPane ctx={ctx} kind="subagent" onEvent={ev => logsRef.current.paneEvents.push(ev)} />
          )}
        />

        <SharedImageLightbox
          open={standaloneImageModal.open}
          onOpenChange={open => setStandaloneImageModal(prev => ({ ...prev, open }))}
          src={standaloneImageModal.src}
          originalSrc={standaloneImageModal.src}
          alt={standaloneImageModal.alt}
          sourceOwner={standaloneImageModal.sourceOwner}
          allowSvg={standaloneImageModal.allowSvg}
          isDiagram={standaloneImageModal.isDiagram}
          loadDelayMs={standaloneImageModal.loadDelayMs}
          loadTimeoutMs={standaloneImageModal.loadTimeoutMs}
        />

        <SharedVideoLightbox
          open={standaloneVideoModal.open}
          onClose={resumeTime => {
            logsRef.current.videoResumes.push(resumeTime ?? 0);
            setStandaloneVideoModal(prev => ({ ...prev, open: false }));
          }}
          src={standaloneVideoModal.src}
          title={standaloneVideoModal.title}
          initialTime={standaloneVideoModal.initialTime}
          autoplay={standaloneVideoModal.autoplay}
        />
      </div>
    </TooltipProvider>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<WorkspaceTabsFixtureApp />);
`;

let sharedBrowser = null;
let sharedCdp = null;
let sharedServer = null;
let sharedPort = 0;

async function buildTabsFixtureRoutes() {
  const result = await build({
    root: REPO_ROOT,
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "virtual-workspace-tabs-fixture",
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
}

async function evalPage(expression) {
  const wrapped = `(async () => { const p = Promise.resolve(${expression}); window.__evalPin = p; try { return await p; } finally { if (window.__evalPin === p) window.__evalPin = null; } })()`;
  const res = await sharedCdp.send("Runtime.evaluate", { expression: wrapped, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Runtime.evaluate failed");
  }
  return res.result?.value;
}

async function resetBrowserFixture() {
  await evalPage(`(async () => {
    const fx = window.__readerFixture;
    fx.closeActiveMediaPreviews();
    fx.setStandaloneImageModal({ open: false, src: "", alt: "" });
    fx.setStandaloneVideoModal({ open: false, src: "", title: "" });
    fx.setMenuProps(null);
    fx.setExtraView("none");
    fx.setExtraFileData(null);
    fx.setIsMobile(false);
    fx.setIsAndroid(false);
    fx.setIsDesktopClient(true);
    fx.setMaxAvailableWidth(undefined);
    fx.setConnected(true);
    fx.setReadOnly(false);
    fx.store.getState().disposeAllSessions();
    fx.clearLogs();
    await new Promise(r => setTimeout(r, 20));
  })()`);
}

describe("WorkspaceReader 右侧多标签阅读器、关联会话菜单、媒体预览与契约全量验收", () => {
  before(async () => {
    const exe = await findHeadlessBrowserExecutable();
    assert.ok(exe, "必须存在可用无头浏览器以运行 React DOM 验收");
    const routes = await buildTabsFixtureRoutes();
    sharedServer = http.createServer((req, res) => {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (pathname === "/slow-image.png") {
        // 保持挂起，用于测试图片灯箱 150ms 加载态与超时
        res.writeHead(200, { "Content-Type": "image/png" });
        return;
      }
      const hit = routes[pathname];
      if (!hit) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": hit.contentType, "Cache-Control": "no-store" });
      res.end(hit.body);
    });
    await new Promise(resolve => sharedServer.listen(0, "127.0.0.1", resolve));
    sharedPort = sharedServer.address().port;
    sharedBrowser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-workspace-tabs-" });
    sharedCdp = new CdpClient(sharedBrowser.pageWsUrl);
    await sharedCdp.ready;
    await sharedCdp.send("Page.enable");
    await sharedCdp.send("Runtime.enable");
    await sharedCdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sharedCdp.send("Page.navigate", { url: `http://127.0.0.1:${sharedPort}/` });
    await waitForPageCondition(sharedCdp, "Boolean(window.__readerFixture)", 12000);
  });

  after(async () => {
    try {
      sharedCdp?.close();
    } catch {}
    if (sharedBrowser) await sharedBrowser.close();
    if (sharedServer) await new Promise(resolve => sharedServer.close(resolve));
  });

  test("1. 文件标签按类型显示共用图标，专用文件名优先且不改变工具入口图标", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:icons");
      fx.store.getState().openTab({ kind: "files" }, "thread:icons");
      fx.store.getState().openTab({ kind: "changes" }, "thread:icons");
      fx.store.getState().openTab({ kind: "file", path: "Cargo.toml" }, "thread:icons");
      fx.store.getState().openTab({ kind: "file", path: "Dockerfile" }, "thread:icons");
      fx.store.getState().openTab({ kind: "file", path: "src/app.ts" }, "thread:icons");
      fx.store.getState().openTab({ kind: "file", path: "docs/README.md" }, "thread:icons");
      fx.store.getState().openTab({ kind: "file", path: "assets/logo.png" }, "thread:icons");
      await new Promise(r => setTimeout(r, 40));
      return [...document.querySelectorAll("[data-reader-tab-id]")].map(el => {
        const icon = el.querySelector("[data-file-icon]");
        return {
          kind: el.getAttribute("data-reader-tab-kind"),
          title: el.querySelector('[role="tab"]')?.textContent?.trim(),
          fileIcon: icon?.getAttribute("data-file-icon") ?? null,
          ariaHidden: icon?.getAttribute("aria-hidden") ?? null,
          strokeWidth: icon?.getAttribute("stroke-width") ?? null,
          light: icon?.style.getPropertyValue("--file-icon-light")?.trim() ?? null,
          dark: icon?.style.getPropertyValue("--file-icon-dark")?.trim() ?? null,
        };
      });
    })()`);

    const byTitle = new Map(res.map(item => [item.title, item]));
    assert.equal(byTitle.get("文件").fileIcon, null, "文件工具入口标签不应带 data-file-icon");
    assert.equal(byTitle.get("变更").fileIcon, null, "变更工具入口标签不应带 data-file-icon");
    assert.equal(byTitle.get("Cargo.toml").fileIcon, "package");
    assert.equal(byTitle.get("Dockerfile").fileIcon, "docker");
    assert.equal(byTitle.get("app.ts").fileIcon, "typescript");
    assert.equal(byTitle.get("README.md").fileIcon, "markdown");
    assert.equal(byTitle.get("logo.png").fileIcon, "image");
    for (const key of ["Cargo.toml", "Dockerfile", "app.ts", "README.md", "logo.png"]) {
      const item = byTitle.get(key);
      assert.equal(item.ariaHidden, "true");
      assert.equal(item.strokeWidth, "1.3");
      assert.match(item.light, /^#[0-9a-f]{6}$/i);
      assert.match(item.dark, /^#[0-9a-f]{6}$/i);
    }
  });

  test("2. 桌面文件、变更与详情保留多个标签，重复路径复用，切换与折叠保留原视图及阅读位置", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:multi");
      const tFiles = fx.store.getState().openTab({ kind: "files" }, "thread:multi");
      const tChanges = fx.store.getState().openTab({ kind: "changes" }, "thread:multi");
      const tFile = fx.store.getState().openTab({ kind: "file", path: "src/a.ts" }, "thread:multi");
      await new Promise(r => setTimeout(r, 80));
      const mainInert = document.getElementById("main-conversation")?.inert === true;
      const loadsAfterFirst = fx.getLogs().loadCalls.filter(c => c.kind === "file" && c.path === "src/a.ts").length;

      // 记录滚动位置 125，切换标签并隐藏再展开
      fx.store.getState().setTabScrollTop(tFile.tab.id, 125, "thread:multi");
      fx.store.getState().selectTab(tFiles.tab.id, "thread:multi");
      fx.store.getState().setPanelOpen(false, "thread:multi");
      await new Promise(r => setTimeout(r, 30));
      fx.store.getState().setPanelOpen(true, "thread:multi");
      // 重复打开归一化路径复用原标签，不重新读取
      const dup = fx.store.getState().openTab({ kind: "file", path: "./src\\\\a.ts" }, "thread:multi");
      await new Promise(r => setTimeout(r, 60));
      const loadsAfterReuse = fx.getLogs().loadCalls.filter(c => c.kind === "file" && c.path === "src/a.ts").length;
      const restoredScroll = fx.store.getState().sessions["thread:multi"].tabs.find(t => t.id === tFile.tab.id)?.scrollTop;
      const tabCount = fx.store.getState().sessions["thread:multi"].tabs.length;
      fx.store.getState().disposeAllSessions();
      return {
        mainInert,
        loadsAfterFirst,
        loadsAfterReuse,
        reused: dup.reused,
        sameId: dup.tab.id === tFile.tab.id,
        restoredScroll,
        tabCount,
        afterDisposeCount: Object.keys(fx.store.getState().sessions).length,
      };
    })()`);

    assert.equal(res.mainInert, false, "桌面打开右侧多标签面板时主会话不得置 inert");
    assert.equal(res.loadsAfterFirst, 1);
    assert.equal(res.loadsAfterReuse, 1, "重复路径复用与折叠复开不得重复读取文件");
    assert.equal(res.reused, true);
    assert.equal(res.sameId, true);
    assert.equal(res.restoredScroll, 125);
    assert.equal(res.tabCount, 3);
    assert.equal(res.afterDisposeCount, 0);
  });

  test("3. 关闭当前标签选择相邻项，键盘 Delete 与中键关闭不触发聊天导航", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:close");
      const t1 = fx.store.getState().openTab({ kind: "file", path: "a.ts" }, "thread:close").tab.id;
      const t2 = fx.store.getState().openTab({ kind: "file", path: "b.ts" }, "thread:close").tab.id;
      const t3 = fx.store.getState().openTab({ kind: "file", path: "c.ts" }, "thread:close").tab.id;
      fx.store.getState().selectTab(t2, "thread:close");
      await new Promise(r => setTimeout(r, 40));

      // 1) 键盘 Delete 关闭中间标签 t2，自动选中右侧相邻 t3
      const tabBtn2 = document.querySelector(\`[data-reader-tab-id="\${t2}"] button[role="tab"]\`);
      tabBtn2.focus();
      tabBtn2.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      const activeAfterDelete = fx.store.getState().sessions["thread:close"].activeTabId;

      // 2) 鼠标中键关闭 t3，自动选中左侧 t1
      const tabWrap3 = document.querySelector(\`[data-reader-tab-id="\${t3}"]\`);
      const md = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
      tabWrap3.dispatchEvent(md);
      const mdPrevented = md.defaultPrevented;
      tabWrap3.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      const activeAfterMiddle = fx.store.getState().sessions["thread:close"].activeTabId;

      // 3) 按钮关闭最后一个标签 t1，自动隐藏右侧面板（按 v0.1.3 基线还原 UIP-0047：aria-label 与 title 均为「关闭<标题>」）
      const closeBtn1 = document.querySelector(\`[data-reader-tab-id="\${t1}"] button.workspace-reader-tab-close\`);
      const closeLabel1 = closeBtn1?.getAttribute("aria-label") ?? null;
      const closeTitle1 = closeBtn1?.getAttribute("title") ?? null;
      closeBtn1?.click();
      await new Promise(r => setTimeout(r, 30));
      const sess = fx.store.getState().sessions["thread:close"];
      return {
        t1,
        t3,
        activeAfterDelete,
        mdPrevented,
        activeAfterMiddle,
        closeLabel1,
        closeTitle1,
        finalOpen: sess.open,
        finalLen: sess.tabs.length,
      };
    })()`);

    assert.equal(res.activeAfterDelete, res.t3);
    assert.equal(res.mdPrevented, true, "鼠标中键按下必须阻止浏览器自动滚屏");
    assert.equal(res.activeAfterMiddle, res.t1);
    assert.equal(res.closeLabel1, "关闭a.ts", "UIP-0047：标签关闭按钮 aria-label 须还原为基线「关闭<标题>」");
    assert.equal(res.closeTitle1, "关闭a.ts", "UIP-0047：标签关闭按钮 title 须还原为基线「关闭<标题>」");
    assert.equal(res.finalOpen, false);
    assert.equal(res.finalLen, 0);
  });

  test("4. 标签栏将鼠标竖向滚轮和触控板横向滚动映射到标签并阻止触边冒泡，保留 Ctrl 浏览器缩放", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:wheel");
      for (let i = 1; i <= 8; i++) {
        fx.store.getState().openTab({ kind: "file", path: \`dir/file-long-name-\${i}.ts\` }, "thread:wheel");
      }
      await new Promise(r => setTimeout(r, 60));
      fx.clearLogs();
      // 按 v0.1.3 基线还原（UIP-0041 / UIP-0043 / UIP-0044 / UIP-0045 / UIP-0046 / UIP-0310 / UIP-0311 / UIP-0313 / UIP-0314 / UIP-0315）：
      // 校验标签面板、tablist 名称、新建标签（+）按钮文案与垂直对齐（margin-bottom: 0px）、展开态显隐开关 aria-expanded。
      const aside = document.querySelector('aside.workspace-reader[aria-label="工作区标签面板"]');
      const tablist = document.querySelector('[role="tablist"][aria-label="工作区标签页"]');
      const newTabBtn = document.querySelector(".workspace-reader-new-tab");
      const newTabAriaLabel = newTabBtn?.getAttribute("aria-label") ?? null;
      const newTabTitle = newTabBtn?.getAttribute("title") ?? null;
      const newTabMarginBottom = newTabBtn ? getComputedStyle(newTabBtn).marginBottom : null;
      const toggleExpanded = document.querySelector('.workspace-reader-toggle')?.getAttribute("aria-expanded");
      tablist.scrollLeft = 0;

      // 1) 竖向滚轮映射到横向滚动且不冒泡至外层聊天区
      const wVert = new WheelEvent("wheel", { deltaY: 120, deltaX: 0, bubbles: true, cancelable: true });
      tablist.dispatchEvent(wVert);
      const afterVert = tablist.scrollLeft;

      // 2) 横向触控板滚轮回滚至 0 触边仍阻止冒泡
      const wHoriz = new WheelEvent("wheel", { deltaX: -500, deltaY: 0, bubbles: true, cancelable: true });
      tablist.dispatchEvent(wHoriz);
      const afterHoriz = tablist.scrollLeft;
      const wheelBubblesBeforeZoom = fx.getLogs().chatWheelCount;

      // 3) Ctrl+滚轮缩放放行不修改 scrollLeft
      const wZoom = new WheelEvent("wheel", { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true });
      tablist.dispatchEvent(wZoom);
      const zoomPrevented = wZoom.defaultPrevented;
      const afterZoom = tablist.scrollLeft;
      const wheelBubblesAfterZoom = fx.getLogs().chatWheelCount;

      return {
        hasBaselineAside: Boolean(aside),
        newTabAriaLabel,
        newTabTitle,
        newTabMarginBottom,
        toggleExpanded,
        scrollable: tablist.scrollWidth > tablist.clientWidth,
        afterVert,
        afterHoriz,
        wheelBubblesBeforeZoom,
        zoomPrevented,
        afterZoom,
        wheelBubblesAfterZoom,
      };
    })()`);

    assert.equal(res.hasBaselineAside, true, "UIP-0044 / UIP-0310：右侧阅读面板容器 aria-label 须为「工作区标签面板」");
    assert.equal(res.newTabAriaLabel, "新建标签页", "UIP-0046 / UIP-0314：新建标签「+」按钮 aria-label 须为「新建标签页」");
    assert.equal(res.newTabTitle, "新建标签页", "UIP-0314：新建标签「+」按钮 title 须为「新建标签页」");
    assert.equal(res.newTabMarginBottom, "0px", "UIP-0041 / UIP-0313：新建标签「+」按钮 margin-bottom 须为 0px");
    assert.equal(res.toggleExpanded, "true", "UIP-0043 / UIP-0315：展开态显隐开关按钮须声明 aria-expanded=true");
    assert.equal(res.scrollable, true);
    assert.ok(res.afterVert > 0, "竖向滚轮必须映射到标签栏横向滚动");
    assert.equal(res.afterHoriz, 0);
    assert.equal(res.wheelBubblesBeforeZoom, 0, "普通滚轮与触边场景均不得冒泡到主聊天区");
    assert.equal(res.zoomPrevented, false, "Ctrl+滚轮缩放手势必须放行给浏览器");
    assert.equal(res.afterZoom, 0);
    assert.equal(res.wheelBubblesAfterZoom, 1);
  });

  test("5. 拖动、键盘及双击分隔线调宽遵守边界与复位，临时窄窗不覆盖已选持久宽度", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:resize");
      fx.store.getState().openTab({ kind: "file", path: "src/a.ts" }, "thread:resize");
      await new Promise(r => setTimeout(r, 40));
      const sep = document.querySelector('[role="separator"][aria-label="调整工作区阅读面板宽度"]');
      // 键盘左移加宽 20px（480 -> 500）
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      const afterLeft = fx.store.getState().sessions["thread:resize"].width;
      // Home -> 最小 320，End -> 最大 960
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
      const afterHome = fx.store.getState().sessions["thread:resize"].width;
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
      const afterEnd = fx.store.getState().sessions["thread:resize"].width;
      // 设置 640px 后进入临时窄窗（maxAvailableWidth=400）不覆盖 store.preferredWidth
      fx.store.getState().setPanelWidth(640, "thread:resize");
      fx.setMaxAvailableWidth(400);
      await new Promise(r => setTimeout(r, 40));
      const narrowStyleWidth = document.querySelector('[data-workspace-reader="desktop"]').style.width;
      const persistedPreferred = fx.store.getState().preferredWidth;
      fx.setMaxAvailableWidth(undefined);
      await new Promise(r => setTimeout(r, 30));
      // 双击分隔线复位至默认 480px
      sep.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      const afterDblClick = fx.store.getState().sessions["thread:resize"].width;
      return { afterLeft, afterHome, afterEnd, narrowStyleWidth, persistedPreferred, afterDblClick };
    })()`);

    assert.equal(res.afterLeft, 500);
    assert.equal(res.afterHome, READER_MIN_WIDTH);
    assert.equal(res.afterEnd, READER_MAX_WIDTH);
    assert.equal(res.narrowStyleWidth, "400px");
    assert.equal(res.persistedPreferred, 640, "临时窄窗钳位不得覆写用户持久化宽度");
    assert.equal(res.afterDblClick, READER_DEFAULT_WIDTH);
  });

  test("6-7. 多会话与新建项目隔离恢复显隐/选中/宽度/滚位，后台回调不跨目标，换授权释放全部", () => {
    const store = createReaderStore({ storage: null });
    const sA = buildSessionScopeKey({ threadId: "a" });
    const sB = buildSessionScopeKey({ threadId: "b" });
    const n1 = buildSessionScopeKey({ projectId: "p1", creating: true });
    const n2 = buildSessionScopeKey({ projectId: "p2", creating: true });

    store.getState().setActiveSessionScope(sA);
    const tabA = store.getState().openTab({ kind: "file", path: "a.ts" }, sA).tab;
    store.getState().setPanelWidth(610, sA);
    store.getState().setTabBarScrollLeft(75, sA);
    store.getState().setTabScrollTop(tabA.id, 300, sA);
    const tokenA = store.getState().beginScopedRequest(sA, store.getState().authEpoch, tabA.id);
    store.getState().setPanelOpen(false, sA);

    store.getState().setActiveSessionScope(sB);
    store.getState().openTab({ kind: "changes" }, sB);
    store.getState().setPanelWidth(420, sB);

    // 后台 A 的合法 token 只能写回 sA，不能跨目标写入 sB
    assert.equal(store.getState().updateTab(tabA.id, { fileData: { path: "a.ts", text: "from-A" } }, sB, tokenA), false);
    assert.equal(store.getState().updateTab(tabA.id, { fileData: { path: "a.ts", text: "from-A" } }, sA, tokenA), true);

    // 新建项目彼此独立
    store.getState().setActiveSessionScope(n1);
    store.getState().openTab({ kind: "files" }, n1);
    store.getState().setActiveSessionScope(n2);
    assert.equal(store.getState().sessions[n2], undefined);

    // 切回 sA 完整恢复关闭态、宽度 610、滚动 300 与标签栏滚动 75
    store.getState().setActiveSessionScope(sA);
    const restoredA = store.getState().sessions[sA];
    assert.equal(restoredA.open, false);
    assert.equal(restoredA.width, 610);
    assert.equal(restoredA.tabBarScrollLeft, 75);
    assert.equal(restoredA.tabs[0].scrollTop, 300);
    assert.equal(restoredA.tabs[0].fileData.text, "from-A");

    // 更换授权立即清空全部会话并中止在途请求，旧授权切回不复活
    const reset = store.getState().resetForAuthChange(2);
    assert.equal(reset.abortedRequests, 1);
    assert.equal(tokenA.signal.aborted, true);
    assert.equal(store.getState().isScopedRequestValid(tokenA), false);
    assert.deepEqual(store.getState().sessions, {});
  });

  test("8. 窄屏和 Android 隐藏桌面多标签并走 MobileScreen，桌面标签缩窄再拉宽后可恢复", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:resp");
      fx.store.getState().openTab({ kind: "file", path: "src/index.ts" }, "thread:resp");
      await new Promise(r => setTimeout(r, 40));
      const desktopVisibleBefore = !document.querySelector('[data-workspace-reader="desktop"]').hidden;

      // 切换 Android 容器/窄屏：隐藏桌面 aside，挂载 MobileScreen
      fx.setIsAndroid(true);
      await new Promise(r => setTimeout(r, 40));
      const desktopHiddenOnAndroid = document.querySelector('[data-workspace-reader="desktop"]').hidden;
      const hasMobileFile = Boolean(document.querySelector('[data-reader-view="file"]'));

      // 恢复桌面端：原标签完整恢复
      fx.setIsAndroid(false);
      await new Promise(r => setTimeout(r, 40));
      const desktopRestored = !document.querySelector('[data-workspace-reader="desktop"]').hidden;
      const tabCount = fx.store.getState().sessions["thread:resp"].tabs.length;
      return { desktopVisibleBefore, desktopHiddenOnAndroid, hasMobileFile, desktopRestored, tabCount };
    })()`);

    assert.equal(res.desktopVisibleBefore, true);
    assert.equal(res.desktopHiddenOnAndroid, true);
    assert.equal(res.hasMobileFile, true);
    assert.equal(res.desktopRestored, true);
    assert.equal(res.tabCount, 1);
  });

  test("9-11 & 16-17. PC 侧边与子智能体同文档面板保活、可见性同步、Escape 保护与非法/移动端拒绝", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:main-a");

      // 非法目标（越界路径 / 与主会话同 ID）一律拒绝
      const badPath = fx.store.getState().openTab({ kind: "file", path: "../outside" }, "thread:main-a");
      const badSelfSide = fx.store.getState().openTab({ kind: "side", threadId: "main-a" }, "thread:main-a");

      // 挂载同文档侧边会话与子智能体
      const sideRes = fx.store.getState().openTab({ kind: "side", threadId: "side-1", title: "侧边一" }, "thread:main-a");
      const subRes = fx.store.getState().openTab({ kind: "subagent", threadId: "sub-1", title: "子代理一" }, "thread:main-a");
      const fileRes = fx.store.getState().openTab({ kind: "file", path: "src/app.ts" }, "thread:main-a");
      await new Promise(r => setTimeout(r, 50));

      // 写入侧边草稿并滚动 sub-1 至 456
      fx.store.getState().selectTab(sideRes.tab.id, "thread:main-a");
      await new Promise(r => setTimeout(r, 30));
      const draftEl = document.querySelector('[data-probe-draft="side-1"]');
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      nativeSetter.call(draftEl, "未发送的侧边草稿");
      draftEl.dispatchEvent(new Event("input", { bubbles: true }));

      fx.store.getState().selectTab(subRes.tab.id, "thread:main-a");
      await new Promise(r => setTimeout(r, 30));
      const subScrollEl = document.querySelector('[data-probe-scroll="sub-1"]');
      subScrollEl.scrollTop = 456;

      // 在子智能体面板内按 Escape：必须阻止冒泡且保持右侧面板展开
      const aside = document.querySelector('[data-workspace-reader="desktop"]');
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 20));
      const openAfterSubEsc = fx.store.getState().sessions["thread:main-a"].open;

      // 切到主会话 B 再切回 main-a：原同文档面板不重新挂载、草稿与滚动 456 完好保留，且 visible 同步切换
      fx.store.getState().setActiveSessionScope("thread:main-b");
      await new Promise(r => setTimeout(r, 30));
      const subVisibleWhileAway = document.querySelector('[data-probe-pane="subagent"]')?.getAttribute("data-probe-visible");
      fx.store.getState().setActiveSessionScope("thread:main-a");
      await new Promise(r => setTimeout(r, 30));
      const subVisibleAfterReturn = document.querySelector('[data-probe-pane="subagent"]')?.getAttribute("data-probe-visible");
      const subScrollAfterReturn = document.querySelector('[data-probe-scroll="sub-1"]')?.scrollTop;
      const sideDraftAfterReturn = document.querySelector('[data-probe-draft="side-1"]')?.value;

      // 切到普通文件标签按 Escape：沿用原收起面板行为
      fx.store.getState().selectTab(fileRes.tab.id, "thread:main-a");
      await new Promise(r => setTimeout(r, 30));
      aside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 20));
      const openAfterFileEsc = fx.store.getState().sessions["thread:main-a"].open;

      // 在切到移动端之前核对：全程桌面切标签/切会话仅挂载 1 次不重载
      const sideMounts = fx.getLogs().paneEvents.filter(e => e.type === "mount" && e.threadId === "side-1").length;
      const subMounts = fx.getLogs().paneEvents.filter(e => e.type === "mount" && e.threadId === "sub-1").length;

      // 移动端拒绝挂载 side/subagent/side-creation
      fx.store.getState().selectTab(sideRes.tab.id, "thread:main-a");
      fx.store.getState().setPanelOpen(true, "thread:main-a");
      fx.setIsMobile(true);
      await new Promise(r => setTimeout(r, 30));
      const mobileHasSidePane = Boolean(document.querySelector('[role="dialog"] [data-reader-view="side"]'));
      fx.setIsMobile(false);
      await new Promise(r => setTimeout(r, 30));

      // 授权变化后销毁并卸载所有同文档面板（记录切回桌面后授权变更前的卸载基线）
      const unmountsBeforeAuth = fx.getLogs().paneEvents.filter(e => e.type === "unmount").length;
      fx.setAuthEpoch(2);
      await new Promise(r => setTimeout(r, 40));
      const unmountsAfterAuth = fx.getLogs().paneEvents.filter(e => e.type === "unmount").length - unmountsBeforeAuth;

      return {
        badPath,
        badSelfSide,
        openAfterSubEsc,
        subVisibleWhileAway,
        subVisibleAfterReturn,
        subScrollAfterReturn,
        sideDraftAfterReturn,
        openAfterFileEsc,
        mobileHasSidePane,
        sideMounts,
        subMounts,
        unmountsAfterAuth,
      };
    })()`);

    assert.equal(res.badPath, null, "越界路径 ../outside 不得创建标签");
    assert.equal(res.badSelfSide, null, "主会话自身 ID 不得打开为侧边标签");
    assert.equal(res.openAfterSubEsc, true, "会话类标签按 Escape 必须保持面板展开");
    assert.equal(res.subVisibleWhileAway, "false", "切走主会话后隐藏子智能体 visible 必须同步为 false");
    assert.equal(res.subVisibleAfterReturn, "true", "切回主会话后 visible 恢复为 true");
    assert.equal(res.subScrollAfterReturn, 456, "切回主会话必须保留子智能体阅读位置 456");
    assert.equal(res.sideDraftAfterReturn, "未发送的侧边草稿", "同文档侧边面板切回必须保留草稿");
    assert.equal(res.openAfterFileEsc, false, "普通文件标签按 Escape 沿用原收起面板行为");
    assert.equal(res.mobileHasSidePane, false, "手机端拒绝将侧边/子智能体作为右侧标签挂载");
    assert.equal(res.sideMounts, 1, "侧边面板全程仅挂载 1 次不重载");
    assert.equal(res.subMounts, 1, "子智能体面板全程仅挂载 1 次不重载");
    assert.equal(res.unmountsAfterAuth, 2, "授权变化后必须彻底卸载全部同文档面板");
  });

  test("12-15. 侧边标题跨会话原位同步、旧菜单不回退事件新名、非布尔 closed 不误关与按身份清理后台标签", () => {
    const store = createReaderStore({ storage: null });
    store.getState().setActiveSessionScope("thread:m1");
    const side1 = store.getState().openTab({ kind: "side", threadId: "s-1", title: "初始标题" }, "thread:m1").tab;
    const sub1 = store.getState().openTab({ kind: "subagent", threadId: "s-1", title: "同名子代理" }, "thread:m1").tab;
    store.getState().setTabScrollTop(side1.id, 180, "thread:m1");

    // 切到主会话 m2，在后台更新 m1 的 side-1 标题
    store.getState().setActiveSessionScope("thread:m2");
    const m2File = store.getState().openTab({ kind: "file", path: "keep.ts" }, "thread:m2").tab;

    // 空标题不覆盖有效标题
    assert.equal(store.getState().updateThreadTitleAcrossSessions("s-1", "   ", "event"), 0);
    // 事件改名同步后台 m1 的 side 标签，不影响 subagent 也不抢 m2 焦点
    assert.equal(store.getState().updateThreadTitleAcrossSessions("s-1", "事件新名", "event"), 1);
    assert.equal(store.getState().sessions["thread:m1"].tabs.find(t => t.id === side1.id).title, "事件新名");
    assert.equal(store.getState().sessions["thread:m1"].tabs.find(t => t.id === side1.id).scrollTop, 180);
    assert.equal(store.getState().sessions["thread:m1"].tabs.find(t => t.id === sub1.id).title, "同名子代理");
    assert.equal(store.getState().activeScopeKey, "thread:m2");
    assert.equal(store.getState().sessions["thread:m2"].activeTabId, m2File.id);

    // 重复旧菜单缓存不得回退事件新名；后续真实新名允许同步
    assert.equal(store.getState().updateThreadTitleAcrossSessions("s-1", "初始标题", "related"), 0);
    assert.equal(store.getState().sessions["thread:m1"].tabs.find(t => t.id === side1.id).title, "事件新名");
    assert.equal(store.getState().updateThreadTitleAcrossSessions("s-1", "真实再改名", "related"), 1);
    assert.equal(store.getState().sessions["thread:m1"].tabs.find(t => t.id === side1.id).title, "真实再改名");

    // 旧授权纪元迟到名称被拒绝
    assert.equal(store.getState().updateThreadTitleAcrossSessions("s-1", "过期授权名", "event", 999), 0);
    assert.equal(store.getState().sessions["thread:m1"].tabs.find(t => t.id === side1.id).title, "真实再改名");

    // 非布尔 closed 不误关，严格 closed === true 仅移除所属侧边标签，保留子智能体与 m2 焦点
    store.getState().updateSideTabState("s-1", { closed: "true" });
    assert.equal(store.getState().sessions["thread:m1"].tabs.length, 2);
    assert.equal(store.getState().updateSideTabState("s-1", { closed: true }), true);
    assert.deepEqual(
      store.getState().sessions["thread:m1"].tabs.map(t => t.id),
      [sub1.id],
    );
    assert.equal(store.getState().sessions["thread:m2"].activeTabId, m2File.id);
  });

  test("21-30. 侧边九状态优先级回落、外部占用锁、定时版本守卫、后台任务明细与恶意图标过滤", async () => {
    // 1) 完整九状态逐级剥离（occupied > approval > reply > waiting > active > error > unread > background > scheduled > idle）
    const fullItem = {
      externalWriter: true,
      requests: [{ method: "item/commandExecution/requestApproval" }, { method: "item/tool/requestUserInput" }],
      running: true,
      lastTurnOutcome: { status: "failed", kind: "rateLimit" },
      hasUnreadTurn: true,
      backgroundTaskItems: [{ id: "bg-1", name: "build" }],
      scheduledMessageSummary: { count: 2, nextSendAtMs: Date.now() + 3600_000 },
    };
    const snapshotBefore = JSON.stringify(fullItem);
    assert.equal(sessionStatusPresentation(fullItem).state, "occupied");
    assert.equal(sessionStatusPresentation(fullItem).label, "已在另一个应用中打开，当前仅可查看");
    assert.equal(JSON.stringify(fullItem), snapshotBefore, "展示判断绝不得篡改原始会话对象");

    const s2 = { ...fullItem, externalWriter: false };
    assert.equal(sessionStatusPresentation(s2).state, "approval");
    assert.equal(sessionStatusPresentation(s2).label, "等待你的回复或审批");
    const s2ApprovalOnly = { ...s2, requests: [{ method: "item/commandExecution/requestApproval" }] };
    assert.equal(sessionStatusPresentation(s2ApprovalOnly).state, "approval");
    assert.equal(sessionStatusPresentation(s2ApprovalOnly).label, "等待你的审批");

    const s3 = { ...s2, requests: [{ method: "item/tool/requestUserInput" }] };
    assert.equal(sessionStatusPresentation(s3).state, "reply");
    assert.equal(sessionStatusPresentation(s3).label, "等待你的回复");

    const s4 = { ...s3, requests: [{ method: "unknown/req" }] };
    assert.equal(sessionStatusPresentation(s4).state, "waiting");
    assert.equal(sessionStatusPresentation(s4).label, "等待你的回复或审批");

    const s5 = { ...s4, requests: [] };
    assert.equal(sessionStatusPresentation(s5).state, "active");
    assert.equal(sessionStatusPresentation(s5).label, "正在运行");

    const s6 = { ...s5, running: false };
    assert.equal(sessionStatusPresentation(s6).state, "error");
    assert.equal(sessionStatusPresentation(s6).label, "触发流量限制");

    const s7 = { ...s6, lastTurnOutcome: null };
    assert.equal(sessionStatusPresentation(s7).state, "unread");
    assert.equal(sessionStatusPresentation(s7).label, "有未读消息");

    const s8 = { ...s7, hasUnreadTurn: false };
    assert.equal(sessionStatusPresentation(s8).state, "background");
    assert.match(sessionStatusPresentation(s8).label, /后台任务运行中/);

    // 空明细撤下旧摘要回到 scheduled -> idle
    const s9 = { ...s8, backgroundTaskItems: [], backgroundTasks: "old summary" };
    assert.equal(sessionStatusPresentation(s9).state, "scheduled");

    const s10 = { ...s9, scheduledMessageSummary: null };
    assert.equal(sessionStatusPresentation(s10).state, "idle");

    // 恶意图标被忽略，图标始终由本地白名单决定
    const sanitized = normalizeSessionStatus({ state: "approval", label: "等待你的审批", icon: "<script>alert(1)</script>" });
    assert.equal(sanitized.icon, "textCheck");
    assert.equal(sessionAttentionState({ externalWriter: "yes" }), "idle");

    // 定时摘要版本号保护：取消定时后的旧版本快照不得复活时钟图标
    const store = createReaderStore({ storage: null });
    store.getState().setActiveSessionScope("thread:sched");
    store.getState().openTab({ kind: "side", threadId: "side-s", title: "定时侧边" }, "thread:sched");
    store.getState().updateSideTabState("side-s", { scheduledMessageSummary: { count: 1, nextSendAtMs: Date.now() + 60_000 }, scheduledMessageRevision: 2 });
    assert.equal(resolveSideThreadStatusBadge(store.getState().sessions["thread:sched"].tabs[0].sideSessionData).state, "scheduled");
    store.getState().updateSideTabState("side-s", { scheduledMessageSummary: null, scheduledMessageRevision: 3 });
    assert.equal(resolveSideThreadStatusBadge(store.getState().sessions["thread:sched"].tabs[0].sideSessionData).state, "idle");
    // 旧版本 revision=2 迟到：不得复活 scheduled
    store.getState().updateSideTabState("side-s", { scheduledMessageSummary: { count: 1, nextSendAtMs: Date.now() + 60_000 }, scheduledMessageRevision: 2 });
    assert.equal(resolveSideThreadStatusBadge(store.getState().sessions["thread:sched"].tabs[0].sideSessionData).state, "idle");

    // 真实 DOM 核对侧边标签 .spinner 与 .unread 蓝点及 data-state
    await resetBrowserFixture();
    const domStates = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:states");
      fx.store.getState().openTab({ kind: "side", threadId: "s-run", title: "运行中", sideSessionData: { threadId: "s-run", running: true, unread: true } }, "thread:states");
      fx.store.getState().openTab({ kind: "side", threadId: "s-unread", title: "未读", sideSessionData: { threadId: "s-unread", running: false, unread: true } }, "thread:states");
      fx.store.getState().openTab({ kind: "side", threadId: "s-occ", title: "占用", sideSessionData: { threadId: "s-occ", externalWriter: true, unread: true } }, "thread:states");
      await new Promise(r => setTimeout(r, 40));
      return [...document.querySelectorAll('[data-reader-tab-kind="side"]')].map(el => ({
        state: el.getAttribute("data-state"),
        hasSpinner: Boolean(el.querySelector(".workspace-reader-tab-icon.spinner")),
        hasUnread: Boolean(el.querySelector(".workspace-reader-tab-icon.unread")),
        label: el.querySelector('[role="tab"]')?.getAttribute("aria-label"),
      }));
    })()`);
    assert.equal(domStates[0].state, "active");
    assert.equal(domStates[0].hasSpinner, true, "运行中优先于未读并挂载 .spinner");
    assert.equal(domStates[1].state, "unread");
    assert.equal(domStates[1].hasUnread, true);
    assert.equal(domStates[2].state, "occupied");
    assert.match(domStates[2].label, /已在另一个应用中打开/);
  });

  test("18-20 & 57-62. 图片静态预览无滚动、共享灯箱无取消按钮与超时清理、主动 SVG 拦截、视频方案 A 浮层与独立预览 33 Token / 64-hex 白名单", async () => {
    await resetBrowserFixture();
    const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const activeSvg = `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"><script>alert(1)</script></svg>').toString("base64")}`;
    const safeMermaidSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>').toString("base64")}`;

    // 1) safeInlineImageSource SVG 净化校验
    assert.equal(safeInlineImageSource(activeSvg, { allowSvg: true }), null);
    assert.equal(safeInlineImageSource(safeMermaidSvg, { allowSvg: false }), null);
    assert.ok(safeInlineImageSource(safeMermaidSvg, { allowSvg: true }));

    // 2) 真实 DOM：图片静态展示、共享灯箱 150ms 加载态无取消按钮、超时切换错误态、Mermaid 共享互斥与独立预览 33 Token 校验
    const domRes = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      // 独立预览 33 Token 与 64-hex 白名单
      const h = fx.standaloneHelpers;
      const validHex64 = "/api/workspace/media/" + "a".repeat(64);
      const fakeStorage = {
        getItem: k => k === h.PREVIEW_APPEARANCE_KEY ? JSON.stringify({
          theme: "dark",
          values: { bg: "#112233", "font-size": "15px", "file-reading-font-size": "13px", "ui-font-family": "sans-serif", "bad-inject": "red; background:url(x)" },
        }) : null,
      };
      const applied = h.applyStoredPreviewAppearance(fakeStorage, document.documentElement);
      const bgVar = document.documentElement.style.getPropertyValue("--bg").trim();
      const badVar = document.documentElement.style.getPropertyValue("--bad-inject").trim();

      // 非法地址与主动 SVG 不挂载图片灯箱
      fx.setStandaloneImageModal({ open: true, src: "javascript:alert(1)", alt: "bad" });
      await new Promise(r => setTimeout(r, 20));
      const badMounted = Boolean(document.getElementById("image-preview-dialog"));
      fx.setStandaloneImageModal({ open: true, src: ${JSON.stringify(activeSvg)}, alt: "bad-svg", allowSvg: true });
      await new Promise(r => setTimeout(r, 20));
      const activeSvgMounted = Boolean(document.getElementById("image-preview-dialog"));

      // 慢图片触发加载浮层（无取消按钮）并超时显示错误说明
      fx.setStandaloneImageModal({
        open: true,
        src: "/slow-image.png",
        alt: "慢图片",
        sourceOwner: "side-pane-1",
        loadDelayMs: 40,
        loadTimeoutMs: 120,
      });
      await new Promise(r => setTimeout(r, 65));
      const loadingEl = document.querySelector('[data-image-preview-loading="true"]');
      const loadingHasCancelBtn = Boolean(loadingEl?.querySelector("button"));
      const ownerAttr = document.getElementById("image-preview-dialog")?.getAttribute("data-source-owner");
      await new Promise(r => setTimeout(r, 90));
      const timeoutErrText = document.querySelector('[data-image-preview-error="true"]')?.textContent || "";

      // 安全 Mermaid SVG 挂载 .image-preview-diagram，打开视频弹窗前自动互斥关闭图片灯箱
      fx.setStandaloneImageModal({ open: true, src: ${JSON.stringify(safeMermaidSvg)}, alt: "流程图", allowSvg: true, isDiagram: true });
      await new Promise(r => setTimeout(r, 30));
      const hasDiagramClass = Boolean(document.querySelector(".image-preview-diagram"));
      fx.setStandaloneVideoModal({ open: true, src: validHex64, title: "clip.mp4", initialTime: 12.5, autoplay: false });
      await new Promise(r => setTimeout(r, 40));
      const imgClosedByVideo = !document.getElementById("image-preview-dialog");
      const videoStagePresent = Boolean(document.getElementById("video-preview-dialog"));
      fx.closeActiveMediaPreviews();
      await new Promise(r => setTimeout(r, 30));
      const allClosed = !document.getElementById("image-preview-dialog") && !document.getElementById("video-preview-dialog");

      // 文件页静态图片预览（无页内滚动与缩放按钮）+ 视频竖屏真实比例与 preload="none"
      fx.store.getState().setActiveSessionScope("thread:media");
      fx.store.getState().openTab({
        kind: "file",
        path: "pic.png",
        fileData: { path: "pic.png", text: "", dataUrl: ${JSON.stringify(validPng)}, width: 200, height: 100, mime: "image/png", size: 68 },
      }, "thread:media");
      await new Promise(r => setTimeout(r, 40));
      const viewport = document.querySelector(".file-image-viewport");
      const trigger = document.querySelector(".file-image-trigger");
      const triggerHasPopup = trigger?.getAttribute("aria-haspopup");
      const viewportOverflow = viewport ? getComputedStyle(viewport).overflow : "";

      fx.setExtraMediaKind("video");
      fx.setExtraFileData({ path: "portrait.mp4", text: "", mediaUrl: validHex64, mime: "video/mp4", width: 1080, height: 1920, duration: 92 });
      fx.setExtraView("media");
      await new Promise(r => setTimeout(r, 40));
      const videoStage = document.querySelector(".file-video-stage");
      const videoEl = videoStage?.querySelector("video");
      const videoControls = videoEl?.hasAttribute("controls");
      const videoPreload = videoEl?.getAttribute("preload");
      const videoAspect = videoStage?.style.aspectRatio || "";

      return {
        colorCount: h.COLOR_COUNT,
        sizeCount: h.SIZE_COUNT,
        fontCount: h.FONT_COUNT,
        applied,
        bgVar,
        badVar,
        validMediaOk: h.isAllowedStandaloneMediaSource(validHex64),
        invalidMediaBad: h.isAllowedStandaloneMediaSource("/api/workspace/media/short"),
        badMounted,
        activeSvgMounted,
        loadingHasCancelBtn,
        ownerAttr,
        timeoutErrText,
        hasDiagramClass,
        imgClosedByVideo,
        videoStagePresent,
        allClosed,
        resumeTime: fx.getLogs().videoResumes[0],
        triggerHasPopup,
        viewportOverflow,
        videoControls,
        videoPreload,
        videoAspect,
      };
    })()`);

    assert.equal(domRes.colorCount, 26);
    assert.equal(domRes.sizeCount, 3);
    assert.equal(domRes.fontCount, 4);
    assert.equal(domRes.applied, true);
    assert.equal(domRes.bgVar, "#112233");
    assert.equal(domRes.badVar, "");
    assert.equal(domRes.validMediaOk, true);
    assert.equal(domRes.invalidMediaBad, false);
    assert.equal(domRes.badMounted, false);
    assert.equal(domRes.activeSvgMounted, false);
    assert.equal(domRes.loadingHasCancelBtn, false, "图片预览加载浮层不得渲染取消按钮");
    assert.equal(domRes.ownerAttr, "side-pane-1");
    assert.match(domRes.timeoutErrText, /超时/);
    assert.equal(domRes.hasDiagramClass, true);
    assert.equal(domRes.imgClosedByVideo, true, "打开视频预览前必须互斥关闭已有图片灯箱");
    assert.equal(domRes.videoStagePresent, true);
    assert.equal(domRes.allClosed, true);
    assert.equal(domRes.resumeTime, 12.5, "未完成 seek 关闭视频弹窗必须按 pendingSeek 回传进度");
    assert.equal(domRes.triggerHasPopup, "dialog");
    assert.equal(domRes.viewportOverflow, "hidden");
    assert.equal(domRes.videoControls, false, "文件页视频应关闭原生 controls 使用轻量自绘控制栏");
    assert.equal(domRes.videoPreload, "none");
    assert.match(domRes.videoAspect, /1080\s*\/\s*1920/);
  });

  test("31 & 46-55. 空面板默认新标签页 4:6 居中、原位替换、侧边等待隐藏接替与跨来源文件读取隔离", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:launch");
      // 展开空面板默认渲染 .task-launcher 而不发读取
      fx.store.getState().setPanelOpen(true, "thread:launch");
      await new Promise(r => setTimeout(r, 40));
      const hasLauncher = Boolean(document.querySelector(".task-launcher .task-launcher-content .task-launcher-grid"));
      const launcherH2 = document.querySelector(".task-launcher h2")?.textContent?.trim();
      const loadsOnEmptyOpen = fx.getLogs().loadCalls.length;

      // 打开 launcher 标签后校验基线 20×20 前置图标（UIP-0040）与关闭按钮文案（UIP-0047），再点击“浏览文件”原位替换
      const lTab = fx.store.getState().openTab({ kind: "launcher" }, "thread:launch").tab;
      await new Promise(r => setTimeout(r, 30));
      const launcherSvg = document.querySelector(\`[data-reader-tab-id="\${lTab.id}"] .workspace-reader-tab-icon svg\`);
      const launcherSvgViewBox = launcherSvg?.getAttribute("viewBox") ?? null;
      const launcherSvgPathD = launcherSvg?.querySelector("path")?.getAttribute("d") ?? null;
      const launcherCloseLabel = document.querySelector(\`[data-reader-tab-id="\${lTab.id}"] .workspace-reader-tab-close\`)?.getAttribute("aria-label") ?? null;
      const filesBtn = [...document.querySelectorAll(".task-launcher-grid button")].find(b => b.textContent?.includes("浏览文件"));
      filesBtn.click();
      await new Promise(r => setTimeout(r, 50));
      const tabsAfterReplace = fx.store.getState().sessions["thread:launch"].tabs.map(t => t.kind);

      // 侧边新建等待标签（含 unknown 状态切换 + 隐藏保留接替）
      const wait1 = fx.store.getState().openTab({ kind: "side-creation", requestId: "req-1" }, "thread:launch");
      const waitDup = fx.store.getState().openTab({ kind: "side-creation", requestId: "req-1" }, "thread:launch");
      await new Promise(r => setTimeout(r, 30));
      const waitStatusText = document.querySelector('[data-reader-view="side-creation"] [role="status"]')?.textContent || "";
      fx.store.getState().setPanelOpen(false, "thread:launch");
      // 隐藏态下新侧边创建完成并接替等待标签（保持隐藏态不强弹）
      fx.store.getState().closeTab(wait1.tab.id, "thread:launch");
      fx.store.getState().openTab({ kind: "side", threadId: "side-created", title: "新侧边", autoOpen: false }, "thread:launch");
      const hiddenOpen = fx.store.getState().sessions["thread:launch"].open;
      fx.store.getState().setPanelOpen(true, "thread:launch");
      await new Promise(r => setTimeout(r, 40));

      // 从侧边面板内点击文件引用与跨项目文件引用：在外层同级打开且严格携带来源身份、保留原侧边面板
      document.querySelector('[data-probe-open-file="side-created"]').click();
      document.querySelector('[data-probe-open-cross-project="side-created"]').click();
      await new Promise(r => setTimeout(r, 60));
      const fileTabs = fx.store.getState().sessions["thread:launch"].tabs.filter(t => t.kind === "file");
      const sideStillExists = fx.store.getState().sessions["thread:launch"].tabs.some(t => t.kind === "side" && t.threadId === "side-created");

      return {
        hasLauncher,
        launcherH2,
        launcherSvgViewBox,
        launcherSvgPathD,
        launcherCloseLabel,
        loadsOnEmptyOpen,
        tabsAfterReplace,
        waitReused: waitDup.reused,
        waitStatusText,
        hiddenOpen,
        sideStillExists,
        fileSources: fileTabs.map(t => ({ path: t.path, line: t.line, sourceThreadId: t.sourceThreadId ?? null, sourceProjectId: t.sourceProjectId ?? null })),
      };
    })()`);

    assert.equal(res.hasLauncher, true);
    assert.equal(res.launcherH2, "打开");
    assert.equal(res.launcherSvgViewBox, "0 0 20 20", "UIP-0040：新标签页前置图标须还原为 viewBox 0 0 20 20");
    assert.equal(res.launcherSvgPathD, "M5 10h10M10 5v10", "UIP-0040：新标签页前置图标须还原基线十字路径");
    assert.equal(res.launcherCloseLabel, "关闭新标签页", "UIP-0047：新标签页关闭按钮 aria-label 须为「关闭新标签页」");
    assert.equal(res.loadsOnEmptyOpen, 0, "展开空面板默认显示新标签页不得发起读取");
    assert.deepEqual(res.tabsAfterReplace, ["files"], "点击新标签页入口必须原位替换 launcher");
    assert.equal(res.waitReused, true);
    assert.match(res.waitStatusText, /正在创建侧边会话/);
    assert.equal(res.hiddenOpen, false, "隐藏期间侧边创建接替必须维持原隐藏态");
    assert.equal(res.sideStillExists, true, "侧边正文打开文件必须保留原侧边标签");
    assert.equal(res.fileSources.length, 2, "同路径来自不同 sourceThreadId 与 sourceProjectId 必须各自独立");
    assert.deepEqual(res.fileSources[0], { path: "src/shared.ts", line: 42, sourceThreadId: "side-created", sourceProjectId: null });
    assert.deepEqual(res.fileSources[1], { path: "src/shared.ts", line: 7, sourceThreadId: null, sourceProjectId: "proj-cross" });
  });

  test("32-45 & 56 & 63-66. 后台任务与子智能体纯骨架首读、等高截断、完整原名、停止态机与输出标题", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:tasks");

      // 1) 任务记录冷启动：4 张等高纯骨架且不出现“正在读取…”
      const recTab = fx.store.getState().openTab({ kind: "records", loadState: "loading" }, "thread:tasks").tab;
      await new Promise(r => setTimeout(r, 30));
      const recSkeletonCount = document.querySelectorAll(".task-record-skeleton").length;
      const recLoadingText = document.querySelector('[data-reader-view="records"]')?.textContent || "";

      // 填入超长多行命令任务记录
      const longCmd = "npm run very-long-command\\n--flag-a --flag-b " + "x".repeat(120);
      fx.store.getState().updateTab(recTab.id, {
        loadState: "ready",
        taskRecordsData: {
          threadId: "tasks",
          supported: true,
          loadedAtMs: Date.now(),
          records: [{ id: "t-1", name: longCmd, command: longCmd, status: "running", elapsedMs: 92000 }],
        },
      }, "thread:tasks");
      await new Promise(r => setTimeout(r, 30));
      const recBtn = document.querySelector(".task-record");
      const recNameClass = recBtn?.querySelector(".task-record-name")?.className || "";
      const recTitleAttr = recBtn?.getAttribute("title");

      // 2) 任务详情冷启动纯骨架（独立 task-detail-skeleton-* 类名、无“正在读取…”）
      const detTab = fx.store.getState().openTab({ kind: "task", taskId: "t-1", loadState: "loading" }, "thread:tasks").tab;
      await new Promise(r => setTimeout(r, 30));
      const outerTabLabel = document.querySelector(\`[data-reader-tab-id="\${detTab.id}"] [role="tab"]\`)?.textContent?.trim();
      const detSkelHeader = Boolean(document.querySelector(".task-detail-skeleton-header"));
      const detSkelText = document.querySelector('[data-reader-view="task"]')?.textContent || "";

      // 就绪态：元数据状态 / 1m32s / 开始时间，停止请求中 aria-busy & 禁用，断线时显示“最近输出”并隐藏停止按钮
      fx.store.getState().updateTab(detTab.id, {
        loadState: "ready",
        taskDetailData: {
          id: "t-1",
          name: longCmd,
          command: longCmd,
          status: "running",
          elapsedMs: 92000,
          startedAtMs: Date.UTC(2026, 0, 2, 3, 4, 5),
          canStop: true,
          stopState: "requesting",
          outputKind: "live",
          output: "hello stdout",
          outputTruncated: true,
          summary: "summary line",
        },
      }, "thread:tasks");
      await new Promise(r => setTimeout(r, 30));
      const stopBtnRequesting = [...document.querySelectorAll('[data-reader-view="task"] button')].find(b => b.textContent?.includes("正在请求停止"));
      const requestingBusy = stopBtnRequesting?.getAttribute("aria-busy");
      const requestingDisabled = stopBtnRequesting?.disabled;
      const detailMetaText = document.querySelector('[aria-label="任务元信息"]')?.textContent || "";

      // 断线时隐藏停止按钮且输出标题切为“最近输出”
      fx.setConnected(false);
      await new Promise(r => setTimeout(r, 30));
      const stopBtnOffline = [...document.querySelectorAll('[data-reader-view="task"] button')].find(b => b.textContent?.includes("停止"));
      const offlineText = document.querySelector('[data-reader-view="task"]')?.textContent || "";

      // 结束态原位显示退出码 130，空输出禁用复制
      fx.setConnected(true);
      fx.store.getState().updateTab(detTab.id, {
        taskDetailData: { id: "t-1", name: longCmd, status: "stopped", exitCode: 130, output: "" },
      }, "thread:tasks");
      await new Promise(r => setTimeout(r, 30));
      const endedMetaText = document.querySelector('[aria-label="任务元信息"]')?.textContent || "";
      const copyBtn = [...document.querySelectorAll('[data-reader-view="task"] button')].find(b => b.textContent?.trim() === "复制");
      const copyDisabledOnEmpty = copyBtn?.disabled;

      // 3) 子智能体桌面列表首读 4 行骨架 & 空报错不误显“当前显示上次结果”
      const subTab = fx.store.getState().openTab({ kind: "subagents", loadState: "loading" }, "thread:tasks").tab;
      await new Promise(r => setTimeout(r, 30));
      const subSkelCount = document.querySelectorAll(".subagent-skeleton-row").length;
      fx.store.getState().updateTab(subTab.id, {
        loadState: "ready",
        subagentsData: {
          threadId: "tasks",
          subagents: [],
          completedSubagents: [],
          completedSubagentCount: 0,
          subagentsError: "上游超时",
          subagentsStale: true,
          loadedAtMs: Date.now(),
        },
      }, "thread:tasks");
      await new Promise(r => setTimeout(r, 30));
      const emptyErrText = document.querySelector('[data-reader-view="subagents"] [role="status"]')?.textContent || "";

      return {
        recSkeletonCount,
        recHasLoadingWord: recLoadingText.includes("正在读取"),
        recNameTruncates: recNameClass.includes("whitespace-nowrap") && recNameClass.includes("text-ellipsis"),
        recTitleAttr,
        outerTabLabel,
        detSkelHeader,
        detHasLoadingWord: detSkelText.includes("正在读取"),
        requestingBusy,
        requestingDisabled,
        detailMetaText,
        hasStopBtnOffline: Boolean(stopBtnOffline),
        offlineHasRecentOutput: offlineText.includes("最近输出"),
        endedMetaText,
        copyDisabledOnEmpty,
        subSkelCount,
        emptyErrText,
      };
    })()`);

    assert.equal(res.recSkeletonCount, 4);
    assert.equal(res.recHasLoadingWord, false);
    assert.equal(res.recNameTruncates, true);
    assert.ok(res.recTitleAttr.includes("very-long-command"));
    assert.equal(res.outerTabLabel, "任务详情", "PC 外层标签标题必须固定为“任务详情”");
    assert.equal(res.detSkelHeader, true);
    assert.equal(res.detHasLoadingWord, false);
    assert.equal(res.requestingBusy, "true");
    assert.equal(res.requestingDisabled, true);
    assert.match(res.detailMetaText, /执行中.*1m32s/);
    assert.equal(res.hasStopBtnOffline, false);
    assert.equal(res.offlineHasRecentOutput, true);
    assert.match(res.endedMetaText, /退出码130/);
    assert.equal(res.copyDisabledOnEmpty, true);
    assert.equal(res.subSkelCount, 4);
    assert.doesNotMatch(res.emptyErrText, /当前显示上次结果/, "空列表报错不得误显“当前显示上次结果”");
  });

  test("70 & 03-files-subagents-filters. 关联会话菜单：W-29 / T-D7 / 12px 边界 / 移动端浏览器与外点关闭 / 后台任务同步", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      const bounds = fx.computeSideMenuBounds({ right: 980, bottom: 760 }, { bottom: 48 }, 1280, 800);
      const syncedCovered = fx.resolveVisibleBackgroundTasks(
        [{ id: "main-bg", status: "running" }],
        [{ id: "side-bg", status: "running" }],
        true,
      );

      let closedByOutside = false;
      fx.setMenuProps({
        open: true,
        onOpenChange: next => {
          if (!next) closedByOutside = true;
        },
        isDesktopClient: false,
        isMobileLayout: true,
        hasSelectedThread: false,
        subagentsEnabled: false,
        sideThreadsEnabled: false,
        onOpenFiles: () => {},
        onOpenChanges: () => {},
        onOpenBrowser: () => {},
        onOpenTaskRecords: () => {},
        snapshot: {
          threadId: "t-1",
          subagents: [{ id: "a-1", name: "分析", status: "active", elapsedMs: 65000, colorToken: "#2b7b50" }],
          completedSubagents: [],
          completedSubagentCount: 2,
          sideThreads: [{ threadId: "s-1", title: "旧侧边" }],
          backgroundTasks: [{ id: "bg-1", name: "test", status: "running", elapsedMs: 5000 }],
          loadedAtMs: Date.now(),
        },
      });
      await new Promise(r => setTimeout(r, 50));

      const panel = document.querySelector('[data-side-session-menu-panel="true"]');
      const panelHasMenuPaddingClass = Boolean(panel?.className.includes("--menu-padding"));
      const menuKeys = [...document.querySelectorAll('[data-side-session-menu="true"] > div:first-child [data-menu-key]')].map(el =>
        el.getAttribute("data-menu-key"),
      );
      const subSection = document.querySelector('section[aria-label="子智能体"]');
      const sideSection = document.querySelector('section[aria-label="侧边会话"]');
      const subDisabled = subSection?.getAttribute("aria-disabled") ?? null;
      const sideDisabled = sideSection?.getAttribute("aria-disabled") ?? null;
      const sideSectionText = sideSection?.textContent?.trim() || "";
      const subSectionText = subSection?.textContent?.trim() || "";

      // 移动端点击主会话文本关闭菜单
      const mainText = document.getElementById("main-chat-text");
      mainText.dispatchEvent(new PointerEvent("pointerdown", { clientX: 50, clientY: 120, bubbles: true }));
      mainText.dispatchEvent(new PointerEvent("pointerup", { clientX: 50, clientY: 120, bubbles: true }));
      await new Promise(r => setTimeout(r, 30));

      // 开启能力切回 PC：隐藏浏览器，显示“2 完成”无右箭头
      fx.setMenuProps({
        open: true,
        isDesktopClient: true,
        isMobileLayout: false,
        hasSelectedThread: true,
        subagentsEnabled: true,
        sideThreadsEnabled: true,
        onOpenFiles: () => {},
        onOpenChanges: () => {},
        onOpenBrowser: () => {},
        onOpenTaskRecords: () => {},
        onOpenSubagentsList: () => {},
        snapshot: {
          threadId: "t-1",
          subagents: [{ id: "a-1", name: "分析", status: "active", elapsedMs: 65000, colorToken: "#2b7b50" }],
          completedSubagents: [],
          completedSubagentCount: 2,
          sideThreads: [],
          loadedAtMs: Date.now(),
        },
      });
      await new Promise(r => setTimeout(r, 40));
      const pcMenuKeys = [...document.querySelectorAll("[data-menu-key]")].map(el => el.getAttribute("data-menu-key"));
      const completedBtn = document.querySelector('button[aria-label*="2 完成"]');
      const completedSvgCount = completedBtn?.querySelectorAll("svg").length ?? 0;
      // 按 v0.1.3 基线还原（UIP-0322）：校验子智能体折叠箭头与新建侧边会话「+」按钮的 display: flex、line-height: 11px 与 13.75×13.75px SVG。
      const subToggleBtn = document.querySelector('[data-side-session-menu="true"] section[aria-label="子智能体"] button[aria-expanded]');
      const createSideBtn = document.querySelector('[data-side-session-menu="true"] [data-menu-key="create"]');
      const subToggleCs = subToggleBtn ? getComputedStyle(subToggleBtn) : null;
      const createSideCs = createSideBtn ? getComputedStyle(createSideBtn) : null;
      const subToggleSvgRect = subToggleBtn?.querySelector("svg")?.getBoundingClientRect() ?? null;
      const createSideSvgRect = createSideBtn?.querySelector("svg")?.getBoundingClientRect() ?? null;

      return {
        bounds,
        syncedCoveredId: syncedCovered[0]?.id,
        panelHasMenuPaddingClass,
        menuKeys,
        subDisabled,
        sideDisabled,
        sideHasExtraHint: sideSectionText.includes("暂无侧边会话"),
        subHasExtraHint: subSectionText.includes("暂无子智能体"),
        closedByOutside,
        pcMenuKeys,
        completedText: completedBtn?.textContent?.trim(),
        completedSvgCount,
        headingActions: {
          subDisplay: subToggleCs?.display ?? null,
          subLineHeight: subToggleCs?.lineHeight ?? null,
          subSvgWidth: subToggleSvgRect ? Number(subToggleSvgRect.width.toFixed(2)) : null,
          createDisplay: createSideCs?.display ?? null,
          createLineHeight: createSideCs?.lineHeight ?? null,
          createSvgWidth: createSideSvgRect ? Number(createSideSvgRect.width.toFixed(2)) : null,
        },
      };
    })()`);

    assert.deepEqual(res.bounds, { top: 60, right: 312, maxHeight: 688 });
    assert.equal(res.syncedCoveredId, "side-bg");
    assert.equal(res.panelHasMenuPaddingClass, true);
    assert.deepEqual(res.menuKeys, ["changes", "files", "browser", "records"], "移动端须在后台任务前展示浏览器");
    assert.equal(res.subDisabled, "true");
    assert.equal(res.sideDisabled, "true");
    assert.equal(res.sideHasExtraHint, false, "T-D7：服务模式置灰侧边会话不得输出额外提示");
    assert.equal(res.subHasExtraHint, false, "T-D7：服务模式置灰子智能体不得输出额外提示");
    assert.equal(res.closedByOutside, true, "手机端点击菜单外主会话区域必须关闭会话菜单");
    assert.equal(res.pcMenuKeys.includes("browser"), false, "PC 端不显示浏览器菜单项");
    assert.equal(res.completedText, "2 完成");
    assert.equal(res.completedSvgCount, 1, "“2 完成”行仅保留左侧勾选图标，不加右箭头");
    assert.deepEqual(
      res.headingActions,
      {
        subDisplay: "flex",
        subLineHeight: "11px",
        subSvgWidth: 13.75,
        createDisplay: "flex",
        createLineHeight: "11px",
        createSvgWidth: 13.75,
      },
      "UIP-0322：分组头部操作按钮须对齐基线 display: flex、line-height: 11px 与 13.75×13.75px SVG",
    );
  });

  test("03-files-subagents-filters #1-#8. 表格与富文档预览：协议校验、100 行分页记忆、列标 AA、合并单元格与 HTML 防注入", async () => {
    // 协议校验：空布局/完整列宽通过，残缺列宽/越界合并/非法样式/错误行号拒绝
    assert.equal(
      validRichFilePreview({
        kind: "spreadsheet",
        sheets: [
          {
            name: "S1",
            columnCount: 2,
            columnWidths: [80, 120],
            rows: [{ number: 1, cells: ["A", "B"], styleIds: [0, 0] }],
            merges: [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }],
            styles: [{ bold: true, color: "#FFFFFF", background: "#17365D" }],
          },
        ],
      }),
      true,
    );
    assert.equal(
      validRichFilePreview({
        kind: "spreadsheet",
        sheets: [{ name: "BadWidths", columnCount: 3, columnWidths: [80], rows: [{ number: 1, cells: ["A", "B", "C"] }] }],
      }),
      false,
    );
    assert.equal(
      validRichFilePreview({
        kind: "document",
        sections: [{ title: "T", blocks: [{ kind: "unknown-block", text: "x" }] }],
      }),
      false,
    );

    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      const sheet1Rows = Array.from({ length: 120 }, (_, idx) => ({
        number: idx === 119 ? 1000 : idx + 1,
        cells: Array.from({ length: 27 }, (_, c) => (c === 26 ? "COL-AA" : \`R\${idx + 1}C\${c}\`)),
        styleIds: idx === 0 ? [0] : undefined,
      }));
      fx.setExtraFileData({
        path: "book.xlsx",
        text: "",
        size: 2048,
        spreadsheet: {
          sheets: [
            {
              name: "主表",
              columnCount: 27,
              rows: sheet1Rows,
              merges: [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 2 }],
              styles: [{ bold: true, color: "#FFFFFF", background: "#17365D" }],
            },
            { name: "空表", columnCount: 0, rows: [] },
          ],
        },
      });
      fx.setExtraView("spreadsheet");
      await new Promise(r => setTimeout(r, 40));

      const root = document.querySelector('[data-reader-preview="spreadsheet"]');
      const defaultLayout = root.getAttribute("data-layout");
      const headers = [...root.querySelectorAll("thead th")].map(th => th.textContent?.trim());
      const col27Label = headers[27];
      const mergedCell = root.querySelector('td[data-row="1"][data-column="A"]');
      const mergedColSpan = mergedCell?.getAttribute("colspan");
      const mergedBg = mergedCell?.style.backgroundColor;

      // 翻到第 2 页看到稀疏行号 1000，切到“空表”再切回“主表”保留第 2 页
      [...root.querySelectorAll("button")].find(b => b.textContent?.includes("下一页")).click();
      await new Promise(r => setTimeout(r, 30));
      const hasRow1000 = [...root.querySelectorAll('tbody th[scope="row"]')].some(th => th.textContent?.trim() === "1000");
      const tabs = [...root.querySelectorAll('[role="tablist"] [role="tab"]')];
      tabs[1].click();
      await new Promise(r => setTimeout(r, 30));
      const emptyText = root.textContent || "";
      tabs[0].click();
      await new Promise(r => setTimeout(r, 30));
      const preservedRow1000 = [...root.querySelectorAll('tbody th[scope="row"]')].some(th => th.textContent?.trim() === "1000");

      // 富文档 HTML 注入仅作纯文本渲染，保留前导零 00123，零 script/img/a 节点
      fx.setExtraFileData({
        path: "doc.docx",
        text: "",
        document: {
          format: "docx",
          sections: [
            {
              title: "安全测试",
              blocks: [
                { kind: "paragraph", text: '<script>alert(1)</script><img src=x onerror=alert(1)>' },
                { kind: "table", rows: [["00123", '<a href="javascript:alert(1)">link</a>']] },
              ],
            },
          ],
        },
      });
      fx.setExtraView("document");
      await new Promise(r => setTimeout(r, 40));
      const docRoot = document.querySelector('[data-reader-preview="document"]');
      const injectedCount = docRoot.querySelectorAll("script, img, iframe, a").length;
      const docText = docRoot.textContent || "";

      return { defaultLayout, col27Label, mergedColSpan, mergedBg, hasRow1000, emptyText, preservedRow1000, injectedCount, docText };
    })()`);

    assert.equal(res.defaultLayout, "compact");
    assert.equal(res.col27Label, "AA");
    assert.equal(res.mergedColSpan, "3");
    assert.equal(res.mergedBg, "rgb(23, 54, 93)");
    assert.equal(res.hasRow1000, true);
    assert.match(res.emptyText, /此工作表为空/);
    assert.equal(res.preservedRow1000, true, "切换工作表再切回必须保留原页码");
    assert.equal(res.injectedCount, 0, "富文档正文与表格严禁解析 HTML 标签为脚本/图片/外链");
    assert.ok(res.docText.includes("00123"));
    assert.ok(res.docText.includes("<script>alert(1)</script>"));
  });

  test("文件树目录展开/收起时 SVG 箭头可见图形与文件夹图标及行中线严格水平对齐", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.store.getState().setActiveSessionScope("thread:dir-chevron");
      fx.store.getState().openTab({ kind: "files" }, "thread:dir-chevron");
      await new Promise(r => setTimeout(r, 80));

      const measure = () => {
        const btn = document.querySelector('[data-reader-view="files"] button[role="treeitem"][data-path="src"]');
        const svg = btn?.querySelector("svg.session-files-folder-chevron");
        const pathEl = svg?.querySelector("path");
        const folderIcon = btn?.querySelector(".session-files-icon");
        if (!btn || !svg || !pathEl || !folderIcon) return null;
        const centerY = el => {
          const r = el.getBoundingClientRect();
          return Math.round((r.top + r.height / 2) * 100) / 100;
        };
        return {
          expanded: btn.getAttribute("aria-expanded"),
          rowCenterY: centerY(btn),
          svgCenterY: centerY(svg),
          pathCenterY: centerY(pathEl),
          folderCenterY: centerY(folderIcon),
          svgWidth: Math.round(svg.getBoundingClientRect().width * 100) / 100,
          svgHeight: Math.round(svg.getBoundingClientRect().height * 100) / 100,
        };
      };

      const collapsed = measure();
      document.querySelector('[data-reader-view="files"] button[role="treeitem"][data-path="src"]').click();
      // 等待 150ms 旋转动画完成，验证展开稳态下可见图形中心不偏移
      await new Promise(r => setTimeout(r, 220));
      const expandedLight = measure();

      document.documentElement.dataset.theme = "dark";
      await new Promise(r => setTimeout(r, 30));
      const expandedDark = measure();
      document.documentElement.dataset.theme = "light";

      return { collapsed, expandedLight, expandedDark };
    })()`);

    assert.ok(res.collapsed, "目录行与 SVG 箭头必须成功渲染");
    assert.equal(res.collapsed.expanded, "false");
    assert.equal(res.expandedLight.expanded, "true");
    assert.equal(res.expandedDark.expanded, "true");
    for (const [label, sample] of [
      ["收起态", res.collapsed],
      ["展开态(浅色)", res.expandedLight],
      ["展开态(深色)", res.expandedDark],
    ]) {
      assert.ok(
        Math.abs(sample.pathCenterY - sample.folderCenterY) <= 0.6,
        `${label}下箭头可见图形中心(${sample.pathCenterY})须与文件夹图标中心(${sample.folderCenterY})水平对齐`,
      );
      assert.ok(
        Math.abs(sample.pathCenterY - sample.rowCenterY) <= 0.6,
        `${label}下箭头可见图形中心(${sample.pathCenterY})须与行中线(${sample.rowCenterY})水平对齐`,
      );
    }
    assert.ok(
      Math.abs(res.expandedLight.pathCenterY - res.collapsed.pathCenterY) <= 0.5,
      `展开前后箭头可见图形垂直中心不得跳动（收起 ${res.collapsed.pathCenterY} vs 展开 ${res.expandedLight.pathCenterY}）`,
    );
  });

  test("83-88. 多仓库变更真分支隔离、4 MiB 换行截断守卫、DiffRequestGuard 并发工作树切换与作用域换行偏好", () => {
    clearDiffWrapPreferences();
    // 1) 多仓库三元组主键 & 真实分支（子仓库不兜底外层项目分支）
    assert.notEqual(
      buildDiffTargetKey({ repository: "pkg-a", section: "unstaged", path: "index.ts" }),
      buildDiffTargetKey({ repository: "pkg-b", section: "unstaged", path: "index.ts" }),
    );
    const groups = groupChangesByRepository(
      [
        { path: "a.ts", repository: "", section: "unstaged", status: "M" },
        { path: "b.ts", repository: "sub", section: "staged", status: "A" },
      ],
      {
        root: "/root",
        git: { branch: "main" },
        repositories: [
          { path: "", root: "/root", git: { branch: "main" } },
          { path: "sub", root: "/root/sub", git: null },
        ],
      },
    );
    assert.equal(groups[0].branchLabel, "main");
    assert.equal(groups[1].branchLabel, "", "无分支的子仓库绝不能借用外层项目分支或仓库名兜底");

    // 2) 4 MiB 文本差异安全截断
    assert.equal(MAX_DIFF_TEXT_BYTES, 4 * 1024 * 1024);
    const huge = guardDiffTextLimit({ path: "big.diff", section: "unstaged", diffText: "abc\n".repeat(1200) }, 100);
    assert.equal(huge.exceededLimit, true);
    assert.equal(huge.truncated, true);
    assert.ok(huge.diffText.endsWith("\n"));
    assert.ok(Buffer.byteLength(huge.diffText, "utf8") <= 100);

    // 3) 并发请求守卫与工作树切换
    const guard = createDiffRequestGuard();
    const t1 = guard.begin({ scopeKey: "thread:1", fileKey: "k1", workspaceRoot: "/w1" });
    const t2 = guard.begin({ scopeKey: "thread:1", fileKey: "k1", workspaceRoot: "/w1" });
    assert.equal(t1.signal.aborted, true);
    assert.equal(guard.isCurrent(t1), false);
    assert.equal(guard.isCurrent(t2), true);
    guard.switchWorkspaceRoot("/w2");
    assert.equal(t2.signal.aborted, true);
    assert.equal(guard.isCurrent(t2, "/w1"), false);
    guard.dispose();
    assert.equal(guard.getState().disposed, true);

    // 4) 差异内容与标签严格匹配守卫 + 按 scopeKey 隔离自动换行偏好
    assert.equal(
      isDiffContentMatchingTab({ path: "a.ts", section: "staged", repository: "web" }, { path: "a.ts", section: "unstaged", repository: "web", diffText: "" }),
      false,
    );
    writeDiffWrapPreference("thread:x", true);
    writeDiffWrapPreference("thread:y", false);
    assert.equal(readDiffWrapPreference("thread:x"), true);
    assert.equal(readDiffWrapPreference("thread:y"), false);

    // 5) 16 MiB LRU 内存缓存常量与路径显示纯函数
    assert.equal(CHANGES_CACHE_MEMORY_LIMIT_BYTES, 16 * 1024 * 1024);
    assert.equal(displayWorkspacePath("\\\\?\\E:\\repo\\a.ts"), "E:\\repo\\a.ts");
    assert.equal(displayWorkspaceName("a\uF03Fb.txt"), "a?b.txt");
    assert.equal(resolveRelativeFileLink("b.md", "docs/a.md", "/harness"), "/harness/docs/b.md");
    assert.equal(validWorkspaceMediaPath(`/api/workspace/media/${"f".repeat(64)}`), true);
    assert.equal(validWorkspaceMediaPosterPath(`/api/workspace/media/${"f".repeat(64)}/poster`), true);
    assert.equal(isValidReaderThreadId("valid_123"), true);
    assert.equal(isValidReaderThreadId("bad/id"), false);
    assert.equal(formatDurationCompact(92000), "1m32s");
    assert.equal(deriveTabTitle("records"), "后台任务");
    assert.equal(deriveTabTitle("subagents"), "子智能体");
    assert.equal(
      buildTabDedupeKey({ kind: "file", scopeKey: "thread:a", path: "x.ts", sourceThreadId: "s1" }) !==
        buildTabDedupeKey({ kind: "file", scopeKey: "thread:a", path: "x.ts" }),
      true,
    );
    assert.equal(clampReaderWidth(100), READER_MIN_WIDTH);
    assert.equal(clampReaderWidth(2000), 2000);
    assert.equal(clampReaderWidth(2000, READER_MAX_WIDTH), READER_MAX_WIDTH);
    assert.equal(normalizeReaderPath("./src\\app.ts"), "src/app.ts");
    assert.equal(normalizeReaderPath("../escape"), "");
    assert.equal(isSafeMediaStreamUrl("javascript:alert(1)"), false);
    assert.equal(isSafeImageSourceUrl("data:image/x-icon;base64,AAABAAE="), true);
    const cache = createChangesLruCache({ maxBytes: 512 });
    cache.setList("p1", { files: [{ path: "a.ts", section: "unstaged", status: "M" }] });
    assert.ok(cache.getList("p1"));
    cache.clearAll();
    assert.equal(cache.getList("p1"), null);
  });

  test("68-82 & 89-94. 面板推栏控制器（220ms/165ms/0.75）、断点瞬收、左右双栏并发令牌与动效/菜单 CSS 令牌契约", () => {
    // 1) 动效时长统一公式（220ms 弹入 / 165ms 弹出 / 0.75 比例 / 150ms 下限）
    assert.equal(MOTION_ENTER_MS, 220);
    assert.equal(MOTION_EXIT_MS, 165);
    assert.equal(MOTION_EXIT_RATIO, 0.75);
    assert.equal(computePanelExitDurationMs(220), 165);
    assert.equal(computePanelExitDurationMs(100), 150);

    // 2) PanelPushController 展开/收起、切会话瞬收、断点瞬收、拖拽令牌与左右双栏并发互不干扰
    const locked = [];
    const unlocked = [];
    const ctrl = createPanelPushController({
      initialLeftOpen: true,
      initialRightOpen: false,
      initialRightWidthPx: 480,
      onLockAnchor: token => locked.push(token),
      onUnlockAnchor: token => unlocked.push(token),
    });
    const enterSnap = ctrl.transition({ side: "right", open: true, widthPx: 480, reason: "toggle" });
    assert.equal(enterSnap.isTransitioning, true);
    assert.equal(enterSnap.phase, "entering");
    assert.ok(locked.length >= 1);

    // 左栏并发收起不破坏右栏状态
    const leftExit = ctrl.transition({ side: "left", open: false, widthPx: 260, reason: "toggle" });
    assert.equal(leftExit.phase, "closing");
    ctrl.completeTransition("right", enterSnap.anchorToken);
    ctrl.completeTransition("left", leftExit.anchorToken);

    // 切会话与断点变更立即瞬收（无过渡延迟）
    const ctxSnap = ctrl.convergeInstant("right", "context-switch", { open: false, widthPx: 480 });
    assert.equal(ctxSnap.isTransitioning, false);
    const bpSnap = ctrl.convergeInstant("right", "breakpoint", { open: false, widthPx: 480 });
    assert.equal(bpSnap.isTransitioning, false);
    ctrl.dispose();
    assert.ok(unlocked.length >= 1);

    // 3) 校验 @elves/ui workspace.css 单一真源动效与 --menu-* 菜单变量契约（经 PostCSS 结构化解析）
    const uiWorkspaceSheet = loadUiStylesheet("ui-workspace");
    const uiRootTokens = uiWorkspaceSheet.getCustomProperties(":where(:root)");
    for (const [token, expected] of [
      ["--motion-enter-ms", "220ms"],
      ["--motion-exit-ms", "165ms"],
      ["--menu-padding", "4px"],
      ["--menu-item-height", "32px"],
      ["--menu-item-padding-block", "5px"],
      ["--menu-item-padding-inline", "10px"],
      ["--menu-item-gap", "8px"],
    ]) {
      assert.equal(uiRootTokens.get(token), expected, `@elves/ui workspace.css 必须声明单一真源变量 ${token}: ${expected}`);
    }

    // 4) 快照降级合并与子智能体格式化边界
    const merged = mergeSideSessionMenuSnapshot(
      {
        threadId: "t1",
        subagents: [{ id: "a1", name: "sub", status: "active", elapsedMs: 65000 }],
        completedSubagents: [],
        completedSubagentCount: 0,
        sideThreads: [{ threadId: "s-keep", title: "持久", ephemeral: false }],
        loadedAtMs: 500,
      },
      {
        threadId: "t1",
        subagents: [],
        completedSubagents: [],
        completedSubagentCount: 0,
        sideThreads: [],
        subagentsError: "timeout",
        sideThreadsComplete: false,
        loadedAtMs: 2000,
      },
    );
    assert.equal(merged.subagentsStale, true);
    assert.equal(merged.loadedAtMs, 500);
    assert.equal(merged.sideThreads.length, 1);
    assert.equal(formatSubagentStatusText({ id: "a1", status: "active", elapsedMs: 65000 }, false, 1000, 1000).label, "执行中 · 1m5s");
  });
});
