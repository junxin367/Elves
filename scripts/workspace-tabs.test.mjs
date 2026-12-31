// 工作区右侧多标签阅读器全量断言回归（覆盖 6072e9be6 scripts/workspace-tabs.test.mjs 全部 94 个用例，
// 以及 harness-ui-state 03/08/16 中归属右侧阅读器、关联会话菜单、富表格/文档、音视频媒体与独立预览窗的核心用例）：
// - 真实无头 Chromium 渲染新版 React 组件（WorkspaceReader / ReaderTabBar / ReaderListViews / ReaderContentViews /
//   MediaAndImagePreviewers / MediaLightboxDialogs / RichFilePreviewers / ReaderExtensionViews / SideSessionMenu /
//   ReaderFileContextMenu / FilePreviewStandaloneApp）；
// - Node 侧直测 Store / Models / session-status / PanelPushController / 样式与协议契约。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { extractBalancedBraceBlock, hasAstNode, parseTsxFile, stripJavaComments, stripRustComments } from "./harness-ast.mjs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildVirtualWorkspaceFixtureRoutes,
  createCodexPermissionModeControllerStub,
  createMemoryEventTarget,
  createRelatedOperationControllerStub,
  createRunningTaskDetailFixture,
  createSideConversationControllerStub,
  createSidePresenceManagerStub,
  createSideSessionDispatchOptions,
  createWorkspaceSsrLoader,
  respondVirtualFixtureRoute,
} from "./fixtures/logic-parity-test-helpers.mjs";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");
const WORKSPACE_SRC_ROOT = path.join(REPO_ROOT, "apps", "elves-workspace", "src");

const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
const readerControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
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
import * as localFileMenuMod from "@/workspace/localFileMenuController";
import * as readerFileContextMenuMod from "@/workspace/reader/ReaderFileContextMenu";
import { QuoteSelectionToolbar } from "@/workspace/conversation/QuoteSelectionToolbar";
import { handleOverlayEscape } from "@/protocol/core/overlay-coordinator";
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
  isAndroid = false,
  inMobileFullScreen = false,
  collectedQuoteCount = 0,
  onEvent,
}: {
  ctx: ReaderSessionSlotContext;
  kind: "side" | "subagent";
  isAndroid?: boolean;
  inMobileFullScreen?: boolean;
  collectedQuoteCount?: number;
  onEvent: (ev: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useState("");
  const paneRef = useRef<HTMLDivElement | null>(null);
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
    <div ref={paneRef} data-probe-pane={kind} data-probe-thread={ctx.threadId} data-probe-visible={String(ctx.visible)}>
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
      <div className="msg-body" data-probe-quote-text={ctx.threadId} style={{ padding: "8px 12px" }}>
        侧边会话可划词验证片段-{ctx.threadId}
      </div>
      <QuoteSelectionToolbar
        containerRef={paneRef}
        sessionKey={ctx.threadId}
        enabled={ctx.visible}
        isAndroidContainer={isAndroid}
        inMobileFullScreen={inMobileFullScreen}
        collectedQuoteCount={collectedQuoteCount}
        onQuoteSelection={payload => {
          onEventRef.current({ type: "quote", kind, threadId: ctx.threadId, text: payload.text });
        }}
      />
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
  const defaultChangesResponder = async () => ({
    root: "/repo",
    repositories: [{ path: "", root: "/repo", git: { branch: "main" } }],
    files: [{ path: "src/app.ts", repository: "", section: "unstaged", status: "M", additions: 3, deletions: 1 }],
  });
  const changesResponderRef = useRef<(ctx: Record<string, unknown>) => Promise<Record<string, unknown>>>(defaultChangesResponder);
  const defaultFilesResponder = async () => [
    { path: "src", name: "src", isDirectory: true, children: [{ path: "src/app.ts", name: "app.ts", isDirectory: false }] },
    { path: "Cargo.toml", name: "Cargo.toml", isDirectory: false },
  ];
  const filesResponderRef = useRef<(ctx: Record<string, unknown>) => Promise<unknown>>(defaultFilesResponder);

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
      setChangesResponder: (fn?: (ctx: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
        changesResponderRef.current = fn ?? defaultChangesResponder;
      },
      setFilesResponder: (fn?: (ctx: Record<string, unknown>) => Promise<unknown>) => {
        filesResponderRef.current = fn ?? defaultFilesResponder;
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
      handleOverlayEscape,
      computeSideMenuBounds,
      resolveVisibleBackgroundTasks,
      localFileMenuMod,
      readerFileContextMenuMod,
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
          collectedQuoteCount={isMobile && isAndroid ? 2 : 0}
          onQuoteSelection={payload => {
            logsRef.current.paneEvents.push({ type: "reader-quote", text: payload.text });
          }}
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
            return (await filesResponderRef.current(ctx as unknown as Record<string, unknown>)) as never;
          }}
          onLoadChanges={async ctx => {
            logsRef.current.loadCalls.push({ kind: "changes", scopeKey: ctx.scopeKey, force: ctx.force === true });
            return (await changesResponderRef.current(ctx as unknown as Record<string, unknown>)) as never;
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
            <ProbeSessionPane
              ctx={ctx}
              kind="side"
              isAndroid={isAndroid}
              inMobileFullScreen={isMobile}
              collectedQuoteCount={isMobile && isAndroid ? 2 : 0}
              onEvent={ev => logsRef.current.paneEvents.push(ev)}
            />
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
  return buildVirtualWorkspaceFixtureRoutes({
    repoRoot: REPO_ROOT,
    pluginName: "virtual-workspace-tabs-fixture",
    virtualEntryId: VIRTUAL_ENTRY_ID,
    virtualEntryCode: VIRTUAL_ENTRY_CODE,
  });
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
    fx.setChangesResponder(undefined);
    fx.setFilesResponder(undefined);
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
      respondVirtualFixtureRoute(res, routes, pathname);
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

  test("Markdown 文件预览支持 README 排版并从来源会话解析图片", async () => {
    const text = [
      '<div align="center"><picture>',
      '<source media="(prefers-color-scheme: dark)" srcset="../images/dark.png">',
      '<img src="../images/light.png" alt="Logo">',
      "</picture></div>",
      "",
      "![Badge](https://example.invalid/badge.svg)",
      "",
      "<details><summary>More</summary>Details</details>",
      '<iframe title="Not allowed"></iframe>',
    ].join("\n");

    for (const mode of [
      { theme: "light", mobile: false, width: 1280 },
      { theme: "dark", mobile: true, width: 390 },
    ]) {
      await resetBrowserFixture();
      await sharedCdp.send("Emulation.setDeviceMetricsOverride", {
        width: mode.width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: mode.mobile,
      });
      try {
        await evalPage(`(async () => {
          const fx = window.__readerFixture;
          fx.setIsMobile(${mode.mobile});
          document.documentElement.dataset.theme = ${JSON.stringify(mode.theme)};
          fx.setFileResponder(async path => ({ path, text: ${JSON.stringify(text)}, size: 400 }));
          fx.store.getState().setActiveSessionScope("thread:readme");
          fx.store.getState().openTab({ kind: "file", path: "docs/README.md" }, "thread:readme");
        })()`);
        await waitForPageCondition(sharedCdp, "Boolean(document.querySelector('.session-files-markdown details'))", 5000);
        const preview = await evalPage(`(() => {
          const doc = document.querySelector(".session-files-markdown");
          return {
            align: getComputedStyle(doc.querySelector("div[align]")).textAlign,
            source: doc.querySelector("picture source")?.getAttribute("srcset"),
            logo: doc.querySelector("picture img")?.getAttribute("src"),
            badge: doc.querySelector('img[alt="Badge"]')?.getAttribute("src"),
            referrer: doc.querySelector('img[alt="Badge"]')?.getAttribute("referrerpolicy"),
            iframe: Boolean(doc.querySelector("iframe")),
          };
        })()`);
        assert.deepEqual(preview, {
          align: "center",
          source: "/api/workspace/view/readme/images/dark.png",
          logo: "/api/workspace/view/readme/images/light.png",
          badge: "https://example.invalid/badge.svg",
          referrer: "no-referrer",
          iframe: false,
        });
      } finally {
        await evalPage("delete document.documentElement.dataset.theme");
        await sharedCdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      }
    }
    await evalPage(`window.__readerFixture.setFileResponder(async path => ({
      path,
      text: Array.from({ length: 60 }, (_, idx) => "line " + (idx + 1) + " of " + path).join("\\n"),
      size: 1024,
    }))`);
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
    // 按 6072e9be6 恢复（LP-0781）：文件入口标签默认标题为「打开文件」（旧位置 assets/harness/session-tools/reader-tabs.js:278）。
    assert.equal(byTitle.get("打开文件").fileIcon, null, "文件工具入口标签不应带 data-file-icon");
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

      // 3) 标签及关闭按钮保留无障碍名称，不显示原生提示，关闭最后一个标签时隐藏右侧面板。
      const tabWrap1 = document.querySelector(\`[data-reader-tab-id="\${t1}"]\`);
      const tabBtn1 = tabWrap1.querySelector('button[role="tab"]');
      const tabLabel1 = tabBtn1.getAttribute("aria-label");
      const tabTitle1 = tabBtn1.getAttribute("title");
      const closeBtn1 = tabWrap1.querySelector("button.workspace-reader-tab-close");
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
        tabLabel1,
        tabTitle1,
        closeLabel1,
        closeTitle1,
        finalOpen: sess.open,
        finalLen: sess.tabs.length,
      };
    })()`);

    assert.equal(res.activeAfterDelete, res.t3);
    assert.equal(res.mdPrevented, true, "鼠标中键按下必须阻止浏览器自动滚屏");
    assert.equal(res.activeAfterMiddle, res.t1);
    assert.ok(res.tabLabel1?.includes("a.ts"), "标签按钮须保留文件名作为无障碍名称");
    assert.equal(res.tabTitle1, null, "标签按钮不得设置原生 title 提示");
    assert.equal(res.closeLabel1, "关闭a.ts", "UIP-0047：标签关闭按钮 aria-label 须保持「关闭<标题>」");
    assert.equal(res.closeTitle1, null, "用户要求（2026-12-20）：标签页禁止原生 hover 提示，关闭按钮不得设置 title 属性");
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
      // 按 6072e9be6 恢复（LP-0772）：旧位置 assets/harness/session-tools.js:55，分隔线 aria-label 为「调整右侧标签面板宽度」
      const sep = document.querySelector('[role="separator"][aria-label="调整右侧标签面板宽度"]');
      if (!sep) {
        return { missingSeparator: true, actualLabel: document.querySelector('[role="separator"]')?.getAttribute("aria-label") ?? null };
      }
      const sepAriaLabel = sep.getAttribute("aria-label");
      const sepOrientation = sep.getAttribute("aria-orientation");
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
      return {
        missingSeparator: false,
        sepAriaLabel,
        sepOrientation,
        afterLeft,
        afterHome,
        afterEnd,
        narrowStyleWidth,
        persistedPreferred,
        afterDblClick,
      };
    })()`);

    assert.equal(res.missingSeparator, false, `未找到 aria-label="调整右侧标签面板宽度" 的调宽分隔线，实际为: ${res.actualLabel}`);
    assert.equal(res.sepAriaLabel, "调整右侧标签面板宽度");
    assert.equal(res.sepOrientation, "vertical");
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

      // 切换 Android 容器/窄屏：卸载或隐藏桌面 aside，挂载 MobileScreen
      fx.setIsAndroid(true);
      await new Promise(r => setTimeout(r, 40));
      const desktopAsideOnAndroid = document.querySelector('[data-workspace-reader="desktop"]');
      const desktopHiddenOnAndroid = !desktopAsideOnAndroid || desktopAsideOnAndroid.hidden;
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
    const safeMermaidSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>').toString("base64")}`;

    // 1) safeInlineImageSource SVG 净化校验
    assert.equal(safeInlineImageSource(activeSvg, { allowSvg: true }), null);
    assert.equal(safeInlineImageSource(safeMermaidSvg, { allowSvg: false }), null);
    assert.ok(safeInlineImageSource(safeMermaidSvg, { allowSvg: true }));

    // 2) 真实 DOM：图片静态展示、共享灯箱 150ms 加载态无取消按钮、超时切换错误态、Mermaid 共享互斥与独立预览 33 Token 校验
    const domRes = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      const waitFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const waitFor = async (predicate, label, timeoutMs = 4000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          if (predicate()) return;
          await new Promise(r => requestAnimationFrame(r));
        }
        if (predicate()) return;
        throw new Error("waitFor timeout: " + label);
      };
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
      await waitFrames();
      const badMounted = Boolean(document.getElementById("image-preview-dialog"));
      fx.setStandaloneImageModal({ open: true, src: ${JSON.stringify(activeSvg)}, alt: "bad-svg", allowSvg: true });
      await waitFrames();
      const activeSvgMounted = Boolean(document.getElementById("image-preview-dialog"));

      // 慢图片触发加载浮层（无取消按钮）并超时显示错误说明
      fx.setStandaloneImageModal({
        open: true,
        src: "/slow-image.png",
        alt: "慢图片",
        sourceOwner: "side-pane-1",
        loadDelayMs: 40,
        loadTimeoutMs: 400,
      });
      await waitFor(() => Boolean(document.querySelector('[data-image-preview-loading="true"]')), "slow image loading overlay");
      const loadingEl = document.querySelector('[data-image-preview-loading="true"]');
      const loadingHasCancelBtn = Boolean(loadingEl?.querySelector("button"));
      const ownerAttr = document.getElementById("image-preview-dialog")?.getAttribute("data-source-owner");
      await waitFor(() => Boolean(document.querySelector('[data-image-preview-error="true"]')?.textContent), "slow image timeout error");
      const timeoutErrText = document.querySelector('[data-image-preview-error="true"]')?.textContent || "";

      // 安全 Mermaid SVG 挂载 .image-preview-diagram，打开视频弹窗前自动互斥关闭图片灯箱
      fx.setStandaloneImageModal({ open: true, src: ${JSON.stringify(safeMermaidSvg)}, alt: "流程图", allowSvg: true, isDiagram: true });
      await waitFor(() => Boolean(document.querySelector(".image-preview-diagram")), "mermaid diagram modal");
      const hasDiagramClass = Boolean(document.querySelector(".image-preview-diagram"));
      fx.setStandaloneVideoModal({ open: true, src: validHex64, title: "clip.mp4", initialTime: 12.5, autoplay: false });
      await waitFor(
        () => !document.getElementById("image-preview-dialog") && Boolean(document.getElementById("video-preview-dialog")),
        "video modal replaces image modal",
      );
      const imgClosedByVideo = !document.getElementById("image-preview-dialog");
      const videoStagePresent = Boolean(document.getElementById("video-preview-dialog"));
      fx.closeActiveMediaPreviews();
      await waitFor(
        () => !document.getElementById("image-preview-dialog") && !document.getElementById("video-preview-dialog"),
        "close active media previews",
      );
      const allClosed = !document.getElementById("image-preview-dialog") && !document.getElementById("video-preview-dialog");

      // 文件页静态图片预览（无页内滚动与缩放按钮）+ 视频竖屏真实比例与 preload="none"
      fx.store.getState().setActiveSessionScope("thread:media");
      fx.store.getState().openTab({
        kind: "file",
        path: "pic.png",
        fileData: { path: "pic.png", text: "", dataUrl: ${JSON.stringify(validPng)}, width: 200, height: 100, mime: "image/png", size: 68 },
      }, "thread:media");
      await waitFor(
        () => Boolean(document.querySelector(".file-image-viewport") && document.querySelector(".file-image-trigger")),
        "file image preview",
      );
      const viewport = document.querySelector(".file-image-viewport");
      const trigger = document.querySelector(".file-image-trigger");
      const triggerHasPopup = trigger?.getAttribute("aria-haspopup");
      const viewportOverflow = viewport ? getComputedStyle(viewport).overflow : "";

      fx.setExtraMediaKind("video");
      fx.setExtraFileData({ path: "portrait.mp4", text: "", mediaUrl: validHex64, mime: "video/mp4", width: 1080, height: 1920, duration: 92 });
      fx.setExtraView("media");
      await waitFor(() => {
        const stage = document.querySelector(".file-video-box, .file-video-stage");
        const rect = stage?.getBoundingClientRect();
        return Boolean(
          stage?.querySelector("video") &&
            stage.style.width.endsWith("px") &&
            stage.style.height.endsWith("px") &&
            rect &&
            rect.width > 0 &&
            rect.height > 0,
        );
      }, "file video stage sized");
      const videoStage = document.querySelector(".file-video-box, .file-video-stage");
      const videoEl = videoStage?.querySelector("video");
      const videoControls = videoEl?.hasAttribute("controls");
      const videoPreload = videoEl?.getAttribute("preload");
      const videoStageRect = videoStage?.getBoundingClientRect();
      const videoStyleAspect = videoStage?.style.aspectRatio || "";
      const videoRectWidth = videoStageRect?.width ?? 0;
      const videoRectHeight = videoStageRect?.height ?? 0;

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
        videoStyleAspect,
        videoRectWidth,
        videoRectHeight,
      };
    })()`);

    assert.equal(domRes.colorCount, 73);
    assert.equal(domRes.sizeCount, 9);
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
    assert.ok(["none", "metadata"].includes(domRes.videoPreload), `文件页视频不得设为 preload=auto 全量预加载，实得 ${domRes.videoPreload}`);
    assert.ok(
      domRes.videoRectWidth > 0 && domRes.videoRectHeight > 0,
      `竖屏视频容器须具备有效渲染尺寸，实得 ${domRes.videoRectWidth}x${domRes.videoRectHeight}`,
    );
    if (domRes.videoStyleAspect) {
      assert.match(domRes.videoStyleAspect, /^1080\s*\/\s*1920$/, `style.aspectRatio 须精确匹配 1080 / 1920，实得 ${domRes.videoStyleAspect}`);
    }
    const actualVideoRatio = domRes.videoRectWidth / domRes.videoRectHeight;
    assert.ok(
      Math.abs(actualVideoRatio - 1080 / 1920) < 0.03,
      `竖屏视频渲染容器宽高比须精确贴合 1080/1920 (0.5625)，实得 ${actualVideoRatio.toFixed(4)} (${domRes.videoRectWidth}x${domRes.videoRectHeight})`,
    );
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
      // LP-0282：停止在途按钮保持「停止任务」锁宽可见文案，进度语义由 aria-label="正在请求停止" 与 aria-busy="true" 承载。
      const stopBtnRequesting = [...document.querySelectorAll('[data-reader-view="task"] button')].find(b =>
        b.getAttribute("aria-label")?.includes("正在请求停止"),
      );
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
        hasSelectedThread: true,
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

      // 移动端点击主会话文本关闭菜单（PointerEvent 规范默认 isPrimary=false，显式模拟主指针点击）
      const mainText = document.getElementById("main-chat-text");
      mainText.dispatchEvent(new PointerEvent("pointerdown", { clientX: 50, clientY: 120, bubbles: true, isPrimary: true, button: 0, pointerId: 1 }));
      mainText.dispatchEvent(new PointerEvent("pointerup", { clientX: 50, clientY: 120, bubbles: true, isPrimary: true, button: 0, pointerId: 1 }));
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
          completedSubagents: [{ id: "c-1", name: "完成1", status: "completed", colorToken: "#2b7b50" }],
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
    assert.match(res.emptyText, /此表格为空/);
    assert.equal(res.emptyText.includes("此工作表为空"), false, "空表格不得重复展示「此工作表为空」描述");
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

    // 左栏并发收起不破坏右栏状态；在右栏过渡进行中直接 convergeInstant 必须打断过渡并释放锚点锁
    const leftExit = ctrl.transition({ side: "left", open: false, widthPx: 260, reason: "toggle" });
    assert.equal(leftExit.phase, "closing");
    assert.equal(ctrl.isAnchorLocked(), true, "过渡进行中必须持有锚点锁");
    const unlockedBeforeCtx = unlocked.length;
    const ctxSnap = ctrl.convergeInstant("right", "context-switch", { open: false, widthPx: 480 });
    assert.equal(ctxSnap.isTransitioning, false, "context-switch 必须立即打断进行中的右栏过渡");
    assert.equal(ctxSnap.open, false);
    assert.equal(ctxSnap.anchorToken, null, "打断过渡后右栏 anchorToken 必须清空");
    assert.equal(ctrl.getActiveAnchorTokens().includes(enterSnap.anchorToken), false, "打断右栏过渡后必须立即移除右栏锚点令牌");
    assert.equal(ctrl.getActiveAnchorTokens().includes(leftExit.anchorToken), true, "打断右栏不得误释放左栏并发锚点令牌");
    assert.equal(ctrl.isAnchorLocked(), true, "左栏仍在过渡时控制器须保持锚点锁定");
    ctrl.completeTransition("left", leftExit.anchorToken);
    assert.equal(ctrl.isAnchorLocked(), false, "左栏收尾完成后不得残留锚点锁");
    assert.ok(unlocked.length > unlockedBeforeCtx, "双栏令牌均释放后必须触发 onUnlockAnchor");

    // 断点变更同样须打断进行中的过渡并释放锁
    const reEnter = ctrl.transition({ side: "right", open: true, widthPx: 480, reason: "toggle" });
    assert.equal(reEnter.isTransitioning, true);
    assert.equal(ctrl.isAnchorLocked(), true);
    const unlockedBeforeBp = unlocked.length;
    const bpSnap = ctrl.convergeInstant("right", "breakpoint", { open: false, widthPx: 480 });
    assert.equal(bpSnap.isTransitioning, false, "breakpoint 必须立即打断进行中的过渡");
    assert.equal(bpSnap.anchorToken, null);
    assert.equal(ctrl.isAnchorLocked(), false, "breakpoint 打断后不得残留锚点锁");
    assert.ok(unlocked.length > unlockedBeforeBp, "breakpoint 打断后必须释放锚点锁");
    ctrl.dispose();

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

  // =========================================================================
  // LPK-reader-01 功能逻辑对齐回归测试（LP-0281 / LP-0186 / LP-0201 / LP-0268 / LP-0267 / LP-0271）
  // =========================================================================

  // 旧用例：scripts/workspace-tabs.test.mjs::桌面文件、变更与详情保留多个标签，重复路径复用，切换保留原视图
  // + 切换会话保留各自标签与内容，后台回调不跨目标，授权变化释放全部页面
  test("LP-0281: 桌面文件、变更与详情切换/折叠/切会话隐藏保活，保留原 DOM 与滚动位置 125 且不重载", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      fx.setFilesResponder(async () =>
        Array.from({ length: 80 }, (_, idx) => ({
          path: \`src/file-\${idx}.ts\`,
          name: \`file-\${idx}.ts\`,
          isDirectory: false,
          size: 512,
        })),
      );
      fx.store.getState().setActiveSessionScope("thread:keep-a");
      const tFiles = fx.store.getState().openTab({ kind: "files" }, "thread:keep-a");
      await new Promise(r => setTimeout(r, 80));
      const filesViewBefore = document.querySelector('[data-reader-view="files"]');
      const filesScrollBefore = filesViewBefore?.querySelector('[role="tree"]');
      if (filesViewBefore) filesViewBefore.__keepMarker = "files-dom-v1";
      if (filesScrollBefore) {
        filesScrollBefore.scrollTop = 125;
        filesScrollBefore.dispatchEvent(new Event("scroll"));
      }
      await new Promise(r => setTimeout(r, 30));

      const tFile = fx.store.getState().openTab({ kind: "file", path: "src/app.ts" }, "thread:keep-a");
      const tChanges = fx.store.getState().openTab({ kind: "changes" }, "thread:keep-a");
      const tDiff = fx.store.getState().openTab({ kind: "diff", path: "src/app.ts", section: "unstaged", repository: "" }, "thread:keep-a");
      await new Promise(r => setTimeout(r, 100));

      // 断言 4 个普通标签均在保活层中挂载，非激活项真 display:none 隐藏而非卸载
      const keepAliveNodesA = [...document.querySelectorAll('[data-tab-keepalive-scope="thread:keep-a"]')];
      const filesKeepWrapper = document.querySelector(\`[data-tab-keepalive-tab="\${tFiles.tab.id}"]\`);
      const filesKeepWrapperHiddenWhenInactive = filesKeepWrapper?.hidden ?? null;
      const filesKeepWrapperDisplayWhenInactive = filesKeepWrapper ? getComputedStyle(filesKeepWrapper).display : null;
      const loadsBeforeRoundTrip = fx.getLogs().loadCalls.length;

      // 折叠面板 -> 切会话 thread:keep-b -> 再切回 thread:keep-a 并展开 -> 切回 files 标签
      fx.store.getState().setPanelOpen(false, "thread:keep-a");
      await new Promise(r => setTimeout(r, 30));
      fx.store.getState().setActiveSessionScope("thread:keep-b");
      fx.store.getState().openTab({ kind: "file", path: "docs/other.md" }, "thread:keep-b");
      await new Promise(r => setTimeout(r, 60));

      fx.store.getState().setActiveSessionScope("thread:keep-a");
      fx.store.getState().setPanelOpen(true, "thread:keep-a");
      fx.store.getState().selectTab(tFiles.tab.id, "thread:keep-a");
      await new Promise(r => setTimeout(r, 60));

      const filesViewAfter = document.querySelector(\`[data-tab-keepalive-tab="\${tFiles.tab.id}"] [data-reader-view="files"]\`);
      const filesScrollAfter = filesViewAfter?.querySelector('[role="tree"]');
      const sameDomNode = filesViewAfter === filesViewBefore && filesViewAfter?.__keepMarker === "files-dom-v1";
      const restoredDomScrollTop = filesScrollAfter?.scrollTop ?? -1;
      const loadsForScopeAAfterRoundTrip = fx.getLogs().loadCalls.filter(c => c.scopeKey === "thread:keep-a").length;
      const loadsForScopeABeforeRoundTrip = loadsBeforeRoundTrip;

      // 更换授权清空全部保活 DOM
      fx.store.getState().resetForAuthChange();
      await new Promise(r => setTimeout(r, 30));
      const keepAliveAfterReset = document.querySelectorAll("[data-tab-keepalive-tab]").length;

      return {
        keepAliveCountA: keepAliveNodesA.length,
        filesKeepWrapperHiddenWhenInactive,
        filesKeepWrapperDisplayWhenInactive,
        sameDomNode,
        restoredDomScrollTop,
        loadsForScopeABeforeRoundTrip,
        loadsForScopeAAfterRoundTrip,
        keepAliveAfterReset,
        tabIds: [tFiles.tab.id, tFile.tab.id, tChanges.tab.id, tDiff.tab.id],
      };
    })()`);

    assert.equal(res.keepAliveCountA, 4, "4 个普通标签（files/file/changes/diff）必须全部留在桌面保活层");
    assert.equal(res.filesKeepWrapperHiddenWhenInactive, true, "切走后原普通标签须隐藏保活而不卸载");
    assert.equal(res.filesKeepWrapperDisplayWhenInactive, "none", "阶段 3.7（3.7-4）：非激活保活标签计算样式必须为 display:none 彻底退出布局树");
    assert.equal(res.sameDomNode, true, "折叠面板并跨会话切回后必须复用原 DOM 节点不卸载重建");
    assert.equal(res.restoredDomScrollTop, 125, "切回后实际滚动容器 scrollTop 必须精准恢复为 125");
    assert.equal(res.loadsForScopeAAfterRoundTrip, res.loadsForScopeABeforeRoundTrip, "重新展开与切回不得重新初始化读取");
    assert.equal(res.keepAliveAfterReset, 0, "更换授权后必须释放全部保活 DOM");
  });

  // 旧用例：scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs::UI-005: 文件右键菜单按文件格式、入口与平台动态隐藏不适用项，且无悬空分隔线
  test("LP-0186: UI-005 文件右键菜单统一走 object-capabilities，按格式/入口/平台动态隐藏不适用项且无悬空分隔线", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(() => {
      const fx = window.__readerFixture;
      const localMod = fx.localFileMenuMod || {};
      const readerMenuMod = fx.readerFileContextMenuMod || {};
      if (typeof localMod.buildLocalFileContextMenuOptions !== "function") {
        return { error: "localFileMenuController 缺少 buildLocalFileContextMenuOptions 导出" };
      }
      if (typeof readerMenuMod.buildReaderFileContextMenuItems !== "function") {
        return { error: "ReaderFileContextMenu 缺少 buildReaderFileContextMenuItems 导出" };
      }
      const revealed = [];
      const build = (overrides = {}) =>
        localMod.buildLocalFileContextMenuOptions({
          valid: true,
          path: "src/app.ts",
          kind: "file",
          android: false,
          readOnly: false,
          canOpenFile: true,
          onOpenFile: () => {},
          showIndependentWindow: true,
          canOpenIndependentWindow: true,
          onOpenIndependentWindow: () => {},
          canOpenBrowser: true,
          onOpenBrowser: () => {},
          opening: {
            disabled: false,
            submenu: [],
            revealFile: () => revealed.push(overrides.path || "src/app.ts"),
          },
          fullPath: "E:\\\\repo\\\\file",
          relativePath: "file",
          ...overrides,
        });
      const values = items => Array.from(items, item => item.value);
      const code = build({ path: "src/app.ts" });
      code.find(i => i.value === "revealFile")?.action?.();
      const officeResults = ["report.xlsx", "spec.docx", "deck.pptx", "bundle.zip", "demo.mp4", "voice.mp3"].map(filePath => {
        const fileItems = build({ path: filePath, kind: "file" });
        const changeItems = build({ path: filePath, kind: "change" });
        const remoteChange = build({ path: filePath, kind: "change", showIndependentWindow: false, opening: null });
        return {
          filePath,
          file: values(fileItems),
          change: values(changeItems),
          remoteChange: values(remoteChange),
          remoteChangeFirstSep: remoteChange[0]?.separatorBefore,
        };
      });
      const binResults = ["legacy.doc", "old.xls", "archive.7z", "setup.exe", "design.psd", "movie.mkv"].map(filePath => {
        const desktopBin = build({ path: filePath, kind: "file" });
        const remoteBin = build({ path: filePath, kind: "file", showIndependentWindow: false, opening: null });
        return {
          filePath,
          desktop: values(desktopBin),
          remote: values(remoteBin),
          remoteFirstSep: remoteBin[0]?.separatorBefore,
        };
      });
      const deletedText = build({ path: "src/removed.ts", kind: "change", status: "D" });
      const deletedImg = build({ path: "assets/removed.png", kind: "change", status: "D" });
      const deletedBin = build({ path: "dist/removed.7z", kind: "change", status: "D" });
      const outside = build({ path: "C:/Users/u/.codex/config.toml", fullPath: "C:/Users/u/.codex/config.toml", relativePath: "" });
      const missingProbed = build({
        path: "docs/missing.html",
        capabilities: {
          exists: false,
          canPreview: false,
          canOpenBrowserDesktop: false,
          canOpenBrowserAndroid: false,
          canReveal: false,
          canOpenIn: false,
          openInCategory: "none",
        },
      });
      const readerDeletedBin = readerMenuMod.buildReaderFileContextMenuItems({
        target: { kind: "change", path: "dist/removed.7z", status: "D", absolutePath: "E:\\\\repo\\\\dist\\\\removed.7z" },
        isDesktopClient: true,
        isAndroidContainer: false,
        allowHtmlPreview: true,
        readOnly: false,
        onOpenInRightTab: () => {},
        onOpenIndependentWindow: () => {},
        onRevealInFolder: () => {},
        onOpenInApp: () => {},
        onQuoteTarget: () => {},
        copyText: () => {},
      });
      const readerUnsupportedRemote = readerMenuMod.buildReaderFileContextMenuItems({
        target: { kind: "file", path: "setup.exe", absolutePath: "E:\\\\repo\\\\setup.exe" },
        isDesktopClient: false,
        isAndroidContainer: false,
        allowHtmlPreview: true,
        readOnly: true,
        onOpenInRightTab: () => {},
        onOpenIndependentWindow: () => {},
        onRevealInFolder: () => {},
        onOpenInApp: () => {},
        onQuoteTarget: () => {},
        copyText: () => {},
      });
      return {
        error: null,
        codeValues: values(code),
        codeCopySep: code.find(i => i.value === "copyPath")?.separatorBefore,
        revealed,
        browserMatrix: ["docs/index.html", "assets/logo.png", "assets/icon.svg"].map(filePath => ({
          filePath,
          desktop: values(build({ path: filePath, android: false })).includes("openBrowser"),
          android: values(build({ path: filePath, android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        })),
        pdfDesktop: values(build({ path: "docs/spec.pdf", android: false })).includes("openBrowser"),
        pdfAndroid: values(build({ path: "docs/spec.pdf", android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        readOnlyHtml: values(build({ path: "docs/index.html", android: false, readOnly: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        androidLargePng: values(build({ path: "assets/large.png", size: 5 * 1024 * 1024, android: true, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        androidNoThreadHtml: values(build({ path: "docs/index.html", android: true, canOpenBrowser: false, showIndependentWindow: false, opening: null })).includes("openBrowser"),
        officeResults,
        binResults,
        deletedTextValues: values(deletedText),
        deletedTextCopySep: deletedText.find(i => i.value === "copyPath")?.separatorBefore,
        deletedImgValues: values(deletedImg),
        deletedBinValues: values(deletedBin),
        deletedBinFirstSep: deletedBin[0]?.separatorBefore,
        outsideValues: values(outside),
        missingValues: values(missingProbed),
        missingFirstSep: missingProbed[0]?.separatorBefore,
        readerDeletedBinIds: readerDeletedBin.map(item => item.id),
        readerDeletedBinFirstSep: readerDeletedBin[0]?.separatorBefore,
        readerUnsupportedRemoteIds: readerUnsupportedRemote.map(item => item.id),
        readerUnsupportedRemoteFirstSep: readerUnsupportedRemote[0]?.separatorBefore,
      };
    })()`);

    assert.equal(res.error, null, res.error || "");
    assert.deepEqual(res.codeValues, ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath", "copyRelativePath"]);
    assert.equal(res.codeCopySep, true);
    assert.deepEqual(res.revealed, ["src/app.ts"]);
    for (const row of res.browserMatrix) {
      assert.equal(row.desktop, true, `${row.filePath} desktop`);
      assert.equal(row.android, true, `${row.filePath} android`);
    }
    assert.equal(res.pdfDesktop, true, "PDF 桌面端显示浏览器打开");
    assert.equal(res.pdfAndroid, false, "PDF Android 隐藏浏览器打开");
    assert.equal(res.readOnlyHtml, false, "非 Android 只读远程隐藏浏览器打开");
    assert.equal(res.androidLargePng, false, "Android 超 4 MiB 图片隐藏浏览器打开");
    assert.equal(res.androidNoThreadHtml, false, "Android 新建页无 threadId 隐藏浏览器打开");
    for (const row of res.officeResults) {
      assert.deepEqual(row.file, ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath", "copyRelativePath"], `${row.filePath} 文件页`);
      assert.deepEqual(row.change, ["revealFile", "openIn", "copyPath", "copyRelativePath"], `${row.filePath} 变更页桌面端`);
      assert.deepEqual(row.remoteChange, ["copyPath", "copyRelativePath"], `${row.filePath} 变更页远程端`);
      assert.equal(row.remoteChangeFirstSep, undefined, `${row.filePath} 复制区上方无打开项时不留悬空分隔线`);
    }
    for (const row of res.binResults) {
      assert.deepEqual(row.desktop, ["revealFile", "openIn", "copyPath", "copyRelativePath"], `${row.filePath} 桌面端`);
      assert.deepEqual(row.remote, ["copyPath", "copyRelativePath"], `${row.filePath} 远程端`);
      assert.equal(row.remoteFirstSep, undefined, `${row.filePath} 无悬空分隔线`);
    }
    assert.deepEqual(res.deletedTextValues, ["openFile", "openPreviewWindow", "copyPath", "copyRelativePath"]);
    assert.equal(res.deletedTextCopySep, true);
    assert.deepEqual(res.deletedImgValues, ["openFile", "openPreviewWindow", "copyPath", "copyRelativePath"]);
    assert.deepEqual(res.deletedBinValues, ["copyPath", "copyRelativePath"]);
    assert.equal(res.deletedBinFirstSep, undefined, "已删除二进制变更无悬空分隔线");
    assert.deepEqual(res.outsideValues, ["openFile", "openPreviewWindow", "revealFile", "openIn", "copyPath"]);
    assert.deepEqual(res.missingValues, ["copyPath", "copyRelativePath"]);
    assert.equal(res.missingFirstSep, undefined, "磁盘已删正文引用无悬空分隔线");
    assert.deepEqual(res.readerDeletedBinIds, ["copy-absolute-path", "copy-relative-path"]);
    assert.equal(res.readerDeletedBinFirstSep, undefined);
    assert.deepEqual(res.readerUnsupportedRemoteIds, ["copy-absolute-path", "copy-relative-path"]);
    assert.equal(res.readerUnsupportedRemoteFirstSep, undefined);
  });

  // 旧用例：scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs::UI-005：各端工作区只读端点与统一清单同步
  test("LP-0186: UI-005 各端工作区只读端点与统一清单同步", async () => {
    const { WORKSPACE_READ_ENDPOINTS, WORKSPACE_READ_ENDPOINT_BY_PATH } = await import("../assets/harness/channels.js");
    const rustHttpApiSource = await readFile(path.join(REPO_ROOT, "crates/elves-harness/src/http_api.rs"), "utf8");
    const rustChannelsSource = await readFile(path.join(REPO_ROOT, "crates/elves-harness/src/channels.rs"), "utf8");
    const androidOriginSource = await readFile(path.join(REPO_ROOT, "apps/elves-android/app/src/main/java/com/junxin367/elves/ServiceOrigin.java"), "utf8");
    const httpClean = stripRustComments(rustHttpApiSource);
    const httpMasked = stripRustComments(rustHttpApiSource, { maskLiterals: true });
    const channelsClean = stripRustComments(rustChannelsSource);
    const javaClean = stripJavaComments(androidOriginSource);

    // 结构化提取 http_api.rs 路由集合与 ws_rpc_http_mapping POST 映射表
    const httpRoutes = new Set([...httpClean.matchAll(/\.route\s*\(\s*"([^"]+)"/g)].map(m => m[1]));
    const wsFnStart = httpMasked.indexOf("fn ws_rpc_http_mapping");
    assert.ok(wsFnStart >= 0, "http_api.rs 必须包含 ws_rpc_http_mapping");
    const wsOpen = httpMasked.indexOf("{", wsFnStart);
    const wsFnBlock = extractBalancedBraceBlock(httpClean, httpMasked, wsOpen);
    assert.ok(wsFnBlock, "ws_rpc_http_mapping 函数体大括号必须闭合");
    const wsPostMappings = new Map(
      [...wsFnBlock.body.matchAll(/"([^"]+)"\s*=>\s*Some\s*\(\s*\(\s*Method::POST\s*,\s*"([^"]+)"\s*\)\s*\)/g)].map(m => [m[1], m[2]]),
    );

    // 结构化提取 channels.rs WORKSPACE_READ_PATHS 数组
    const readPathsMatch = /const\s+WORKSPACE_READ_PATHS\s*:[^=]+=\s*&\[([\s\S]*?)\];/.exec(channelsClean);
    assert.ok(readPathsMatch, "channels.rs 必须定义 WORKSPACE_READ_PATHS 数组");
    const channelsReadPaths = new Set([...readPathsMatch[1].matchAll(/"([^"]+)"/g)].map(m => m[1]));

    // AST 提取 dev-harness.mjs 中静态字符串路径
    const devHarnessAst = parseTsxFile(path.join(REPO_ROOT, "scripts/dev-harness.mjs"));
    const devHarnessPaths = new Set();
    hasAstNode(devHarnessAst.program, node => {
      if (node.type === "Literal" && typeof node.value === "string" && node.value.startsWith("/api/workspace/")) {
        devHarnessPaths.add(node.value);
      }
      return false;
    });

    // 结构化提取 ServiceOrigin.java 中 .equals(path) 白名单路径
    const androidReadPaths = new Set([...javaClean.matchAll(/"([^"]+)"\s*\.\s*equals\s*\(\s*path\s*\)/g)].map(m => m[1]));

    assert.ok(WORKSPACE_READ_ENDPOINTS.length >= 9);
    const fcEntry = WORKSPACE_READ_ENDPOINT_BY_PATH.get("/api/workspace/file-capabilities");
    assert.deepEqual(fcEntry, {
      path: "/api/workspace/file-capabilities",
      wsAction: "workspace/file-capabilities",
      timeoutMs: 45000,
      secondaryAllowed: true,
    });
    for (const entry of WORKSPACE_READ_ENDPOINTS) {
      assert.equal(httpRoutes.has(entry.path), true, `http_api.rs HTTP 路由缺少 ${entry.path}`);
      assert.equal(wsPostMappings.get(entry.wsAction), entry.path, `http_api.rs ws_rpc_http_mapping 缺少或错配 ${entry.wsAction}`);
      assert.equal(
        channelsReadPaths.has(entry.path),
        Boolean(entry.secondaryAllowed),
        entry.secondaryAllowed
          ? `channels.rs WORKSPACE_READ_PATHS 缺少 ${entry.path}`
          : `channels.rs WORKSPACE_READ_PATHS 不应包含本机桌面专属的 ${entry.path}`,
      );
      assert.equal(devHarnessPaths.has(entry.path), true, `dev-harness.mjs 缺少 ${entry.path}`);
      assert.equal(androidReadPaths.has(entry.path), true, `Android ServiceOrigin.java 缺少 ${entry.path}`);
    }
  });

  // 旧用例：scripts/workspace-tabs.test.mjs::占用锁只认明确外部持有，解除后恢复剩余状态且隐藏标签同步菜单
  test("LP-0201: 占用锁只认明确外部持有，关联快照保留 externalWriter，解除后恢复剩余状态且隐藏标签同步菜单", async () => {
    for (const detail of [{ readOnly: true }, { externalWriter: "true" }, { externalWriter: null }, { sideThreadAttention: { externalWriter: true } }]) {
      assert.equal(sessionStatusPresentation(detail).state, "idle");
    }
    const schedule = { count: 1, nextSendAtMs: Date.now() + 60_000 };
    for (const [detail, expected] of [
      [{ requests: [{ method: "item/tool/requestUserInput" }] }, "reply"],
      [{ running: true }, "active"],
      [{ lastTurnOutcome: { status: "failed" } }, "error"],
      [{ hasUnreadTurn: true }, "unread"],
      [{ scheduledMessageSummary: schedule }, "scheduled"],
      [{}, "idle"],
    ]) {
      assert.equal(sessionStatusPresentation({ ...detail, externalWriter: true }).state, "occupied");
      assert.equal(sessionStatusPresentation({ ...detail, externalWriter: false }).state, expected);
    }

    const store = createReaderStore({ storage: null });
    store.getState().setActiveSessionScope("thread:main");
    const sideUpdates = [];
    const controller = readerControllerMod.createReaderController({
      readerStore: store,
      transport: {
        request: async reqPath => {
          if (reqPath === "/api/read/relatedThreads") {
            return {
              threadId: "main",
              subagents: [],
              completedSubagents: [],
              sideThreadsComplete: true,
              sideThreads: [
                {
                  id: "held-side",
                  parentThreadId: "main",
                  title: "占用的侧边",
                  ephemeral: false,
                  externalWriter: true,
                  hasUnreadTurn: true,
                  requests: [{ method: "item/tool/requestUserInput" }],
                  lastTurnOutcome: { status: "failed" },
                  backgroundTaskItems: [{ id: "bg-1" }],
                },
              ],
            };
          }
          return {};
        },
        action: async () => ({}),
      },
      onSideThreadState: (id, value) => sideUpdates.push([id, value]),
    });

    const snap = await controller.refreshRelatedSnapshot("main", { scopeKey: "thread:main", force: true });
    assert.equal(snap.sideThreads[0].externalWriter, true, "normalizeRelatedSnapshot 必须保留 externalWriter: true");
    assert.equal(snap.sideThreads[0].requests?.length, 1, "normalizeRelatedSnapshot 必须保留 requests");
    assert.equal(snap.sideThreads[0].lastTurnOutcome?.status, "failed", "normalizeRelatedSnapshot 必须保留 lastTurnOutcome");
    assert.equal(snap.sideThreads[0].backgroundTaskItems?.length, 1, "normalizeRelatedSnapshot 必须保留 backgroundTaskItems");

    const openedSide = store.getState().openTab(
      {
        kind: "side",
        threadId: "held-side",
        title: "占用的侧边",
        sideSessionData: snap.sideThreads[0],
      },
      "thread:main",
    );
    assert.equal(resolveSideThreadStatusBadge(openedSide.tab.sideSessionData).state, "occupied");
    assert.match(resolveSideThreadStatusBadge(openedSide.tab.sideSessionData).label, /已在另一个应用中打开，当前仅可查看/);

    // 切到文件标签使侧边标签隐藏，随后侧边面板上报解除占用后的 unread 状态（不显式传 externalWriter: false）
    const openedFile = store.getState().openTab({ kind: "file", path: "keep.md" }, "thread:main");
    assert.equal(store.getState().sessions["thread:main"].activeTabId, openedFile.tab.id);
    assert.equal(typeof controller.syncSideThreadState, "function", "readerController 必须提供 syncSideThreadState 同步隐藏侧边状态");
    controller.syncSideThreadState(
      "held-side",
      {
        running: false,
        unread: true,
        displayStatus: { state: "unread", label: "有未读消息" },
      },
      { scopeKey: "thread:main", source: "pane" },
    );

    const hiddenTab = store.getState().sessions["thread:main"].tabs.find(t => t.id === openedSide.tab.id);
    assert.equal(hiddenTab.sideSessionData.externalWriter, false, "收到非 occupied 权威状态后必须清除残留 externalWriter");
    assert.equal(resolveSideThreadStatusBadge(hiddenTab.sideSessionData).state, "unread");
    assert.equal(store.getState().sessions["thread:main"].activeTabId, openedFile.tab.id, "更新隐藏侧边状态不得切换当前选中的文件标签");
    assert.equal(sideUpdates.at(-1)?.[0], "held-side");
    assert.equal(sideUpdates.at(-1)?.[1]?.displayStatus?.state, "unread", "隐藏侧边状态变更必须同步通知外部菜单回调");
    assert.equal(
      controller.getCachedRelatedSnapshot("main")?.sideThreads.find(s => s.threadId === "held-side")?.displayStatus?.state,
      "unread",
      "隐藏侧边状态变更必须同步更新 relatedSnapshots 缓存",
    );
    controller.dispose();
  });

  // 旧用例：scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs::
  // 1) 多仓库变更按仓库隔离同名路径，保留分组信息和各仓库折叠状态
  // 2) 多仓库变更拒绝越界、重复仓库和错误仓库的详情，同时兼容单仓库旧响应
  test("LP-0268: 多仓库变更校验拒绝越界/重复仓库/错误仓库详情，兼容单仓库旧响应，并持久化各仓库折叠状态", async () => {
    const file = { repository: "alpha", path: "same.txt", section: "untracked", status: "A" };
    const repository = { path: "alpha", root: "D:/workspace/alpha", fileCount: 1, truncated: false, error: null };
    const baseResponse = {
      ok: true,
      root: "D:/workspace",
      revision: "b".repeat(64),
      truncated: false,
      repositories: [repository],
      files: [file],
    };

    // 1) 越界仓库路径与重复仓库均须被 loadChanges 拒绝并报「变更列表响应无效」
    for (const badPayload of [
      ...["../outside", "/outside", "C:/outside", "alpha/.git/objects"].map(badPath => ({
        ...baseResponse,
        files: [{ ...file, repository: badPath }],
      })),
      { ...baseResponse, repositories: [repository, repository] },
    ]) {
      const store = createReaderStore({ storage: null });
      store.getState().setActiveSessionScope("thread:bad-changes");
      const ctrl = readerControllerMod.createReaderController({
        readerStore: store,
        transport: {
          request: async reqPath => {
            if (reqPath === "/api/workspace/changes") return badPayload;
            throw new Error(`unexpected ${reqPath}`);
          },
          action: async () => ({}),
        },
      });
      const tabId = await ctrl.openChangesTab({ threadId: "bad-changes" });
      const tab = store.getState().sessions["thread:bad-changes"].tabs.find(t => t.id === tabId);
      assert.equal((tab.changesData ?? []).length, 0, "非法多仓库响应不得渲染任何变更项");
      assert.equal(tab.loadState, "error");
      assert.match(tab.errorMessage || "", /变更列表响应无效/, "非法多仓库响应须报列表响应无效");
      ctrl.dispose();
    }

    // 2) 合法详情应正常加载；返回错误仓库（beta != alpha）或越界仓库详情必须被 loadDiff 拒绝
    const validDetail = {
      ok: true,
      ...file,
      root: baseResponse.root,
      revision: baseResponse.revision,
      kind: "text",
      truncated: false,
      diff: "+alpha",
    };
    const okStore = createReaderStore({ storage: null });
    okStore.getState().setActiveSessionScope("thread:ok-diff");
    const okCtrl = readerControllerMod.createReaderController({
      readerStore: okStore,
      transport: {
        request: async reqPath => (reqPath === "/api/workspace/changes" ? baseResponse : validDetail),
        action: async () => ({}),
      },
    });
    const okDiffId = await okCtrl.openDiffTab({ threadId: "ok-diff" }, { path: "same.txt", section: "untracked", repository: "alpha" });
    assert.equal(okStore.getState().sessions["thread:ok-diff"].tabs.find(t => t.id === okDiffId)?.diffData?.diffText, "+alpha");
    okCtrl.dispose();

    const wrongStore = createReaderStore({ storage: null });
    wrongStore.getState().setActiveSessionScope("thread:wrong-diff");
    const wrongCtrl = readerControllerMod.createReaderController({
      readerStore: wrongStore,
      transport: {
        request: async reqPath => (reqPath === "/api/workspace/changes" ? baseResponse : { ...validDetail, repository: "beta" }),
        action: async () => ({}),
      },
    });
    const wrongDiffId = await wrongCtrl.openDiffTab({ threadId: "wrong-diff" }, { path: "same.txt", section: "untracked", repository: "alpha" });
    const wrongTab = wrongStore.getState().sessions["thread:wrong-diff"].tabs.find(t => t.id === wrongDiffId);
    assert.equal(wrongTab.diffData, null, "错误仓库的详情不得写入 diffData");
    assert.equal(wrongTab.loadState, "error");
    assert.match(wrongTab.errorMessage || "", /变更详情响应无效/);
    wrongCtrl.dispose();

    // 3) 兼容无 repositories 字段的旧单仓库响应
    const legacyStore = createReaderStore({ storage: null });
    legacyStore.getState().setActiveSessionScope("thread:legacy-changes");
    const legacyCtrl = readerControllerMod.createReaderController({
      readerStore: legacyStore,
      transport: {
        request: async () => ({
          ok: true,
          root: "D:/workspace",
          revision: "c".repeat(64),
          truncated: false,
          files: [{ path: "legacy.txt", section: "untracked", status: "A" }],
        }),
        action: async () => ({}),
      },
    });
    const legacyTabId = await legacyCtrl.openChangesTab({ threadId: "legacy-changes" });
    const legacyTab = legacyStore.getState().sessions["thread:legacy-changes"].tabs.find(t => t.id === legacyTabId);
    assert.equal(legacyTab.loadState, "ready");
    assert.equal(legacyTab.changesData.length, 1);
    assert.equal(legacyTab.changesData[0].path, "legacy.txt");
    legacyCtrl.dispose();

    // 4) 浏览器中验证多仓库同名路径隔离、分支标签与各仓库折叠状态持久化（卸载重挂载后恢复）
    await resetBrowserFixture();
    const uiRes = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      localStorage.clear();
      fx.setChangesResponder(async () => ({
        root: "D:/workspace",
        revision: "a".repeat(64),
        truncated: false,
        git: { branch: "main", detachedHead: null },
        repositories: [
          { path: "web/alpha", root: "D:/workspace/web/alpha", fileCount: 1, truncated: false, error: null, git: { branch: "feature/alpha", detachedHead: null } },
          { path: "web/beta", root: "D:/workspace/web/beta", fileCount: 1, truncated: false, error: null, git: { branch: "release/beta", detachedHead: null } },
        ],
        files: [
          { repository: "web/alpha", path: "src/app.ts", section: "unstaged", status: "M" },
          { repository: "web/beta", path: "src/app.ts", section: "unstaged", status: "M" },
        ],
      }));
      fx.store.getState().setActiveSessionScope("thread:multi-repo");
      const tab = fx.store.getState().openTab({ kind: "changes" }, "thread:multi-repo").tab;
      await new Promise(r => setTimeout(r, 80));

      const repoHeaders = [...document.querySelectorAll('[data-change-repo] > button[aria-expanded]')];
      const fileButtonsBefore = [...document.querySelectorAll('[data-reader-view="changes"] [data-change-repo] section button[title]')];
      const ariaLabels = fileButtonsBefore.map(btn => btn.getAttribute("aria-label") || "");
      // 折叠第一个仓库（web/alpha）
      repoHeaders[0]?.click();
      await new Promise(r => setTimeout(r, 40));
      const collapsedBeforeUnmount = document.querySelectorAll('[data-change-repo] > button[aria-expanded]')[0]?.getAttribute("aria-expanded");

      // 关闭标签并重新打开变更页，模拟重进/重载后仍恢复各仓库折叠状态
      fx.store.getState().closeTab(tab.id, "thread:multi-repo");
      await new Promise(r => setTimeout(r, 30));
      fx.store.getState().openTab({ kind: "changes" }, "thread:multi-repo");
      await new Promise(r => setTimeout(r, 80));
      const headersAfterReopen = [...document.querySelectorAll('[data-change-repo] > button[aria-expanded]')];
      return {
        repoCount: repoHeaders.length,
        ariaLabels,
        collapsedBeforeUnmount,
        alphaExpandedAfterReopen: headersAfterReopen[0]?.getAttribute("aria-expanded") ?? null,
        betaExpandedAfterReopen: headersAfterReopen[1]?.getAttribute("aria-expanded") ?? null,
      };
    })()`);
    assert.equal(uiRes.repoCount, 2, "两个仓库应渲染为两个独立分组节");
    assert.ok(
      uiRes.ariaLabels.some(l => l.includes("web/alpha/src/app.ts")),
      "同名路径须带 web/alpha/src/app.ts 隔离标识",
    );
    assert.ok(
      uiRes.ariaLabels.some(l => l.includes("web/beta/src/app.ts")),
      "同名路径须带 web/beta/src/app.ts 隔离标识",
    );
    assert.equal(uiRes.collapsedBeforeUnmount, "false");
    assert.equal(uiRes.alphaExpandedAfterReopen, "false", "重进后 web/alpha 仓库折叠状态必须持久化恢复");
    assert.equal(uiRes.betaExpandedAfterReopen, "true", "重进后 web/beta 仓库展开状态必须保持展开");
  });

  // 旧用例：scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs::
  // C2-0708 / C2-0710 / C2-0712 / C2-0713 / C2-0718 / C2-0720
  test("LP-0267: 侧边关联不完整保留持久标签、完整列表清理已移除持久标签、失败快照不复活临时侧边、关闭回执校验与隐藏等待面板静默接替", async () => {
    const store = createReaderStore({ storage: null });
    store.getState().setActiveSessionScope("thread:main");
    const relatedResponses = [
      {
        threadId: "main",
        subagents: [],
        completedSubagents: [],
        sideThreadsComplete: true,
        sideThreads: [
          { id: "saved", title: "持久侧边", ephemeral: false },
          { id: "temporary", title: "临时侧边", ephemeral: true },
        ],
      },
      {
        threadId: "main",
        subagents: [],
        completedSubagents: [],
        sideThreadsComplete: false,
        sideThreads: [{ id: "new-saved", title: "新持久侧边", ephemeral: false }],
      },
      {
        threadId: "main",
        subagents: [],
        completedSubagents: [],
        sideThreadsComplete: true,
        sideThreads: [],
      },
    ];
    const actionQueue = [];
    const ctrl = readerControllerMod.createReaderController({
      readerStore: store,
      transport: {
        request: async reqPath => {
          if (reqPath === "/api/read/relatedThreads")
            return relatedResponses.shift() ?? { threadId: "main", subagents: [], sideThreads: [], sideThreadsComplete: true };
          return {};
        },
        action: async (name, body) => {
          const handler = actionQueue.shift();
          return handler ? handler(name, body) : {};
        },
      },
    });

    // 1) 初始打开持久与临时两个侧边标签
    const snap1 = await ctrl.refreshRelatedSnapshot("main", { scopeKey: "thread:main", force: true });
    assert.deepEqual(
      snap1.sideThreads.map(s => s.threadId),
      ["saved", "temporary"],
    );
    store.getState().openTab({ kind: "side", threadId: "saved", title: "持久侧边", sideSessionData: { threadId: "saved", ephemeral: false } }, "thread:main");
    store
      .getState()
      .openTab({ kind: "side", threadId: "temporary", title: "临时侧边", sideSessionData: { threadId: "temporary", ephemeral: true } }, "thread:main");

    // 2) sideThreadsComplete=false：保留持久侧边标签，仅清理临时侧边标签，且菜单快照保留持久行不复活临时侧边
    const snap2 = await ctrl.refreshRelatedSnapshot("main", { scopeKey: "thread:main", force: true });
    assert.deepEqual(
      snap2.sideThreads.map(s => s.threadId),
      ["new-saved", "saved"],
      "失败快照须保留上次持久侧边行且不复活临时侧边",
    );
    const tabsAfterIncomplete = store
      .getState()
      .sessions["thread:main"].tabs.filter(t => t.kind === "side")
      .map(t => t.threadId);
    assert.deepEqual(tabsAfterIncomplete, ["saved"], "sideThreadsComplete=false 须保留持久标签且仅关闭临时标签");

    // 3) sideThreadsComplete=true 且空列表：自动关闭已移除的持久侧边标签
    const snap3 = await ctrl.refreshRelatedSnapshot("main", { scopeKey: "thread:main", force: true });
    assert.deepEqual(snap3.sideThreads, []);
    const tabsAfterComplete = store.getState().sessions["thread:main"].tabs.filter(t => t.kind === "side");
    assert.equal(tabsAfterComplete.length, 0, "完整列表确认缺失后必须自动关闭持久侧边标签");

    // 4) closeSideThread 回执校验：closed=false 不误关标签；跨授权迟到回执不误关新授权同名标签；隐藏关闭不切当前会话
    store
      .getState()
      .openTab({ kind: "side", threadId: "s-close", title: "待关侧边", sideSessionData: { threadId: "s-close", ephemeral: true } }, "thread:main");
    store.getState().setActiveSessionScope("thread:other");
    store.getState().openTab({ kind: "file", path: "other.ts" }, "thread:other");

    actionQueue.push(() => ({ ok: true, threadId: "s-close", parentThreadId: "main", closed: false }));
    const rejectedClose = await ctrl.closeSideThread("s-close", "main", { scopeKey: "thread:main" });
    assert.equal(rejectedClose, false, "回执 closed: false 不得按成功关闭处理");
    assert.equal(
      store.getState().sessions["thread:main"].tabs.some(t => t.threadId === "s-close"),
      true,
      "未确认关闭时必须保留侧边标签",
    );

    actionQueue.push(() => ({ ok: true, threadId: "s-close", parentThreadId: "main", closed: true, ephemeral: true }));
    const confirmedClose = await ctrl.closeSideThread("s-close", "main", { scopeKey: "thread:main" });
    assert.equal(confirmedClose, true);
    assert.equal(
      store.getState().sessions["thread:main"].tabs.some(t => t.threadId === "s-close"),
      false,
      "确认 closed: true 后必须关闭原主会话隐藏标签",
    );
    assert.equal(store.getState().activeScopeKey, "thread:other", "关闭隐藏标签不得切换当前主会话");

    // 跨授权守卫：发起关闭后在回执到达前切换授权并打开同名侧边，迟到回执不得误关新授权标签
    store.getState().openTab({ kind: "side", threadId: "s-race", title: "旧授权侧边" }, "thread:main");
    let resolveLateClose;
    actionQueue.push(
      () =>
        new Promise(resolve => {
          resolveLateClose = resolve;
        }),
    );
    const lateClosePromise = ctrl.closeSideThread("s-race", "main", { scopeKey: "thread:main" });
    ctrl.handleAuthChanged();
    store.getState().setActiveSessionScope("thread:main");
    store.getState().openTab({ kind: "side", threadId: "s-race", title: "新授权侧边" }, "thread:main");
    resolveLateClose({ ok: true, threadId: "s-race", parentThreadId: "main", closed: true });
    await lateClosePromise;
    assert.equal(
      store.getState().sessions["thread:main"].tabs.some(t => t.kind === "side" && t.threadId === "s-race"),
      true,
      "旧授权迟到关闭回执不得误关新授权下的同名侧边标签",
    );

    // 5) PC 新建侧边等待标签：用户折叠隐藏等待面板后创建完成，原位替换等待标签为侧边标签并保持面板隐藏
    const waitOpened = store.getState().openTab({ kind: "side-creation", requestId: "req-hide-1" }, "thread:main");
    store.getState().setPanelOpen(false, "thread:main");
    const replaced = store.getState().openTab(
      {
        kind: "side",
        threadId: "created-hidden-side",
        title: "隐藏接替侧边",
        replaceTabId: waitOpened.tab.id,
      },
      "thread:main",
    );
    assert.ok(replaced, "应允许通过 replaceTabId 原位替换 side-creation 等待标签");
    assert.equal(store.getState().sessions["thread:main"].open, false, "折叠隐藏等待面板后接替为侧边标签必须保留面板隐藏状态");
    assert.equal(
      store.getState().sessions["thread:main"].tabs.some(t => t.id === waitOpened.tab.id),
      false,
      "原 side-creation 等待标签应已被原位替换移除",
    );
    assert.equal(
      store.getState().sessions["thread:main"].tabs.some(t => t.kind === "side" && t.threadId === "created-hidden-side"),
      true,
    );
    ctrl.dispose();
  });

  // 旧用例：scripts/harness-ui-state/13-context-menu-live-store.case.mjs::会话工具：后台轮询不锁刷新按钮，变更列表原位复用
  test("LP-0271: 变更列表后台静默更新不禁用刷新按钮且未变行原位复用，手动刷新期间禁用并标 aria-busy 后恢复", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      const waitFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const waitFor = async (predicate, label, timeoutMs = 4000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          if (predicate()) return;
          await new Promise(r => requestAnimationFrame(r));
        }
        if (predicate()) return;
        throw new Error("waitFor timeout: " + label);
      };
      let releaseManual = null;
      let callCount = 0;
      fx.setChangesResponder(async ctx => {
        callCount += 1;
        if (ctx.force === true && callCount === 2) {
          await new Promise(resolve => {
            releaseManual = resolve;
          });
        }
        return {
          root: "/repo",
          revision: \`rev-\${callCount}\`,
          repositories: [{ path: "", root: "/repo", git: { branch: "main" } }],
          files: [
            { path: "src/a.ts", repository: "", section: "unstaged", status: callCount >= 2 ? "R" : "M", oldPath: callCount >= 2 ? "src/a-old.ts" : undefined },
          ],
        };
      });
      fx.store.getState().setActiveSessionScope("thread:refresh-busy");
      const tab = fx.store.getState().openTab({ kind: "changes" }, "thread:refresh-busy").tab;
      await waitFor(() => {
        const btn = document.querySelector('[data-reader-view="changes"] .session-tools-refresh');
        const firstRow = document.querySelector('[data-reader-view="changes"] section button[title]');
        return Boolean(btn && !btn.disabled && callCount >= 1 && firstRow);
      }, "changes initial mount");

      const refreshBtn = document.querySelector('[data-reader-view="changes"] .session-tools-refresh');
      const rowBefore = document.querySelector('[data-reader-view="changes"] section button[title]');
      if (rowBefore) rowBefore.__rowKeep = "keep-a";

      // 1) 后台静默更新：直接更新 store 数据，刷新按钮不禁用且原文件按钮原位复用
      fx.store.getState().updateTab(
        tab.id,
        {
          changesData: [
            { path: "src/a.ts", repository: "", section: "unstaged", status: "R", oldPath: "src/a-old.ts" },
            { path: "src/b.ts", repository: "", section: "unstaged", status: "A" },
          ],
          changesMeta: { root: "/repo", revision: "rev-bg", repositories: [{ path: "", root: "/repo", git: { branch: "main" } }] },
        },
        "thread:refresh-busy",
      );
      await waitFor(
        () =>
          [...document.querySelectorAll('[data-reader-view="changes"] section button[title]')].some(el =>
            (el.getAttribute("title") || el.textContent || "").includes("b.ts"),
          ),
        "background src/b.ts rendered",
      );
      const bgDisabled = refreshBtn?.disabled ?? null;
      const bgAriaBusy = refreshBtn?.getAttribute("aria-busy") ?? null;
      const rowAfterBg = document.querySelector('[data-reader-view="changes"] section button[title]');
      const rowReused = rowAfterBg === rowBefore && rowAfterBg?.__rowKeep === "keep-a";

      // 2) 手动点击刷新：请求期间禁用并标 aria-busy="true"，重复点击不重入，完成后恢复
      refreshBtn.click();
      await waitFor(
        () => refreshBtn.disabled && refreshBtn.getAttribute("aria-busy") === "true" && typeof releaseManual === "function",
        "manual refresh busy and releaseManual ready",
      );
      const manualDisabledDuring = refreshBtn.disabled;
      const manualAriaBusyDuring = refreshBtn.getAttribute("aria-busy");
      refreshBtn.click();
      await waitFrames();
      await Promise.resolve();
      const callsDuringBusy = callCount;
      releaseManual?.();
      await waitFor(
        () => !refreshBtn.disabled && refreshBtn.getAttribute("aria-busy") !== "true",
        "manual refresh restored",
      );
      const manualDisabledAfter = refreshBtn.disabled;
      const manualAriaBusyAfter = refreshBtn.getAttribute("aria-busy");

      return {
        bgDisabled,
        bgAriaBusy,
        rowReused,
        manualDisabledDuring,
        manualAriaBusyDuring,
        callsDuringBusy,
        manualDisabledAfter,
        manualAriaBusyAfter,
      };
    })()`);

    assert.equal(res.bgDisabled, false, "后台静默更新不得禁用刷新按钮");
    assert.notEqual(res.bgAriaBusy, "true", "后台静默更新不得标记 aria-busy");
    assert.equal(res.rowReused, true, "未变化文件的按钮在后台更新后须原位复用");
    assert.equal(res.manualDisabledDuring, true, "手动刷新期间必须禁用刷新按钮");
    assert.equal(res.manualAriaBusyDuring, "true", '手动刷新期间必须标记 aria-busy="true"');
    assert.equal(res.callsDuringBusy, 2, "手动刷新期间重复点击不得重入发起新请求");
    assert.equal(res.manualDisabledAfter, false, "手动刷新结束后必须恢复刷新按钮可用");
    assert.notEqual(res.manualAriaBusyAfter, "true", "手动刷新结束后必须清除 aria-busy");
  });

  // 搬运旧用例：scripts/harness-ui-state/01-navigation-settings.case.mjs:2380
  test("LP-0021: 后台任务同步不因菜单轮询重置计时，断线退役旧快照防止重连复活，切换会话清除运行提示", async () => {
    await resetBrowserFixture();
    const res = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      const waitFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const waitForRender = async (predicate = null, label = "render", timeoutMs = 4000) => {
        if (predicate) {
          const deadline = performance.now() + timeoutMs;
          while (performance.now() < deadline) {
            if (predicate()) break;
            await new Promise(r => requestAnimationFrame(r));
          }
          if (!predicate()) throw new Error("waitForRender timeout: " + label);
        }
        await waitFrames();
      };
      let clock = 1000;
      const itemsA = [{ id: "task", kind: "local_bash", name: "任务", status: "running", elapsedMs: 5000 }];
      const baseSnap = {
        threadId: "a",
        subagents: [],
        completedSubagents: [],
        completedSubagentCount: 0,
        sideThreads: [],
        backgroundTasks: itemsA,
        loadedAtMs: 1000,
      };
      const renderMenu = props => {
        fx.setMenuProps({
          open: true,
          connected: true,
          backgroundScope: "device:a",
          clock: () => clock,
          onOpenTask: () => {},
          ...props,
        });
      };
      renderMenu({ snapshot: baseSnap });
      await waitForRender(
        () => Boolean(document.querySelector("#open-session-tools") && document.querySelector('[data-menu-key="task:task"]')),
        "initial background task row",
      );

      const trigger = document.querySelector("#open-session-tools");
      const rowBefore = document.querySelector('[data-menu-key="task:task"]');
      const timeNode = rowBefore?.querySelector('[title="执行时间"], [title="未获取到任务开始时间"]') ?? rowBefore?.lastElementChild ?? null;
      const t0 = timeNode?.textContent ?? "";
      const lit0 = trigger?.classList.contains("has-background-tasks") ?? false;

      // 推进时钟 +2s 且父组件因其他轮询刷新 loadedAtMs 但传入同一 itemsA 引用：不得重置计时基准
      clock = 3000;
      renderMenu({ snapshot: { ...baseSnap, loadedAtMs: 3000 } });
      await waitForRender();
      const t1 = timeNode?.textContent ?? "";

      // 菜单轮询更新（仅 elapsedMs 变化为 7000）：原位复用同一 DOM 按钮节点并续计至 8s
      const itemsA2 = [{ ...itemsA[0], elapsedMs: 7000 }];
      renderMenu({ snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 3000 } });
      await waitForRender();
      const rowAfter = document.querySelector('[data-menu-key="task:task"]');
      const reusedSameRow = rowBefore !== null && rowBefore === rowAfter;
      const t2 = timeNode?.textContent ?? "";

      clock = 4000;
      renderMenu({ snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 4000 } });
      await waitForRender();
      const t3 = timeNode?.textContent ?? "";

      // 传输断线（connected=false）：立即清除 has-background-tasks 与同步列表，退役 itemsA2
      renderMenu({ connected: false, snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 4000 } });
      await waitForRender(
        () => !trigger?.classList.contains("has-background-tasks") && trigger?.getAttribute("data-has-background-tasks") === "false",
        "disconnect clears background tasks",
      );
      const litDisconnect = trigger?.classList.contains("has-background-tasks") ?? false;
      const attrDisconnect = trigger?.getAttribute("data-has-background-tasks") ?? "";
      const syncedDisconnect = fx.getLogs().bgSynced.at(-1)?.length ?? -1;

      // 断线且处于覆盖态（covered=true, connected=false）时连续父重渲染：不得因内联 [] 反复触发 onBackgroundTasksSync
      renderMenu({
        connected: false,
        covered: true,
        coveredBackgroundTasks: itemsA2,
        snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 4100 },
      });
      await waitForRender();
      const syncCountAfterCoveredDisconnect = fx.getLogs().bgSynced.length;
      renderMenu({
        connected: false,
        covered: true,
        coveredBackgroundTasks: itemsA2,
        snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 4200 },
      });
      await waitForRender();
      renderMenu({
        connected: false,
        covered: true,
        coveredBackgroundTasks: itemsA2,
        snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 4300 },
      });
      await waitForRender();
      const syncCountAfterRepeatedCoveredDisconnect = fx.getLogs().bgSynced.length;

      // 重连恢复（connected=true）但仍传断线前的同一份 itemsA2：退役旧快照不得复活
      renderMenu({ connected: true, snapshot: { ...baseSnap, backgroundTasks: itemsA2, loadedAtMs: 4500 } });
      await waitForRender();
      const litReconnectStale = trigger?.classList.contains("has-background-tasks") ?? false;
      const syncedReconnectStale = fx.getLogs().bgSynced.at(-1)?.length ?? -1;

      // 重新读取到新任务数组后恢复运行提示
      const itemsA3 = [{ ...itemsA[0], elapsedMs: 9000 }];
      renderMenu({ connected: true, snapshot: { ...baseSnap, backgroundTasks: itemsA3, loadedAtMs: 5000 } });
      await waitForRender(() => Boolean(trigger?.classList.contains("has-background-tasks")), "reconnect fresh background tasks");
      const litReconnectFresh = trigger?.classList.contains("has-background-tasks") ?? false;
      const syncedReconnectFresh = fx.getLogs().bgSynced.at(-1)?.length ?? -1;

      // 切换会话 scope 且新会话无运行任务：清除提示且 trigger.title 恢复“会话菜单”
      renderMenu({
        connected: true,
        backgroundScope: "device:b",
        snapshot: { ...baseSnap, threadId: "b", backgroundTasks: [], loadedAtMs: 6000 },
      });
      await waitForRender(
        () => !trigger?.classList.contains("has-background-tasks") && trigger?.title === "会话菜单",
        "switched scope clears background tasks",
      );
      const litSwitched = trigger?.classList.contains("has-background-tasks") ?? false;
      const titleSwitched = trigger?.title ?? "";

      return {
        hasRow: Boolean(rowBefore && timeNode),
        t0,
        lit0,
        t1,
        reusedSameRow,
        t2,
        t3,
        litDisconnect,
        attrDisconnect,
        syncedDisconnect,
        syncCountAfterCoveredDisconnect,
        syncCountAfterRepeatedCoveredDisconnect,
        litReconnectStale,
        syncedReconnectStale,
        litReconnectFresh,
        syncedReconnectFresh,
        litSwitched,
        titleSwitched,
      };
    })()`);

    assert.equal(res.hasRow, true, "后台任务行与时间节点必须渲染");
    assert.equal(res.t0, "5s");
    assert.equal(res.lit0, true);
    assert.equal(res.t1, "7s", "相同任务快照推进时钟后只续计，不因父组件刷新 loadedAtMs 重置计时基准");
    assert.equal(res.reusedSameRow, true, "仅执行时间变化须原位复用同一按钮节点");
    assert.equal(res.t2, "7s");
    assert.equal(res.t3, "8s");
    assert.equal(res.litDisconnect, false, "断线时必须立即清除 trigger.has-background-tasks");
    assert.equal(res.attrDisconnect, "false", "断线时 data-has-background-tasks 必须为 false");
    assert.equal(res.syncedDisconnect, 0, "断线时 onBackgroundTasksSync 必须同步为空列表");
    assert.equal(
      res.syncCountAfterRepeatedCoveredDisconnect,
      res.syncCountAfterCoveredDisconnect,
      "断线覆盖态连续父重渲染不得因每次生成新 [] 重复触发 onBackgroundTasksSync",
    );
    assert.equal(res.litReconnectStale, false, "重连恢复不能让断线前已退役的同一份任务快照复活");
    assert.equal(res.syncedReconnectStale, 0, "重连旧快照不得同步点亮输入框光晕");
    assert.equal(res.litReconnectFresh, true, "重新读取到新任务快照后再恢复运行提示");
    assert.equal(res.syncedReconnectFresh, 1);
    assert.equal(res.litSwitched, false, "切换会话无任务后必须清除运行提示");
    assert.equal(res.titleSwitched, "会话菜单");

    // 校验 WorkspaceRootApp 接入 onBackgroundTasksSync 同步 PromptComposer 光晕
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /onBackgroundTasksSync\s*:/, "WorkspaceRootApp 必须向 sideSessionMenu 透传 onBackgroundTasksSync 同步输入框光晕");
  });

  // 搬运旧用例：scripts/harness-ui-state/03-files-subagents-filters.case.mjs:644,746,1588
  test("LP-0022: 会话菜单按连接代次退役旧缓存、分离能力与 sideThreadView 禁用、渲染 9 种侧边状态图标与 Esc 能力门禁", async () => {
    // 1) 连接代次 relatedScope 退役旧缓存与旧在途请求（03-files-subagents-filters.case.mjs:746）
    const store = createReaderStore({ storage: null });
    let relatedScope = "service:1";
    let caps = { subagents: true, sideThreads: false };
    const loadCalls = [];
    const ctrl = readerControllerMod.createReaderController({
      readerStore: store,
      getCapabilities: () => caps,
      getRelatedScope: () => relatedScope,
      transport: {
        request: (endpoint, opts) => {
          assert.equal(endpoint, "/api/read/relatedThreads");
          let resolveFn;
          const promise = new Promise(resolve => {
            resolveFn = resolve;
          });
          loadCalls.push({ signal: opts?.signal, scope: relatedScope, resolve: resolveFn });
          return promise;
        },
        action: async () => ({}),
      },
    });
    const p1 = ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: true });
    assert.equal(loadCalls.length, 1, "subagentsEnabled 开启时应触发读取");
    loadCalls[0].resolve({
      ok: true,
      threadId: "parent",
      subagentsComplete: true,
      subagents: [{ id: "old-sa", name: "旧代次子智能体" }],
      completedSubagentCount: 0,
      sideThreads: [],
    });
    await p1;
    assert.equal(ctrl.getCachedRelatedSnapshot("parent")?.subagents[0]?.id, "old-sa");

    // 升级 relatedScope 并开启 sideThreads：旧代次缓存立即退役，发起新代次读取
    relatedScope = "service:2";
    caps = { subagents: true, sideThreads: true };
    assert.equal(ctrl.getCachedRelatedSnapshot("parent"), null, "连接代次变化后旧代次快照立即退役不可复用");
    const p2 = ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: true });
    assert.equal(loadCalls.length, 2, "新连接代次应发起新读取");
    loadCalls[1].resolve({
      ok: true,
      threadId: "parent",
      subagentsComplete: true,
      canCreateSideThread: true,
      subagents: [{ id: "new-sa", name: "新代次子智能体" }],
      completedSubagentCount: 0,
      sideThreads: [],
    });
    await p2;
    assert.equal(ctrl.getCachedRelatedSnapshot("parent")?.subagents[0]?.id, "new-sa");

    // 两项能力均关闭后不再发起读取请求
    caps = { subagents: false, sideThreads: false };
    await ctrl.refreshRelatedSnapshot("parent", { scopeKey: "thread:parent", quiet: true });
    assert.equal(loadCalls.length, 2, "两项能力均关闭后不再发起读取请求");
    ctrl.dispose();

    // 2) 真实 DOM：服务菜单能力分离、sideThreadView 禁用「N 完成」与 9 种侧边状态图标（03-files-subagents-filters.case.mjs:1588）
    await resetBrowserFixture();
    const domRes = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      let openSubagentsCalls = 0;
      const baseSnap = {
        threadId: "parent",
        subagentsComplete: true,
        canCreateSideThread: false,
        subagents: [{ id: "child", name: "工作中的子智能体", status: "active", elapsedMs: 1000 }],
        completedSubagentCount: 1,
        completedSubagents: [{ id: "done", name: "已结束子智能体", outcome: "failed" }],
        sideThreads: [{ threadId: "old-side", title: "旧侧边缓存" }],
        loadedAtMs: Date.now(),
      };
      fx.setMenuProps({
        open: true,
        connected: true,
        subagentsEnabled: true,
        sideThreadsEnabled: false,
        sideThreadView: false,
        snapshot: baseSnap,
        onOpenSubagent: () => {},
        onOpenSubagentsList: () => {
          openSubagentsCalls += 1;
        },
        onCreateSideThread: () => {},
        onOpenSideThread: () => {},
      });
      await new Promise(r => setTimeout(r, 40));

      const completedBtn = document.querySelector('[data-menu-key="open-subagents-list"]');
      const completedHasAriaExpanded = completedBtn?.hasAttribute("aria-expanded") ?? true;
      completedBtn?.click();
      const callsAfterFirstClick = openSubagentsCalls;
      const oldSideRendered = document.body.textContent?.includes("旧侧边缓存") ?? false;
      const sideGroupDisabled = document.querySelector('section[aria-label="侧边会话"]')?.getAttribute("aria-disabled");
      const subGroupDisabled = document.querySelector('section[aria-label="子智能体"]')?.getAttribute("aria-disabled");
      const createDisabledBefore = document.querySelector('[data-menu-key="create"]')?.disabled ?? false;

      // sideThreadView=true 时禁用「1 完成」入口
      fx.setMenuProps({
        open: true,
        connected: true,
        subagentsEnabled: true,
        sideThreadsEnabled: false,
        sideThreadView: true,
        snapshot: baseSnap,
        onOpenSubagent: () => {},
        onOpenSubagentsList: () => {
          openSubagentsCalls += 1;
        },
        onCreateSideThread: () => {},
        onOpenSideThread: () => {},
      });
      await new Promise(r => setTimeout(r, 40));
      const sideViewCompletedBtn = document.querySelector('[data-menu-key="open-subagents-list"]');
      const sideViewCompletedDisabled = sideViewCompletedBtn?.disabled ?? false;
      sideViewCompletedBtn?.click();
      const callsAfterSideViewClick = openSubagentsCalls;

      // 开启 sideThreadsEnabled 并渲染 9 种侧边状态图标
      const scheduled = { count: 1, nextSendAtMs: Date.now() + 60_000 };
      const rows = [
        { threadId: "occupied", title: "occupied", externalWriter: true, running: true, requests: [{ method: "item/tool/requestUserInput" }] },
        { threadId: "approval", title: "approval", requests: [{ method: "item/commandExecution/requestApproval" }], running: true },
        { threadId: "reply", title: "reply", requests: [{ method: "item/tool/requestUserInput" }] },
        { threadId: "active", title: "active", running: true, hasUnreadTurn: true },
        { threadId: "error", title: "error", lastTurnOutcome: { kind: "rateLimit" }, hasUnreadTurn: true },
        { threadId: "unread", title: "unread", hasUnreadTurn: true, scheduledMessageSummary: scheduled },
        { threadId: "scheduled", title: "scheduled", scheduledMessageSummary: scheduled },
        { threadId: "background", title: "background", backgroundTaskItems: [{ id: "native-task", status: "running" }], scheduledMessageSummary: scheduled },
        { threadId: "idle", title: "idle" },
      ];
      fx.setMenuProps({
        open: true,
        connected: true,
        subagentsEnabled: true,
        sideThreadsEnabled: true,
        sideThreadView: false,
        snapshot: { ...baseSnap, canCreateSideThread: true, sideThreads: rows },
        onOpenSubagent: () => {},
        onOpenSubagentsList: () => {},
        onCreateSideThread: () => {},
        onOpenSideThread: () => {},
      });
      await new Promise(r => setTimeout(r, 40));

      const stateSummary = {};
      for (const row of rows) {
        const btn = document.querySelector('[data-menu-key="side:' + row.threadId + '"]');
        const mark = btn?.querySelector(".session-related-menu-state");
        stateSummary[row.threadId] = {
          exists: Boolean(btn),
          hasMark: Boolean(mark),
          hasStateClass: Boolean(mark?.classList.contains(row.threadId)),
          icon: mark?.getAttribute("data-status-icon") ?? null,
        };
      }
      const createDisabledAfter = document.querySelector('[data-menu-key="create"]')?.disabled ?? true;

      return {
        hasCompletedBtn: Boolean(completedBtn),
        completedHasAriaExpanded,
        callsAfterFirstClick,
        oldSideRendered,
        sideGroupDisabled,
        subGroupDisabled,
        createDisabledBefore,
        sideViewCompletedDisabled,
        callsAfterSideViewClick,
        createDisabledAfter,
        stateSummary,
      };
    })()`);

    assert.equal(domRes.hasCompletedBtn, true, "应存在「1 完成」入口按钮（data-menu-key=open-subagents-list）");
    assert.equal(domRes.completedHasAriaExpanded, false, "「1 完成」不再携带 aria-expanded");
    assert.equal(domRes.callsAfterFirstClick, 1);
    assert.equal(domRes.oldSideRendered, false, "sideThreadsEnabled=false 时不得渲染旧侧边缓存");
    assert.equal(domRes.sideGroupDisabled, "true");
    assert.equal(domRes.subGroupDisabled, null);
    assert.equal(domRes.createDisabledBefore, true);
    assert.equal(domRes.sideViewCompletedDisabled, true, "侧边会话整页中应禁用子智能体列表入口");
    assert.equal(domRes.callsAfterSideViewClick, 1);
    assert.equal(domRes.createDisabledAfter, false);

    assert.equal(domRes.stateSummary.idle.exists, true);
    assert.equal(domRes.stateSummary.idle.hasMark, false, "idle 状态不渲染状态图标");
    for (const st of ["occupied", "approval", "reply", "active", "error", "unread", "scheduled", "background"]) {
      assert.equal(domRes.stateSummary[st].exists, true, `侧边菜单缺少 ${st}`);
      assert.equal(domRes.stateSummary[st].hasStateClass, true, `侧边菜单的 ${st} 须带 .session-related-menu-state.${st}`);
    }
    assert.equal(domRes.stateSummary.approval.icon, "textCheck");
    assert.equal(domRes.stateSummary.reply.icon, "chatMore");
    assert.equal(domRes.stateSummary.occupied.icon, "sessionLock");
    assert.equal(domRes.stateSummary.background.icon, "terminal");
    assert.equal(domRes.stateSummary.scheduled.icon, "clock");
    assert.equal(domRes.stateSummary.error.icon, "alertTriangle");
    // 校验侧边菜单状态图标尺寸与配色对齐基线 6072e9be6（features.css:917-928）及右侧标签映射对齐 layout.css:438-444
    const readerTabBarSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderTabBar.tsx"), "utf8");
    const sideMenuPartsCheckSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenuParts.tsx"), "utf8");
    assert.match(sideMenuPartsCheckSrc, /bg-\[#3076df\]/, "侧边菜单未读蓝点须固定 #3076df");
    assert.match(sideMenuPartsCheckSrc, /--session-status-occupied/, "侧边菜单外部占用须使用 --session-status-occupied");
    assert.match(sideMenuPartsCheckSrc, /--session-status-background/, "侧边菜单后台任务须使用 --session-status-background");
    assert.match(sideMenuPartsCheckSrc, /const iconSize = isError \? 14 : 12;/, "侧边菜单非异常状态图标须为 12px，异常为 14px");
    for (const [key, icon] of [
      ["occupied", "sessionLock"],
      ["approval", "textCheck"],
      ["reply", "chatMore"],
      ["error", "alertTriangle"],
    ]) {
      assert.match(readerTabBarSrc, new RegExp(`case "${key}":[\\s\\S]{0,40}return "${icon}"`), `ReaderTabBar ${key} 图标须对齐基线 ${icon}`);
    }
    assert.match(readerTabBarSrc, /sideState === "active" && "spinner text-status-active"/, "ReaderTabBar active 须使用 text-status-active");
    assert.match(readerTabBarSrc, /sideState === "occupied" && "text-status-occupied"/, "ReaderTabBar occupied 须使用 text-status-occupied");
    assert.match(readerTabBarSrc, /sideState === "background" && "text-status-background"/, "ReaderTabBar background 须使用 text-status-background");
    assert.match(readerTabBarSrc, /sideState === "scheduled" && "text-status-scheduled"/, "ReaderTabBar scheduled 须使用 text-status-scheduled");
    // 校验阅读器标签页选中与 hover 效果统一由 workspace-app.css 的 --reader-tab-* 语义变量驱动，避免在 --bg 顶栏上用 --bg 叠 --bg 失效
    const appWorkspaceSheet = loadUiStylesheet("app-workspace");
    assert.doesNotMatch(readerTabBarSrc, /hover:bg-\[color-mix\(in_srgb,var\(--bg\)/, "ReaderTabBar 不得再在 --bg 顶栏上叠加 --bg hover 底色");
    const hasVarRule = (selMatcher, prop) =>
      appWorkspaceSheet.allRules.some(rule => selMatcher(rule.selectorText) && rule.declarations.some(d => d.prop === prop));
    assert.equal(
      hasVarRule(sel => sel === ":root", "--reader-tab-hover-bg"),
      true,
      "workspace-app.css 须集中定义 --reader-tab-hover-bg",
    );
    assert.equal(
      hasVarRule(sel => sel === ":root", "--reader-tab-selected-bg"),
      true,
      "workspace-app.css 须集中定义 --reader-tab-selected-bg",
    );
    assert.equal(
      appWorkspaceSheet.allRules.some(
        rule =>
          rule.selectorText === ".workspace-reader-tab:not(.selected):hover" &&
          Array.isArray(rule.media) &&
          rule.media.some(m => m.includes("hover: hover") && m.includes("pointer: fine")),
      ),
      true,
      "未选中标签 hover 须限制在精细指针设备，避免触屏粘滞",
    );

    // 3) 校验拆分后行数门禁（SideSessionMenu.tsx 与 SideSessionMenuParts.tsx 均 <= 850 行）与 globalInputHooks 侧边能力校验
    const sideMenuSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx"), "utf8");
    const sideMenuPartsSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenuParts.tsx"), "utf8");
    assert.ok(sideMenuSrc.split("\n").length <= 850, `SideSessionMenu.tsx 须 <= 850 行，实际 ${sideMenuSrc.split("\n").length}`);
    assert.ok(sideMenuPartsSrc.split("\n").length <= 850, `SideSessionMenuParts.tsx 须 <= 850 行，实际 ${sideMenuPartsSrc.split("\n").length}`);
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /sideThreadsEnabled:\s*mainSideThreadsEnabled/, "WorkspaceRootApp 必须向 globalInputHooks 透传 sideThreadsEnabled");
  });

  // 搬运旧用例：scripts/harness-ui-state/01-navigation-settings.case.mjs:2089,2155,2245,2265,2285,2354
  test("LP-0331: 后台任务轮询事件核实、明确空列表覆盖旧摘要、菜单 aria 独立组合、实时快照竞态保护与补齐 0s 原位更新", async () => {
    const threadLiveMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");

    // 1) threadLiveStore::ingestThreadMeta 迟到读取（runtimeChanged=true）不得覆盖实时任务结束快照，也不跨会话覆盖（01-navigation-settings.case.mjs:2285）
    const liveStore = threadLiveMod.createThreadLiveStore();
    liveStore.getState().ingestThreadMeta("a", { backgroundTasks: null, backgroundTaskItems: [] });
    liveStore.getState().ingestThreadMeta("a", {
      backgroundTasks: "1 shell",
      backgroundTaskItems: [{ id: "old", status: "running" }],
      reconcileOptions: { runtimeChanged: true },
    });
    const threadA = liveStore.getState().byThreadId.a?.thread;
    assert.deepEqual(threadA?.backgroundTaskItems, [], "迟到 HTTP 读取不得覆盖实时已结束空后台任务快照");
    assert.equal(threadA?.backgroundTasks, null, "迟到 HTTP 读取不得复活旧后台任务摘要");
    liveStore.getState().ingestThreadMeta("b", { backgroundTaskItems: [{ id: "own", status: "running" }] });
    assert.deepEqual(liveStore.getState().byThreadId.b?.thread?.backgroundTaskItems, [{ id: "own", status: "running" }]);

    // 2) readerController.subscribeReaderEvent 转发原生事件至 backgroundTaskWatcher.observe（01-navigation-settings.case.mjs:2155）
    const readerStore = createReaderStore({ storage: null });
    const readerCtrl = readerControllerMod.createReaderController({
      readerStore,
      transport: { request: async () => ({}), action: async () => ({}) },
    });
    assert.equal(typeof readerCtrl.subscribeReaderEvent, "function", "ReaderController 必须提供 subscribeReaderEvent");
    const receivedEvents = [];
    const unsub = readerCtrl.subscribeReaderEvent(ev => receivedEvents.push(ev));
    readerCtrl.handleReaderEvent({ method: "item/started", params: { threadId: "a", item: { type: "commandExecution", id: "cmd-1" } } });
    unsub();
    readerCtrl.handleReaderEvent({ method: "turn/completed", params: { threadId: "a" } });
    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0].method, "item/started");
    readerCtrl.dispose();

    // 3) 真实 DOM：updateSessionMenuAria 组合提示与缺时间显示「—」稍后补齐 0s 原位更新（01-navigation-settings.case.mjs:2265,2354）
    await resetBrowserFixture();
    const domRes = await evalPage(`(async () => {
      const fx = window.__readerFixture;
      const clock = 1000;
      const base = {
        threadId: "a",
        subagents: [],
        completedSubagents: [],
        completedSubagentCount: 0,
        sideThreads: [{ threadId: "s-1", title: "侧边", hasUnreadTurn: true }],
        backgroundTasks: [],
        loadedAtMs: clock,
      };
      fx.setMenuProps({ open: true, connected: true, backgroundScope: "device:a", clock: () => clock, snapshot: base });
      await new Promise(r => setTimeout(r, 40));
      const trigger = document.querySelector("#open-session-tools");
      const titleUnreadOnly = trigger?.title ?? "";
      const ariaUnreadOnly = trigger?.getAttribute("aria-label") ?? "";

      // 加入 2 个后台任务（其一缺 elapsedMs 显示 —）
      const twoTasks = [
        { id: "a", kind: "local_bash", name: "任务", status: "running", elapsedMs: null },
        { id: "b", kind: "monitor", name: "监控", status: "running", elapsedMs: 3000 },
      ];
      fx.setMenuProps({
        open: true,
        connected: true,
        backgroundScope: "device:a",
        clock: () => clock,
        onOpenTask: () => {},
        snapshot: { ...base, backgroundTasks: twoTasks },
      });
      await new Promise(r => setTimeout(r, 40));
      const titleUnreadAndBg = trigger?.title ?? "";
      const taskRowA = document.querySelector('[data-menu-key="task:a"]');
      const timeNodeBefore = taskRowA?.lastElementChild ?? null;
      const timeTextMissing = timeNodeBefore?.textContent ?? "";
      const timeTitleMissing = timeNodeBefore?.title ?? "";

      // 稍后补齐 elapsedMs=0：原位更新同一节点为 0s 与 title=执行时间
      fx.setMenuProps({
        open: true,
        connected: true,
        backgroundScope: "device:a",
        clock: () => clock,
        onOpenTask: () => {},
        snapshot: {
          ...base,
          backgroundTasks: [
            { id: "a", kind: "local_bash", name: "任务", status: "running", elapsedMs: 0 },
            { id: "b", kind: "monitor", name: "监控", status: "running", elapsedMs: 3000 },
          ],
        },
      });
      await new Promise(r => setTimeout(r, 40));
      const timeNodeAfter = document.querySelector('[data-menu-key="task:a"]')?.lastElementChild ?? null;
      const reusedTimeNode = timeNodeBefore !== null && timeNodeBefore === timeNodeAfter;
      const timeTextZero = timeNodeAfter?.textContent ?? "";
      const timeTitleZero = timeNodeAfter?.title ?? "";

      // 后台任务归零但保留侧边未读，同时测试拉取错误提示，再全部归零
      fx.setMenuProps({
        open: true,
        connected: true,
        backgroundScope: "device:a",
        clock: () => clock,
        backgroundListError: "服务超时",
        snapshot: { ...base, backgroundTasks: [] },
      });
      await new Promise(r => setTimeout(r, 40));
      const ariaWithError = trigger?.getAttribute("aria-label") ?? "";
      const titleWithError = trigger?.title ?? "";

      fx.setMenuProps({
        open: true,
        connected: true,
        backgroundScope: "device:a",
        clock: () => clock,
        backgroundListError: "",
        snapshot: { ...base, sideThreads: [], backgroundTasks: [] },
      });
      await new Promise(r => setTimeout(r, 40));
      const ariaCleared = trigger?.getAttribute("aria-label") ?? "";
      const titleCleared = trigger?.title ?? "";

      return {
        titleUnreadOnly,
        ariaUnreadOnly,
        titleUnreadAndBg,
        timeTextMissing,
        timeTitleMissing,
        reusedTimeNode,
        timeTextZero,
        timeTitleZero,
        ariaWithError,
        titleWithError,
        ariaCleared,
        titleCleared,
      };
    })()`);

    assert.equal(domRes.titleUnreadOnly, "会话菜单，有未读的侧边会话");
    assert.equal(domRes.ariaUnreadOnly, "会话菜单，有未读的侧边会话");
    assert.equal(domRes.titleUnreadAndBg, "会话菜单，2 个后台任务正在执行，有未读的侧边会话");
    assert.equal(domRes.timeTextMissing, "—");
    assert.equal(domRes.timeTitleMissing, "未获取到任务开始时间");
    assert.equal(domRes.reusedTimeNode, true, "补齐时间应原位更新同一节点");
    assert.equal(domRes.timeTextZero, "0s");
    assert.equal(domRes.timeTitleZero, "执行时间");
    assert.equal(domRes.ariaWithError, "会话菜单，后台任务列表暂不可获取，有未读的侧边会话");
    assert.equal(domRes.titleWithError, "会话菜单，后台任务列表暂不可获取，有未读的侧边会话\n服务超时");
    assert.equal(domRes.ariaCleared, "会话菜单");
    assert.equal(domRes.titleCleared, "会话菜单");

    // 4) 校验 WorkspaceRootApp 挂载 createBackgroundTaskWatcher 且明确空列表不再回退旧摘要
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /createBackgroundTaskWatcher\(/, "WorkspaceRootApp 必须挂载 createBackgroundTaskWatcher");
    assert.match(rootSrc, /subscribeReaderEvent\(/, "WorkspaceRootApp 必须订阅 reader.subscribeReaderEvent 驱动 watcher.observe");
    assert.doesNotMatch(rootSrc, /tasks\.length > 0 \? tasks : related\.backgroundTasks/, "明确空列表必须覆盖旧后台任务摘要，不得回退 related.backgroundTasks");
  });

  test("阶段 3.7 [MUST-1]：桌面 [contain:strict] 右侧侧边会话内划词浮层经 Portal 挂至 document.body，视口坐标不叠加 readerViewLeft 且 Esc 单层关闭", async () => {
    await resetBrowserFixture();
    await sharedCdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      const res = await evalPage(`(async () => {
        const fx = window.__readerFixture;
        fx.setIsMobile(false);
        fx.store.getState().setActiveSessionScope("thread:main-portal");
        fx.store.getState().openTab({ kind: "side", threadId: "side-portal-1", title: "侧边划词" }, "thread:main-portal");
        const deadline = Date.now() + 4000;
        let textEl = null;
        while (Date.now() < deadline) {
          textEl = document.querySelector('[data-probe-quote-text="side-portal-1"]');
          if (textEl && textEl.getBoundingClientRect().left > 800) break;
          await new Promise(r => setTimeout(r, 20));
        }
        if (!textEl) return { error: "未挂载侧边划词节点" };
        const readerView = document.querySelector(".workspace-reader-view");
        const readerRect = readerView ? readerView.getBoundingClientRect() : { left: 0 };
        const readerContain = readerView ? getComputedStyle(readerView).contain : "";
        const selectAndOpen = async () => {
          const range = document.createRange();
          range.selectNodeContents(textEl);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          textEl.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
          const dl = Date.now() + 2000;
          while (Date.now() < dl) {
            const tb = document.querySelector('[data-role="quote-selection-toolbar"]');
            if (tb) return { tb, rangeRect: range.getBoundingClientRect() };
            await new Promise(r => setTimeout(r, 20));
          }
          return { tb: null, rangeRect: range.getBoundingClientRect() };
        };
        const first = await selectAndOpen();
        if (!first.tb) return { error: "首次划词未弹出 quote-selection-toolbar" };
        const tbRect = first.tb.getBoundingClientRect();
        const inBody = first.tb.parentElement === document.body;
        const tbPosition = getComputedStyle(first.tb).position;
        // 点击引用按钮验证 onQuoteSelection 正常送达并收起浮层
        const quoteBtn = first.tb.querySelector('[data-role="quote-selection-quote-btn"]');
        quoteBtn?.click();
        await new Promise(r => setTimeout(r, 80));
        const quoteEventCount = fx.getLogs().paneEvents.filter(e => e.type === "quote" && e.threadId === "side-portal-1").length;
        // 再次划词并按 Escape 验证 overlay-coordinator 单层关闭
        const second = await selectAndOpen();
        const reopened = Boolean(second.tb);
        const escConsumed = typeof fx.handleOverlayEscape === "function" ? fx.handleOverlayEscape("escape") : false;
        await new Promise(r => setTimeout(r, 200));
        const closedAfterEsc = !document.querySelector('[data-role="quote-selection-toolbar"]');
        return {
          error: null,
          readerLeft: Math.round(readerRect.left),
          readerContain,
          inBody,
          tbPosition,
          tbLeft: Math.round(tbRect.left),
          tbRight: Math.round(tbRect.right),
          rangeLeft: Math.round(first.rangeRect.left),
          innerWidth: window.innerWidth,
          quoteEventCount,
          reopened,
          escConsumed,
          closedAfterEsc,
        };
      })()`);
      assert.equal(res.error, null, res.error ?? "");
      assert.ok(res.readerLeft >= 900, `右侧阅读器必须位于右侧（实际 readerLeft=${res.readerLeft}）`);
      assert.match(res.readerContain, /strict|layout/, `阅读器应保持 contain 隔离（实际=${res.readerContain}）`);
      assert.equal(res.inBody, true, "QuoteSelectionToolbar 桌面浮层必须经 createPortal 挂载到 document.body");
      assert.equal(res.tbPosition, "fixed");
      assert.ok(
        res.tbLeft >= 0 && res.tbRight <= res.innerWidth,
        `浮层必须位于视口内且不被 readerViewLeft 二次偏移（tbLeft=${res.tbLeft}, tbRight=${res.tbRight}, vw=${res.innerWidth}, readerLeft=${res.readerLeft}）`,
      );
      assert.ok(
        Math.abs(res.tbLeft - res.rangeLeft) < 260,
        `浮层 left 须对齐选区视口坐标而非叠加 readerViewLeft（tbLeft=${res.tbLeft}, rangeLeft=${res.rangeLeft}, readerLeft=${res.readerLeft}）`,
      );
      assert.equal(res.quoteEventCount, 1, "点击引用按钮必须正常回调 onQuoteSelection");
      assert.equal(res.reopened, true);
      assert.equal(res.escConsumed, true, "overlay-coordinator 必须接管 Escape 单层关闭");
      assert.equal(res.closedAfterEsc, true, "按 Escape 后划词浮层必须彻底关闭");

      // 回归反证 R-01：手机全屏 MobileReaderOverlay（MobileScreen z-500/501 + OverlayLayerProvider inModal）内，
      // Portal 至 document.body 的 quote-mobile-dock 不得被 MobileScreen 遮挡（elementFromPoint 必须真实命中 dock）
      await resetBrowserFixture();
      await sharedCdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      const mobileOverlayRes = await evalPage(`(async () => {
        const fx = window.__readerFixture;
        fx.setIsMobile(true);
        fx.setIsAndroid(true);
        await new Promise(r => setTimeout(r, 30));
        fx.store.getState().setActiveSessionScope("thread:mobile-portal");
        fx.store.getState().openTab({ kind: "file", path: "docs/mobile.md" }, "thread:mobile-portal");
        const dl = Date.now() + 4000;
        let dock = null;
        while (Date.now() < dl) {
          dock = document.querySelector('[data-role="quote-mobile-dock"]');
          if (dock && dock.getBoundingClientRect().height > 0) break;
          await new Promise(r => setTimeout(r, 20));
        }
        if (!dock) return { error: "未挂载 quote-mobile-dock" };
        const screen = document.querySelector('[role="dialog"], .mobile-screen, [data-mobile-screen]') || dock.previousElementSibling;
        const rect = dock.getBoundingClientRect();
        const hitEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {
          error: null,
          inBody: dock.parentElement === document.body,
          dockZ: Number(getComputedStyle(dock).zIndex) || 0,
          screenZ: screen ? Number(getComputedStyle(screen).zIndex) || 0 : 0,
          hitInsideDock: Boolean(hitEl && dock.contains(hitEl)),
          hitRole: hitEl?.getAttribute?.("data-role") || hitEl?.className || "",
        };
      })()`);
      assert.equal(mobileOverlayRes.error, null, mobileOverlayRes.error ?? "");
      assert.equal(mobileOverlayRes.inBody, true);
      assert.ok(
        mobileOverlayRes.dockZ > 501,
        `[R-01] 手机全屏 MobileScreen 内 Portal 浮层 z-index 必须高于二级页 501（实际 dockZ=${mobileOverlayRes.dockZ}, screenZ=${mobileOverlayRes.screenZ}）`,
      );
      assert.equal(
        mobileOverlayRes.hitInsideDock,
        true,
        `[R-01] elementFromPoint 必须直接命中 quote-mobile-dock 而非被 MobileScreen 遮挡（实际命中=${mobileOverlayRes.hitRole}）`,
      );
    } finally {
      await sharedCdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    }
  });
});

describe("LPK-side-sessions-01: 侧边会话核心逻辑与全平台对齐回归", () => {
  // 旧用例：scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3939 & :4056
  test("LP-0023: PC 侧边会话交由同文档右侧标签不切主会话/主草稿，手机走整页并在确认关闭时退回父会话", async () => {
    const rootSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "WorkspaceRootApp.tsx"), "utf8");
    const runtimeSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "runtime", "useWorkspaceRuntime.ts"), "utf8");
    assert.match(rootSrc, /\brenderSideSession\s*:/, "WorkspaceRootApp 必须向 WorkspaceReader 传入 renderSideSession");
    assert.match(rootSrc, /\bSideSessionView\b/, "WorkspaceRootApp 必须挂载同文档 SideSessionView");
    assert.match(runtimeSrc, /\bonRelatedThreadsChanged\s*:/, "useWorkspaceRuntime 必须向 eventsBridge 传入 onRelatedThreadsChanged");

    const sideHelperMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");
    const composerDraftStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/composerDraftStore.ts");
    const liveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
    assert.equal(typeof sideHelperMod.dispatchOpenSideSession, "function", "必须导出 dispatchOpenSideSession 跨端打开分发器");

    const pcReaderStore = createReaderStore();
    pcReaderStore.getState().setActiveSessionScope("thread:main");
    const mainDraftStore = composerDraftStoreMod.createComposerDraftStore({
      ...composerDraftStoreMod.createEmptyComposerDraft(),
      text: "主会话未发送草稿",
    });
    const mainLiveStore = liveStoreMod.createThreadLiveStore();
    mainLiveStore.getState().ingestTurnsPatch("main", {
      mode: "replace",
      turns: [{ id: "main-t1", status: "completed", items: [{ id: "main-u1", type: "userMessage", text: "主会话原始提问" }] }],
      updatedAt: Date.now(),
    });
    const selected = [];
    let readMarked = 0;
    let readyCalls = 0;
    let mainSelectedId = "main";
    const historyLog = ["H1:main"];

    const buildDispatchDeps = isMobileLayout => ({
      isMobileLayout,
      parentThreadId: mainSelectedId,
      openPanelTab: item => {
        pcReaderStore.getState().openTab({ kind: "side", threadId: item.threadId, title: item.title, sideSessionData: item }, `thread:${mainSelectedId}`);
        pcReaderStore.getState().setPanelOpen(true, `thread:${mainSelectedId}`);
        return true;
      },
      openMobilePage: async item => {
        selected.push(item.threadId);
        mainSelectedId = item.threadId;
        mainDraftStore.getState().setDraft({ ...composerDraftStoreMod.createEmptyComposerDraft(), text: "" });
        mainLiveStore.getState().ingestThreadMeta(item.threadId, { id: item.threadId, viewKind: "side", parentThreadId: "main" });
        historyLog.push(`H${historyLog.length + 1}:${item.threadId}`);
      },
      markRead: async () => {
        readMarked += 1;
      },
      onViewReady: () => {
        readyCalls += 1;
      },
    });

    // 1) PC 桌面端：交给右侧同文档标签，不走 openMobilePage，主会话、真实 composerDraftStore 草稿与历史均保持原样，并触发 onViewReady
    const pcMode = await sideHelperMod.dispatchOpenSideSession({ threadId: "side-one", title: "侧边一", ephemeral: true }, buildDispatchDeps(false));
    assert.equal(pcMode, "panel");
    const pcTabs = pcReaderStore.getState().sessions["thread:main"]?.tabs ?? [];
    assert.equal(pcTabs.length, 1);
    assert.equal(pcTabs[0].kind, "side");
    assert.equal(pcTabs[0].threadId, "side-one");
    assert.equal(pcReaderStore.getState().sessions["thread:main"]?.open, true);
    assert.equal(mainSelectedId, "main", "PC 打开侧边不切换主会话");
    assert.equal(mainDraftStore.getState().draft.text, "主会话未发送草稿", "PC 打开侧边不得破坏主会话草稿 Store");
    assert.equal(mainLiveStore.getState().byThreadId["main"]?.turns?.length, 1, "PC 打开侧边不得破坏主会话 liveStore 历史");
    assert.deepEqual(historyLog, ["H1:main"], "PC 打开侧边不改浏览器历史");
    assert.equal(readyCalls, 1, "PC 打开侧边触发 onViewReady");

    // 2) 手机/Android 端：不建右侧桌面标签，回退整页打开（真实切换主视图/草稿/历史栈）并自动标记已读
    const mobileMode = await sideHelperMod.dispatchOpenSideSession({ threadId: "side-mobile", title: "手机侧边", ephemeral: true }, buildDispatchDeps(true));
    assert.equal(mobileMode, "mobile-page");
    assert.equal(pcReaderStore.getState().sessions["thread:main"]?.tabs?.length, 1, "手机端不得误打开桌面侧边标签");
    assert.deepEqual(selected, ["side-mobile"]);
    assert.equal(mainSelectedId, "side-mobile");
    assert.equal(mainDraftStore.getState().draft.text, "", "手机整页切换后主草稿切换为侧边草稿");
    assert.deepEqual(historyLog, ["H1:main", "H2:side-mobile"], "手机整页切换应推进浏览器历史");
    assert.equal(mainLiveStore.getState().byThreadId["main"]?.turns?.length, 1, "主会话已有历史轮次仍保留在 liveStore");
    assert.equal(readMarked, 1, "手机端整页打开侧边后应自动标记已读");

    // 3) 原生关闭事件：PC 跨会话卸载同文档侧边标签，手机整页查看中置 readOnly/sideThreadClosed 并返回父会话
    assert.equal(typeof sideHelperMod.retireNativeSideThreadsInRuntime, "function", "必须导出 retireNativeSideThreadsInRuntime 收口函数");

    const store = createReaderStore();
    store.getState().setActiveSessionScope("thread:main");
    store.getState().openTab({ kind: "side", threadId: "temporary-side", title: "临时侧边" }, "thread:main");
    store.getState().setActiveSessionScope("thread:other");
    store.getState().openTab({ kind: "file", path: "keep.md" }, "thread:other");

    const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
    const liveStore = liveStoreMod.createThreadLiveStore();
    const receiptStore = receiptStoreMod.createReceiptStore();
    liveStore.getState().ingestThreadMeta("temporary-side", { id: "temporary-side", viewKind: "side", parentThreadId: "main" });
    const releasedPresence = [];
    const notices = [];
    const returned = [];

    // 3a) PC 后台主会话：卸载跨会话标签并清缓存，主会话不变
    let activeMainId = "other";
    await sideHelperMod.retireNativeSideThreadsInRuntime(["temporary-side"], {
      readerStore: store,
      liveStore,
      receiptStore,
      getSelectedThreadId: () => activeMainId,
      getRelatedView: () => null,
      releasePresence: id => releasedPresence.push(id),
      returnToParent: async () => returned.push("pc"),
      onNotice: msg => notices.push(msg),
    });
    assert.equal(store.getState().sessions["thread:main"].tabs.length, 0, "同文档侧边标签同步跨会话卸载");
    assert.equal(store.getState().sessions["thread:other"].tabs.length, 1, "其他会话保留原标签");
    assert.equal(liveStore.getState().byThreadId["temporary-side"], undefined, "已关闭侧边 liveStore 清理");
    assert.deepEqual(releasedPresence, ["temporary-side"]);
    assert.equal(activeMainId, "other", "主会话视图不变");
    assert.equal(returned.length, 0);

    // 3b) 手机整页查看该侧边时收到关闭：先置 readOnly + sideThreadClosed，弹关闭提示并自动返回主会话
    activeMainId = "temporary-side";
    liveStore.getState().ingestThreadMeta("temporary-side", { id: "temporary-side", viewKind: "side", parentThreadId: "main" });
    const threadSnapshots = [];
    await sideHelperMod.retireNativeSideThreadsInRuntime(["temporary-side"], {
      readerStore: store,
      liveStore,
      receiptStore,
      getSelectedThreadId: () => activeMainId,
      getRelatedView: () => ({ kind: "side", threadId: "temporary-side", parentThreadId: "main" }),
      onMarkCurrentSideClosed: snapshot => threadSnapshots.push(snapshot),
      returnToParent: async () => {
        activeMainId = "main";
        returned.push("mobile-parent");
      },
      onNotice: msg => notices.push(msg),
      notify: true,
    });
    assert.equal(threadSnapshots.length, 1);
    assert.equal(threadSnapshots[0].sideThreadClosed, true);
    assert.equal(threadSnapshots[0].readOnly, true);
    assert.equal(activeMainId, "main", "手机整页侧边关闭后自动返回主会话");
    assert.equal(returned.length, 1);
    assert.ok(notices.length >= 1, "手机整页关闭应弹出关闭提示");
  });

  // 旧用例：scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:3470
  test("LP-0024: 侧边 turn/completed 与主会话共用可见跟随未读规则，他端已读实时同步侧边标签", async () => {
    const eventsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
    const liveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
    const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
    const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");

    const liveStore = liveStoreMod.createThreadLiveStore();
    const receiptStore = receiptStoreMod.createReceiptStore();
    const sidebarStore = sidebarStoreMod.createSidebarStore();
    liveStore.getState().ingestThreadMeta("side", { id: "side", viewKind: "side", hasUnreadTurn: false, status: { type: "active" } });

    let following = true;
    const markReads = [];
    const sideUnreadSyncs = [];
    const bridge = eventsMod.createWorkspaceEventsBridge({
      threadLiveStore: liveStore,
      receiptStore,
      sidebarStore,
      getSelectedThreadId: () => "main",
      isThreadVisible: id => id === "side",
      isFollowingMessages: () => following,
      isDocumentHidden: () => false,
      onMarkVisibleThreadRead: id => markReads.push(id),
      onSideThreadUnreadChanged: (id, unread, reason) => sideUnreadSyncs.push({ id, unread, reason }),
    });

    // 1) PC 右侧可见且跟随底部的侧边完成轮次：不产生未读、沿用 markRead、同步外层侧边标签
    bridge.receive({
      method: "turn/completed",
      params: { threadId: "side", turn: { id: "side-turn", status: "completed", items: [] } },
    });
    assert.equal(liveStore.getState().byThreadId["side"]?.thread?.hasUnreadTurn, false, "可见且跟随最新消息的侧边完成轮次不产生未读");
    assert.deepEqual(markReads, ["side"], "侧边完成后沿用主会话已读回执");
    assert.deepEqual(sideUnreadSyncs.at(-1), { id: "side", unread: false, reason: "turn-completed" }, "侧边状态立即同步到外层标签");

    // 2) 侧边滚离底部后收到 turn/completed：保留未读并同步外层标签
    following = false;
    bridge.receive({
      method: "turn/completed",
      params: { threadId: "side", turn: { id: "side-turn-2", status: "completed", items: [] } },
    });
    assert.equal(liveStore.getState().byThreadId["side"]?.thread?.hasUnreadTurn, true, "侧边滚离底部后保留未读");
    assert.deepEqual(sideUnreadSyncs.at(-1), { id: "side", unread: true, reason: "turn-completed" });

    // 3) 他端已读事件（thread/readState/changed firstUnread: null）：即使不在主侧栏列表也立即清未读并同步侧边标签
    const beforeSyncs = sideUnreadSyncs.length;
    bridge.receive({
      method: "thread/readState/changed",
      params: { threadId: "side", readState: { firstUnread: null, revision: "read-1" } },
    });
    assert.equal(liveStore.getState().byThreadId["side"]?.thread?.hasUnreadTurn, false, "他端已读必须清除 liveStore 侧边 hasUnreadTurn");
    assert.equal(sideUnreadSyncs.length, beforeSyncs + 1, "其他端已读事件立即同步侧边标签，不等待目录补读");
    assert.deepEqual(sideUnreadSyncs.at(-1), { id: "side", unread: false, reason: "read-state" });
  });

  // 旧用例：scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:2062
  test("LP-0025: 侧边会话按自身身份读取 Token 统计，主会话迟到与非 codex-side 回执不能覆盖，隐藏即中止", async () => {
    const sideHelperMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const sideSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "reader", "SideSessionView.tsx"), "utf8");
    const sideHooksSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "reader", "SideSessionViewHooks.tsx"), "utf8");
    assert.match(sideSrc, /\buseSideAuxiliaryControllers\b/, "SideSessionView 必须调用 useSideAuxiliaryControllers 接入侧边辅助控制器");
    assert.match(sideHooksSrc, /\bcreateSessionMetricsController\b/, "SideSessionViewHooks 必须挂载 createSessionMetricsController 读取侧边独立统计");
    assert.match(sideHooksSrc, /\bbuildSideSessionMetricsInput\b/, "SideSessionViewHooks 必须调用 buildSideSessionMetricsInput 构造侧边统计入参");
    assert.equal(typeof sideHelperMod.buildSideSessionMetricsInput, "function", "必须导出 buildSideSessionMetricsInput");

    let clock = 10_000;
    let docHidden = false;
    const timers = new Map();
    let timerSeq = 0;
    const requests = [];
    const snapshots = [];

    const ctrl = auxMod.createSessionMetricsController({
      now: () => clock,
      isDocumentHidden: () => docHidden,
      setTimer: (cb, ms) => {
        const id = ++timerSeq;
        timers.set(id, { cb, ms });
        return id;
      },
      clearTimer: id => timers.delete(id),
      requestMetrics: (payload, { signal, resourcePriority }) =>
        new Promise(resolve => {
          requests.push({ payload, signal, resourcePriority, resolve });
        }),
      onSnapshot: snap => snapshots.push(snap),
    });

    // 先为主会话发起一次请求（模拟在途迟到回执）
    ctrl.sync({
      authenticated: true,
      connected: true,
      metricsActive: true,
      capabilities: { sessionMetrics: true },
      creating: false,
      authScope: "dev-metrics",
      activeBackend: "codex",
      activeInstanceId: "codex:default",
      selectedThreadId: "main-session",
      threadMeta: { id: "main-session", backend: "codex", instanceId: "codex:default" },
      threadTurns: [{ id: "main-turn", status: "completed" }],
      isRunning: true,
      tokenUsageVersion: 1,
    });
    // 切入侧边会话，以自身身份与 codex-side 源发起读取
    const sideInput = sideHelperMod.buildSideSessionMetricsInput({
      authenticated: true,
      connected: true,
      visible: true,
      capabilities: { sessionMetrics: true },
      authScope: "dev-metrics",
      backend: "codex",
      instanceId: "codex:default",
      threadId: "side-session",
      threadMeta: { id: "side-session", backend: "codex", instanceId: "codex:default" },
      turns: [{ id: "side-turn", status: "completed" }],
      isRunning: true,
      tokenUsageVersion: 1,
    });
    ctrl.sync(sideInput);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].payload.threadId, "side-session");
    assert.equal(requests[1].resourcePriority, "background");

    const flushTicks = () => new Promise(resolve => setImmediate(resolve));

    // 1) 主会话迟到回执返回：不能覆盖侧边统计
    requests[0].resolve({
      ok: true,
      threadId: "main-session",
      backend: "codex",
      metrics: { source: "codex-rollout", turnId: "main-turn", steps: 1, turnTokens: 100, totalTokens: 100 },
    });
    await flushTicks();
    assert.equal(ctrl.getState().value, null, "主会话迟到回执不得覆盖侧边统计");

    // 2) 即使 threadId 匹配，非 codex-side（主会话统计源 codex-rollout）也不采信
    requests[1].resolve({
      ok: true,
      threadId: "side-session",
      backend: "codex",
      metrics: { source: "codex-rollout", turnId: "side-turn", steps: 1, turnTokens: 100, totalTokens: 100 },
    });
    await flushTicks();
    assert.equal(ctrl.getState().value, null, "即使请求 ID 匹配，也不采信主会话统计源");

    // 3) 合法 codex-side 统计回执生效
    clock += 2001;
    ctrl.sync(sideInput);
    requests[2].resolve({
      ok: true,
      threadId: "side-session",
      backend: "codex",
      metrics: {
        source: "codex-side",
        turnId: "side-turn",
        steps: 2,
        turnTokens: 400,
        totalTokens: 400,
        requestDurationMs: 1920,
        firstTokenMs: 1000,
        durationMs: 4000,
        cacheHitRate: 0.4,
      },
    });
    await flushTicks();
    assert.equal(ctrl.getState().value?.turnTokens, 400);
    assert.equal(ctrl.getState().value?.totalTokens, 400);
    assert.equal(ctrl.getState().value?.steps, 2);

    // 4) 同轮 totalIncomplete: true：撤掉旧总量，不沿用先前值
    clock += 2001;
    ctrl.sync(sideInput);
    requests[3].resolve({
      ok: true,
      threadId: "side-session",
      backend: "codex",
      metrics: { source: "codex-side", turnId: "side-turn", steps: null, turnTokens: null, totalTokens: null, tokensPerSecond: null, totalIncomplete: true },
    });
    await flushTicks();
    const incompleteVal = ctrl.getState().value;
    assert.equal(incompleteVal?.totalIncomplete, true, "同轮 totalIncomplete 必须覆盖并隐藏先前统计");
    assert.equal(incompleteVal?.turnTokens, null, "同轮 totalIncomplete 必须清空旧 turnTokens");
    assert.equal(incompleteVal?.totalTokens, null, "同轮 totalIncomplete 必须清空旧 totalTokens");
    assert.equal(incompleteVal?.steps, null, "同轮 totalIncomplete 必须清空旧 steps");
    assert.equal(incompleteVal?.tokensPerSecond, null, "同轮 totalIncomplete 必须清空旧 tokensPerSecond");
    assert.equal(snapshots.at(-1)?.totalIncomplete, true, "onSnapshot 须同步推送 totalIncomplete 快照");
    assert.equal(snapshots.at(-1)?.totalTokens, null, "onSnapshot 推送的 totalIncomplete 快照须清空旧 totalTokens");

    // 5) 页面隐藏立即中止在途请求并清空轮询定时器
    clock += 2001;
    ctrl.sync(sideInput);
    docHidden = true;
    ctrl.sync(sideInput);
    assert.equal(requests[4].signal.aborted, true, "页面隐藏立即停止侧边统计读取");
    assert.equal(timers.size, 0, "页面隐藏后必须清空轮询定时器");
    ctrl.dispose();
  });

  // 旧用例：scripts/harness-ui-state/12-instances-ui-components.case.mjs:3296
  test("LP-0026: Antigravity 闲置退订的临时侧边在非设备只读时仍允许 markRead 清未读蓝点，设备只读与子代理仍禁止", async () => {
    const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
    const liveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
    const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
    const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
    const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

    const liveStore = liveStoreMod.createThreadLiveStore();
    const receiptStore = receiptStoreMod.createReceiptStore();
    const sidebarStore = sidebarStoreMod.createSidebarStore();
    const sideId = "antigravity-side-idle-1";
    liveStore.getState().ingestThreadMeta(sideId, {
      id: sideId,
      backend: "antigravity",
      viewKind: "side",
      serviceSide: true,
      ephemeral: true,
      readOnly: true,
      sideIdleReleased: true,
      sideThreadExpired: false,
      hasUnreadTurn: true,
    });

    const calls = [];
    const prevReadOnly = sessionStoreMod.useSessionStore.getState().readOnly;
    sessionStoreMod.useSessionStore.getState().syncFromCoreState({ readOnly: false });
    try {
      const sideCtrl = convMod.createConversationController({
        transport: {
          requestJson: async (reqPath, body) => {
            calls.push({ reqPath, body });
            return { ok: true };
          },
          isReadOnly: () => true,
        },
        threadLiveStore: liveStore,
        receiptStore,
        sidebarStore,
        paneKind: "side",
        paneId: "side-idle-pane",
        initialThreadId: sideId,
        capabilityOverrides: { readOnly: true },
      });
      assert.equal(sideCtrl.getPaneIdentity().capabilities.readOnly, true, "闲置退订临时侧边面板本身保持只读");
      const res = await sideCtrl.reportThreadRead(sideId, { pageHidden: false });
      assert.equal(res.reported, true, "闲置退订的临时侧边必须放行 markRead 以清除未读蓝点");
      assert.equal(res.suppressed, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].reqPath, "/api/action/markRead");
      assert.equal(calls[0].body.threadId, sideId);
      assert.equal(liveStore.getState().byThreadId[sideId]?.thread?.hasUnreadTurn, false);
      sideCtrl.dispose();

      // 设备只读模式下仍禁止提交 markRead
      liveStore.getState().ingestThreadMeta(sideId, { hasUnreadTurn: true });
      sessionStoreMod.useSessionStore.getState().syncFromCoreState({ readOnly: true });
      const roCtrl = createSideConversationControllerStub(convMod, { calls, liveStore, receiptStore, sidebarStore, paneKind: "side", initialThreadId: sideId });
      const roRes = await roCtrl.reportThreadRead(sideId, { pageHidden: false });
      assert.equal(roRes.reported, false, "设备只读授权必须继续禁止 markRead");
      assert.equal(roRes.suppressed, true);
      roCtrl.dispose();

      // 只读子代理面板仍禁止提交 markRead
      sessionStoreMod.useSessionStore.getState().syncFromCoreState({ readOnly: false });
      const subId = "antigravity-agent-1";
      liveStore.getState().ingestThreadMeta(subId, { id: subId, viewKind: "subagent", readOnly: true, hasUnreadTurn: true });
      const subCtrl = createSideConversationControllerStub(convMod, {
        calls,
        liveStore,
        receiptStore,
        sidebarStore,
        paneKind: "subagent",
        initialThreadId: subId,
      });
      const subRes = await subCtrl.reportThreadRead(subId, { pageHidden: false });
      assert.equal(subRes.reported, false, "子代理面板必须继续禁止 markRead");
      assert.equal(subRes.suppressed, true);
      subCtrl.dispose();
    } finally {
      sessionStoreMod.useSessionStore.getState().syncFromCoreState({ readOnly: prevReadOnly });
    }
  });

  // 旧用例：scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:4023 & :4181
  test("LP-0028: 主面板 Codex 离线但传输与 Antigravity 在线时，侧边 AGY 面板正常续租并上报已读，传输断线后释放租约", async () => {
    const presenceMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");
    const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
    const liveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
    const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
    const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
    const sessionStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

    const presenceCalls = [];
    let transportOnline = true;
    const manager = presenceMod.createSidePresenceManager({
      getScope: () => "dev-presence",
      isSideIdleReleaseEnabled: () => true,
      isBackendOnline: target => {
        if (!transportOnline) return false;
        const backend = typeof target === "string" ? (target.startsWith("antigravity-") ? "antigravity" : "codex") : target?.backend;
        return backend === "antigravity";
      },
      isMainConnected: () => false,
      isPageLeaving: () => false,
      isDocumentHidden: () => false,
      randomId: () => "view-agy-1",
      requestSidePresence: async payload => {
        presenceCalls.push(payload);
        return { ok: true };
      },
    });

    const agySideThread = { id: "antigravity-side-9", backend: "antigravity", serviceSide: true };
    manager.syncPaneSidePresence("pane-agy-1", {
      threadId: "antigravity-side-9",
      thread: agySideThread,
      visible: true,
    });
    assert.equal(presenceCalls.length, 1, "主面板 Codex 离线但传输与 AGY 在线时，AGY 侧边面板必须正常续租");
    assert.equal(presenceCalls[0].visible, true);
    assert.equal(presenceCalls[0].threadId, "antigravity-side-9");

    transportOnline = false;
    manager.syncPaneSidePresence("pane-agy-1", {
      threadId: "antigravity-side-9",
      thread: agySideThread,
      visible: true,
    });
    assert.equal(presenceCalls.length, 2, "传输层真正断线时，AGY 侧边面板应立即释放租约");
    assert.equal(presenceCalls[1].visible, false);
    manager.dispose();

    // 主面板 Codex 离线（sessionStore.connected=false）但传输与 AGY 在线时，侧边 AGY 面板仍正常提交 markRead
    const liveStore = liveStoreMod.createThreadLiveStore();
    const receiptStore = receiptStoreMod.createReceiptStore();
    const sidebarStore = sidebarStoreMod.createSidebarStore();
    liveStore.getState().ingestThreadMeta("antigravity-side-9", {
      id: "antigravity-side-9",
      backend: "antigravity",
      viewKind: "side",
      hasUnreadTurn: true,
    });
    const readMutates = [];
    const prevConnected = sessionStoreMod.useSessionStore.getState().connected;
    const prevReadOnly = sessionStoreMod.useSessionStore.getState().readOnly;
    sessionStoreMod.useSessionStore.getState().syncFromCoreState({ connected: false, readOnly: false });
    try {
      const agyCtrl = convMod.createConversationController({
        transport: {
          requestJson: async (reqPath, body) => {
            readMutates.push({ reqPath, body });
            return { ok: true };
          },
        },
        threadLiveStore: liveStore,
        receiptStore,
        sidebarStore,
        paneKind: "side",
        paneId: "pane-agy-1",
        initialThreadId: "antigravity-side-9",
      });
      const out = await agyCtrl.reportThreadRead("antigravity-side-9", { pageHidden: false, backendOnline: true });
      assert.equal(out.reported, true, "主面板 Codex 离线但传输与 AGY 在线时，侧边 AGY 面板应正常上报 markRead 消除未读蓝点");
      assert.equal(readMutates.length, 1);
      assert.equal(readMutates[0].reqPath, "/api/action/markRead");
      assert.equal(readMutates[0].body.threadId, "antigravity-side-9");
      agyCtrl.dispose();
    } finally {
      sessionStoreMod.useSessionStore.getState().syncFromCoreState({ connected: prevConnected, readOnly: prevReadOnly });
    }
  });

  // 旧用例：scripts/workspace-tabs.test.mjs:1657,1708,1861,1899,3309,3335,3361,3412
  test("LP-0029: 侧边/子智能体文件回调守卫拒绝非激活/后台/过期授权请求，PC side-creation 等待句柄跨会话隔离与隐藏接替", async () => {
    const readerSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "reader", "WorkspaceReader.tsx"), "utf8");
    const rootSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "WorkspaceRootApp.tsx"), "utf8");
    assert.match(readerSrc, /\bcanSessionSlotOpenFile\b/, "WorkspaceReader 必须接入 canSessionSlotOpenFile 激活/作用域/授权守卫");
    assert.match(rootSrc, /\bcreateSideCreationHandle\b/, "WorkspaceRootApp 必须接入 createSideCreationHandle 等待标签句柄控制器");
    assert.match(rootSrc, /\bonConfirmClearSideCreation\s*:/, "WorkspaceRootApp 必须向 WorkspaceReader 传入 onConfirmClearSideCreation");

    const sideHelperMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");
    assert.equal(typeof sideHelperMod.canSessionSlotOpenFile, "function", "必须导出 canSessionSlotOpenFile 激活/作用域/授权守卫");
    assert.equal(typeof sideHelperMod.createSideCreationHandle, "function", "必须导出 createSideCreationHandle 等待标签句柄控制器");

    // 1) 激活/后台主会话/授权失效守卫 + 同名文件按来源 threadId 独立读取
    const store = createReaderStore();
    store.getState().setActiveSessionScope("thread:thread-a");
    const sideA = store.getState().openTab({ kind: "side", threadId: "side-a", title: "侧边 A" }, "thread:thread-a").tab;
    const epoch1 = store.getState().authEpoch;
    assert.equal(
      sideHelperMod.canSessionSlotOpenFile(store.getState(), { ownerScopeKey: "thread:thread-a", tabId: sideA.id, expectedAuthEpoch: epoch1 }),
      true,
      "激活中的侧边标签允许打开文件",
    );
    // 切到 side-b 后，未选中的 side-a 回调必须拒绝
    store.getState().openTab({ kind: "side", threadId: "side-b", title: "侧边 B" }, "thread:thread-a");
    assert.equal(
      sideHelperMod.canSessionSlotOpenFile(store.getState(), { ownerScopeKey: "thread:thread-a", tabId: sideA.id, expectedAuthEpoch: epoch1 }),
      false,
      "未选中的侧边标签不能打开文件",
    );
    // 切回 side-a 再切主会话到 thread-b，后台主会话回调必须拒绝
    store.getState().selectTab(sideA.id, "thread:thread-a");
    store.getState().setActiveSessionScope("thread:thread-b");
    assert.equal(
      sideHelperMod.canSessionSlotOpenFile(store.getState(), { ownerScopeKey: "thread:thread-a", tabId: sideA.id, expectedAuthEpoch: epoch1 }),
      false,
      "后台主会话不能在当前会话打开文件",
    );
    // 切回 thread-a 但授权已变更（externalAuthEpoch 推进），拒绝旧请求
    store.getState().setActiveSessionScope("thread:thread-a");
    assert.equal(
      sideHelperMod.canSessionSlotOpenFile(store.getState(), {
        ownerScopeKey: "thread:thread-a",
        tabId: sideA.id,
        expectedAuthEpoch: epoch1,
        externalAuthEpoch: epoch1 + 1,
      }),
      false,
      "授权改变后即使布局尚未刷新也拒绝旧请求",
    );

    // 2) PC side-creation 等待标签：复用、unknown 状态、单次 onClose、跨会话句柄隔离、隐藏态接替不强弹
    const closedEvents = [];
    store.getState().setActiveSessionScope("thread:thread-a");
    store.getState().openTab({ kind: "file", path: "keep.md" }, "thread:thread-a");
    const first = sideHelperMod.createSideCreationHandle({
      store,
      scopeKey: "thread:thread-a",
      requestId: "request-a",
      onClose: () => closedEvents.push("a"),
    });
    assert.equal(first.isVisible(), true);
    const tabsBefore = store.getState().sessions["thread:thread-a"].tabs.filter(t => t.kind === "side-creation");
    assert.equal(tabsBefore.length, 1);
    assert.equal(tabsBefore[0].sideCreationData?.unknown, false);

    // 重复 requestId 复用原标签
    const dup = sideHelperMod.createSideCreationHandle({ store, scopeKey: "thread:thread-a", requestId: "request-a" });
    assert.equal(dup.tabId, first.tabId, "重复新建等待必须复用同一标签");

    // 切到 thread-b 打开同名 request-a，验证后台句柄隔离
    store.getState().setActiveSessionScope("thread:thread-b");
    const second = sideHelperMod.createSideCreationHandle({ store, scopeKey: "thread:thread-b", requestId: "request-a" });
    assert.equal(first.isVisible(), false, "切走后原会话等待句柄不可见");
    assert.equal(second.isVisible(), true, "当前会话等待句柄可见");
    first.update(true, { terminalUnknown: true, message: "正在确认创建结果，可继续使用主会话。" });
    const tabB = store.getState().sessions["thread:thread-b"].tabs.find(t => t.id === second.tabId);
    assert.equal(tabB?.sideCreationData?.unknown, false, "后台句柄 update 不得影响当前会话的同名等待标签");
    first.close();
    assert.deepEqual(closedEvents, ["a"], "首次关闭触发单次 onClose");
    first.close();
    assert.deepEqual(closedEvents, ["a"], "重复关闭不得重复触发 onClose");
    assert.equal(
      store.getState().sessions["thread:thread-b"].tabs.some(t => t.id === second.tabId),
      true,
      "后台句柄关闭不得关闭当前会话标签",
    );
    assert.equal(
      store.getState().sessions["thread:thread-a"].tabs.some(t => t.id === first.tabId),
      false,
      "原会话等待标签已被清理",
    );

    // 隐藏等待面板后成功接替：保留面板隐藏状态不强弹
    store.getState().setPanelOpen(false, "thread:thread-b");
    const replaced = second.replaceWithSide({ threadId: "side-b-created", title: "侧边 B" });
    assert.equal(replaced, true);
    assert.equal(store.getState().sessions["thread:thread-b"].open, false, "折叠隐藏等待面板后接替侧边标签须保持隐藏");
    assert.equal(
      store.getState().sessions["thread:thread-b"].tabs.some(t => t.kind === "side" && t.threadId === "side-b-created"),
      true,
    );
  });

  // 覆盖 LP-0682 分支 1（退场动画 animationend/animationcancel）、分支 2（缺失会话四分流）与分支 4（手机新建等待页文案与解锁按钮）
  test("LP-0682: 手机关联会话退场 animationend/animationcancel 清理 inert，手机新建侧边等待状态与终态解锁完整", async () => {
    const rootSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /\brunRelatedExitAnimationLifecycle\b/, "WorkspaceRootApp 必须接入手机关联会话退场动画生命周期");
    assert.match(rootSrc, /\bresolveMobileSideCreationViewModel\b/, "WorkspaceRootApp 必须接入手机新建侧边等待页视图模型");

    const sideHelperMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");
    assert.equal(typeof sideHelperMod.runRelatedExitAnimationLifecycle, "function", "必须导出手机关联会话退场动画生命周期处理器");
    assert.equal(typeof sideHelperMod.resolveMobileSideCreationViewModel, "function", "必须导出手机新建侧边等待页视图模型");

    // 分支 1：animationend / animationcancel 均正确清理退场层并按工作区真实状态恢复 inert
    for (const eventName of ["animationend", "animationcancel"]) {
      const listeners = new Map();
      let layerRemoved = false;
      let finishCount = 0;
      const workspace = { hidden: false, inert: false };
      const snapshot = {
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type, fn) => {
          if (listeners.get(type) === fn) listeners.delete(type);
        },
      };
      const layer = {
        remove: () => {
          layerRemoved = true;
        },
      };
      const handle = sideHelperMod.runRelatedExitAnimationLifecycle({
        workspace,
        snapshot,
        layer,
        animationName: "related-session-exit",
        hasSideCreationOverlay: () => false,
        onFinished: () => {
          finishCount += 1;
        },
      });
      assert.equal(workspace.inert, true, "退场期间锁定工作区 inert");
      assert.equal(listeners.has("animationend"), true, "必须监听 animationend");
      assert.equal(listeners.has("animationcancel"), true, "必须监听 animationcancel");
      // 非目标动画不提前触发
      listeners.get(eventName)?.({ target: snapshot, animationName: "other-anim" });
      assert.equal(layerRemoved, false);
      // 目标动画结束/取消后立即清理并恢复 inert
      listeners.get(eventName)?.({ target: snapshot, animationName: "related-session-exit" });
      await handle.promise;
      assert.equal(layerRemoved, true, `${eventName} 后必须移除退场快照层`);
      assert.equal(workspace.inert, false, `${eventName} 后按工作区真实状态恢复 inert`);
      assert.equal(finishCount, 1);
      assert.equal(listeners.size, 0, "完成后必须移除全部动画监听");
    }

    // 分支 2：缺失会话四分流（持久侧边 / 临时侧边 / 只读子智能体[回列表 vs 回主会话] / 普通主会话）
    // 使用独立隔离的 Vite SSR 模块图加载协议单例（host-hooks / core/actions / session/related 等），
    // 并在 finally 中完整还原 3 个协议单例及外围状态、销毁隔离模块图，杜绝僵尸闭包污染进程级全局单例。
    const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
    let relatedProtoMod = null;
    let relatedStateProtoMod = null;
    let coreStateProtoMod = null;
    let uiHooksProtoMod = null;
    let shellHooksProtoMod = null;
    let paneRegProtoMod = null;
    let coreActionsProtoMod = null;
    let coreStoresProtoMod = null;
    let prevCoreSession = null;
    let prevShellTools = null;
    let prevShellMenu = null;
    let prevMainPane = null;
    let prevTcRemove = null;
    let prevRelatedHooks = {};
    let registeredRelatedHooks = null;
    const missingNotices = [];
    const missingActions = [];
    const retiredIds = [];
    const removedMenuIds = [];
    const removedTranscriptArgs = [];
    let selectedMissingId = null;
    let missingThreadObj = null;
    let hasSuspendedList = false;
    let welcomeArgs = null;
    let retriedRecovery = 0;
    const fakeMainPane = {
      state: {
        get threadId() {
          return selectedMissingId;
        },
        get thread() {
          return missingThreadObj;
        },
        turns: new Map(),
      },
      setThread: next => {
        missingThreadObj = next;
      },
      setHistoryState: () => {},
    };
    try {
      const ssr = await getSsr();
      [
        relatedProtoMod,
        relatedStateProtoMod,
        coreStateProtoMod,
        uiHooksProtoMod,
        shellHooksProtoMod,
        paneRegProtoMod,
        coreActionsProtoMod,
        coreStoresProtoMod,
      ] = await Promise.all([
        ssr.ssrLoadModule("/src/protocol/session/related.ts"),
        ssr.ssrLoadModule("/src/protocol/session/related-state.ts"),
        ssr.ssrLoadModule("/src/protocol/core/state.ts"),
        ssr.ssrLoadModule("/src/protocol/ui/host-hooks.ts"),
        ssr.ssrLoadModule("/src/protocol/session/shell-hooks.ts"),
        ssr.ssrLoadModule("/src/protocol/core/pane-registry.ts"),
        ssr.ssrLoadModule("/src/protocol/core/actions.ts"),
        ssr.ssrLoadModule("/src/protocol/core/stores.ts"),
      ]);
      prevCoreSession = coreStateProtoMod.session;
      prevShellTools = shellHooksProtoMod.sessionTools;
      prevShellMenu = shellHooksProtoMod.sessionMenu;
      prevMainPane = paneRegProtoMod.getMainConversationPane();
      prevTcRemove = coreStoresProtoMod.transcriptCache.remove;
      prevRelatedHooks = relatedProtoMod.getRelatedSessionHooks();
      coreStateProtoMod.setSession({ device: { id: "dev-682", createdAtMs: 1 }, capabilities: {} });
      paneRegProtoMod.registerMainConversationPane(fakeMainPane);
      uiHooksProtoMod.registerProtocolUiHooks({ notice: (msg, isErr) => missingNotices.push({ msg, isErr }) });
      coreActionsProtoMod.registerActions({
        renderMessages: () => {},
        renderSidebar: () => {},
        updateComposer: () => {},
        showWelcome: opts => {
          welcomeArgs = opts;
          missingActions.push("welcome");
        },
        selectThread: async tid => {
          missingActions.push(`select:${tid}`);
        },
      });
      shellHooksProtoMod.setProtocolShellHooks({
        sessionTools: {
          hideMobileOverlays: () => missingActions.push("hideMobileOverlays"),
          hasSuspendedMobileSubagents: () => hasSuspendedList,
          removeThreadContext: tid => missingActions.push(`removeCtx:${tid}`),
          onRelatedExitFinished: () => {},
        },
        sessionMenu: {
          markSideThreadRead: () => {},
          removeThread: tid => removedMenuIds.push(tid),
          updateContext: () => {},
        },
      });
      coreStoresProtoMod.transcriptCache.remove = (dev, tid) => removedTranscriptArgs.push([dev, tid]);
      const hooks = relatedProtoMod.createWorkspaceRelatedSessionHostHooks({
        getSelectedThreadId: () => selectedMissingId,
        getThread: id => (missingThreadObj?.id === id ? missingThreadObj : null),
        showWelcome: opts => {
          welcomeArgs = opts;
          missingActions.push("welcome");
        },
        selectThread: async tid => {
          missingActions.push(`select:${tid}`);
        },
        retryConnectionRecovery: () => {
          retriedRecovery += 1;
          missingActions.push("retryRecovery");
        },
        onRetireExpiredSideThread: async tid => {
          retiredIds.push(tid);
          return true;
        },
      });
      registeredRelatedHooks = hooks;
      relatedProtoMod.registerRelatedSessionHooks(hooks);

      // 2a) 持久侧边：返回主会话并提示「此持久侧边已不可读取，已返回主会话」
      selectedMissingId = "side-persist-682";
      missingThreadObj = { id: "side-persist-682", viewKind: "side", parentThreadId: "main-682", ephemeral: false };
      relatedStateProtoMod.setRelatedSessionView({
        scope: JSON.stringify(["dev-682", 1]),
        threadId: "side-persist-682",
        parentThreadId: "main-682",
        kind: "side",
        ephemeral: false,
      });
      assert.equal(await hooks.clearMissingThreadSelection("side-persist-682"), true);
      assert.equal(missingNotices.at(-1)?.msg, "此持久侧边已不可读取，已返回主会话");
      assert.ok(missingActions.includes("select:main-682"));

      // 2b) 临时侧边：走过期收尾回调
      selectedMissingId = "side-ephem-682";
      missingThreadObj = { id: "side-ephem-682", viewKind: "side", parentThreadId: "main-682", ephemeral: true };
      relatedStateProtoMod.setRelatedSessionView({
        scope: JSON.stringify(["dev-682", 1]),
        threadId: "side-ephem-682",
        parentThreadId: "main-682",
        kind: "side",
        ephemeral: true,
      });
      assert.equal(await hooks.clearMissingThreadSelection("side-ephem-682"), true);
      assert.deepEqual(retiredIds, ["side-ephem-682"]);

      // 2c) 只读子智能体：无挂起列表回主会话，有挂起列表回子智能体列表
      selectedMissingId = "subagent-682";
      missingThreadObj = { id: "subagent-682", viewKind: "subagent", parentThreadId: "main-682", openedFromThreadId: "main-682" };
      relatedStateProtoMod.setRelatedSessionView({
        scope: JSON.stringify(["dev-682", 1]),
        threadId: "subagent-682",
        parentThreadId: "main-682",
        openedFromThreadId: "main-682",
        kind: "subagent",
      });
      hasSuspendedList = false;
      assert.equal(await hooks.clearMissingThreadSelection("subagent-682"), true);
      assert.equal(missingNotices.at(-1)?.msg, "子智能体已不可读取，已返回主会话");
      hasSuspendedList = true;
      relatedStateProtoMod.setRelatedSessionView({
        scope: JSON.stringify(["dev-682", 1]),
        threadId: "subagent-682",
        parentThreadId: "main-682",
        openedFromThreadId: "main-682",
        kind: "subagent",
      });
      assert.equal(await hooks.clearMissingThreadSelection("subagent-682"), true);
      assert.equal(missingNotices.at(-1)?.msg, "子智能体已不可读取，已返回子智能体列表");

      // 2d) 普通主会话：退回欢迎页、清理上下文/菜单/缓存并触发 retryRecovery
      removedMenuIds.length = 0;
      selectedMissingId = "main-missing-682";
      missingThreadObj = { id: "main-missing-682" };
      relatedStateProtoMod.setRelatedSessionView(null);
      assert.equal(await hooks.clearMissingThreadSelection("main-missing-682"), true);
      assert.deepEqual(welcomeArgs, { startNew: false, clearHash: true });
      assert.deepEqual(removedMenuIds, ["main-missing-682"]);
      assert.deepEqual(removedTranscriptArgs, [["dev-682", "main-missing-682"]]);
      assert.equal(retriedRecovery, 1);
      assert.equal(missingNotices.at(-1)?.msg, "当前会话已不存在，已返回会话列表，请重新选择会话。");
    } finally {
      relatedStateProtoMod?.setRelatedSessionView(null);
      if (relatedProtoMod) {
        const clearedRelatedHooks = Object.fromEntries(Object.keys(registeredRelatedHooks || {}).map(key => [key, prevRelatedHooks[key]]));
        relatedProtoMod.registerRelatedSessionHooks({ ...clearedRelatedHooks, ...prevRelatedHooks });
      }
      uiHooksProtoMod?.registerProtocolUiHooks({ notice: undefined });
      if (coreActionsProtoMod) {
        const noopAction = () => {};
        const asyncNoopAction = async () => {};
        coreActionsProtoMod.registerActions({
          renderMessages: noopAction,
          renderSidebar: noopAction,
          updateComposer: noopAction,
          showWelcome: noopAction,
          selectThread: asyncNoopAction,
        });
      }
      if (paneRegProtoMod) {
        if (prevMainPane) paneRegProtoMod.registerMainConversationPane(prevMainPane);
        else paneRegProtoMod.unregisterMainConversationPane(fakeMainPane);
      }
      if (coreStoresProtoMod && prevTcRemove) coreStoresProtoMod.transcriptCache.remove = prevTcRemove;
      shellHooksProtoMod?.setProtocolShellHooks({ sessionTools: prevShellTools, sessionMenu: prevShellMenu });
      if (coreStateProtoMod) coreStateProtoMod.setSession(prevCoreSession);
      await closeSsr();
    }

    // 分支 4：手机新建侧边等待页文案与终态解锁按钮
    const pendingVm = sideHelperMod.resolveMobileSideCreationViewModel({ requestId: "req-m1", unknown: false, terminalUnknown: false, message: "" });
    assert.equal(pendingVm.title, "新建侧边会话");
    assert.equal(pendingVm.backLabel, "返回");
    assert.equal(pendingVm.showSpinner, true);
    assert.equal(pendingVm.statusText, "正在创建侧边会话…");
    assert.equal(pendingVm.showUnlockButton, false);

    const unknownVm = sideHelperMod.resolveMobileSideCreationViewModel({ requestId: "req-m1", unknown: true, terminalUnknown: false, message: "" });
    assert.equal(unknownVm.showSpinner, false);
    assert.equal(unknownVm.statusText, "正在确认创建结果，可返回主会话查看。");
    assert.equal(unknownVm.showUnlockButton, false);

    const terminalVm = sideHelperMod.resolveMobileSideCreationViewModel({ requestId: "req-m1", unknown: true, terminalUnknown: true, message: "" });
    assert.equal(terminalVm.showUnlockButton, true);
    assert.equal(terminalVm.unlockLabel, "已核对，解除锁定");
    assert.equal(terminalVm.unlockAriaLabel, "确认已核对关联会话列表并解除新建锁定");
  });

  // 旧用例：assets/harness/features/session/side-panel.js:113-181 (C5-0032 sideIdleRelease)
  test("LP-0684: sideIdleRelease 启用时每 30s 续租 /api/read/sidePresence，隐藏/离页/切换/断线立即释放，回前台重续租", async () => {
    const presenceMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");
    let clock = 100_000;
    let hidden = false;
    let leaving = false;
    let connected = true;
    let sideIdleEnabled = true;
    let timers = new Map();
    const calls = [];

    const manager = createSidePresenceManagerStub(presenceMod, {
      timers,
      calls,
      now: () => clock,
      getScope: () => "scope-1",
      isSideIdleReleaseEnabled: () => sideIdleEnabled,
      isBackendOnline: () => connected,
      isMainConnected: () => connected,
      isPageLeaving: () => leaving,
      isDocumentHidden: () => hidden,
    });

    const sideThread = { id: "side-1", backend: "codex", serviceSide: true, ephemeral: true };

    // 1) 未声明 sideIdleRelease 时不发送请求
    sideIdleEnabled = false;
    manager.syncMainSidePresence({ threadId: "side-1", thread: sideThread });
    assert.equal(calls.length, 0, "未开启 sideIdleRelease 能力时不得发 sidePresence");

    // 2) 开启 sideIdleRelease 后发送首次 visible:true 并注册 30s 续租定时器
    sideIdleEnabled = true;
    manager.syncMainSidePresence({ threadId: "side-1", thread: sideThread });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { threadId: "side-1", viewId: "view-1", sequence: 1, visible: true });
    assert.equal(timers.size, 1);
    const [firstTimer] = timers.values();
    assert.equal(firstTimer.ms, 30_000, "续租周期必须为 30000ms");

    // 3) 30s 到达自动续租，保持同 viewId 并递增 sequence
    clock += 30_000;
    firstTimer.cb();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { threadId: "side-1", viewId: "view-1", sequence: 2, visible: true });

    // 4) 页面切后台（hidden=true）：立即发 visible:false 并清空定时器
    hidden = true;
    manager.syncAllSidePresences(false);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], { threadId: "side-1", viewId: "view-1", sequence: 3, visible: false });
    assert.equal(timers.size, 0, "进入后台后必须清空 30s 续租定时器");

    // 5) 回到前台（pageshow / visibilitychange）：重新发送 visible:true 续租
    hidden = false;
    manager.syncAllSidePresences(false);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[3], { threadId: "side-1", viewId: "view-1", sequence: 4, visible: true });

    // 6) 多面板独立租约：右侧面板使用独立 viewId/sequence，与主页面互不抢占
    const sideThread2 = { id: "side-2", backend: "codex", serviceSide: true, ephemeral: true };
    manager.syncPaneSidePresence("pane-2", { threadId: "side-2", thread: sideThread2, visible: true });
    assert.equal(calls.length, 5);
    assert.deepEqual(calls[4], { threadId: "side-2", viewId: "view-2", sequence: 1, visible: true });

    // 7) 离页（pagehide）：主页面与多面板同时立即发送 visible:false 释放租约
    leaving = true;
    manager.syncAllSidePresences(true);
    assert.equal(calls.length, 7);
    assert.equal(calls[5].visible, false);
    assert.equal(calls[6].visible, false);
    assert.equal(timers.size, 0);
    manager.dispose();
  });

  // LP-0684（build-05 实机回归 + 6072e9be6 assets/harness/app.js:112-113 & features/session/side-panel.js:123-135 & page-lifecycle.js:157-189）
  test("LP-0684 [build-05 回归]: 无论 pageshow/visibilitychange 监听注册顺序如何，pagehide 返回前台都同步续租且不重发、不误发离线/隐藏态", async () => {
    // 使用独立隔离的 Vite SSR 模块图加载 core/actions.ts 与 page-lifecycle.ts，避免 registerActions 污染跨用例全局 Map
    const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevLocation = globalThis.location;
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevEventSource = globalThis.EventSource;
    const prevFetch = globalThis.fetch;

    let pageLifecycleMod = null;
    let coreStateMod = null;

    try {
      const ssr = await getSsr();
      const [presenceMod, loadedPageLifecycleMod, lifecycleMod, loadedCoreStateMod, coreActionsMod] = await Promise.all([
        ssr.ssrLoadModule("/src/workspace/runtime/sidePresenceManager.ts"),
        ssr.ssrLoadModule("/src/protocol/session/page-lifecycle.ts"),
        ssr.ssrLoadModule("/src/protocol/session/lifecycle.ts"),
        ssr.ssrLoadModule("/src/protocol/core/state.ts"),
        ssr.ssrLoadModule("/src/protocol/core/actions.ts"),
      ]);
      pageLifecycleMod = loadedPageLifecycleMod;
      coreStateMod = loadedCoreStateMod;

      let onlineFlag = true;
      const makeBus = createMemoryEventTarget;

      const fakeLocation = { origin: "https://remote.example.com", protocol: "https:", hostname: "remote.example.com", hash: "", search: "", pathname: "/" };
      const fakeWin = makeBus({ location: fakeLocation });
      const fakeDoc = makeBus({
        hidden: false,
        activeElement: null,
        documentElement: { dataset: {} },
        hasFocus: () => true,
        querySelector: () => null,
      });
      const fakeNav = {
        get onLine() {
          return onlineFlag;
        },
      };

      const setupScenario = async ({ sideFirst, reinstallLifecycle = false, withSession = true }) => {
        const calls = [];
        const timers = new Map();
        fakeDoc.hidden = false;
        onlineFlag = true;
        coreStateMod.setPageLeaving(false);
        coreStateMod.setSession(
          withSession
            ? {
                device: { id: "dev-b5-presence", createdAtMs: 1 },
                serviceConnected: true,
                capabilities: { sideIdleRelease: true },
              }
            : null,
        );
        coreStateMod.setTransportConnected(true);
        coreStateMod.setConnected(true);

        const manager = createSidePresenceManagerStub(presenceMod, {
          timers,
          calls,
          prefix: "view-b5-",
          getScope: () => "scope-b5",
          isSideIdleReleaseEnabled: () => true,
          isBackendOnline: () => coreStateMod.getTransportConnected() === true,
          isMainConnected: () => coreStateMod.getConnected() === true,
          isPageLeaving: coreStateMod.getPageLeaving,
          isDocumentHidden: () => fakeDoc.hidden === true,
        });

        let stopLifecycle = () => {};
        let stopPresence = () => {};
        if (sideFirst) {
          stopPresence = manager.installLifecycleListeners();
          stopLifecycle = pageLifecycleMod.installPageLifecycle();
        } else {
          stopLifecycle = pageLifecycleMod.installPageLifecycle();
          stopPresence = manager.installLifecycleListeners();
          if (reinstallLifecycle) {
            stopLifecycle = pageLifecycleMod.installPageLifecycle();
          }
        }

        const mainSide = { id: "side-b05-main", backend: "codex", serviceSide: true, ephemeral: true };
        const paneSide = { id: "side-b05-pane", backend: "antigravity", serviceSide: true, ephemeral: true };
        manager.syncMainSidePresence({ threadId: mainSide.id, thread: mainSide });
        manager.syncPaneSidePresence("pane-b5", { threadId: paneSide.id, thread: paneSide, visible: true });

        return {
          manager,
          calls,
          timers,
          cleanup() {
            stopPresence();
            manager.dispose();
            lifecycleMod.suspendPage();
            stopLifecycle();
            coreStateMod.setPageLeaving(false);
            coreStateMod.setSession(null);
            coreStateMod.setConnected(false);
            coreStateMod.setTransportConnected(null);
          },
        };
      };

      let actionEvents = 0;
      coreActionsMod.registerActions({
        updateComposer: () => {
          actionEvents += 1;
        },
        scheduleMessages: () => {
          actionEvents += 1;
        },
        renderApprovals: () => {
          actionEvents += 1;
        },
      });
      globalThis.window = fakeWin;
      globalThis.document = fakeDoc;
      globalThis.location = fakeLocation;
      Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: fakeNav });
      globalThis.EventSource = { CONNECTING: 0, OPEN: 1, CLOSED: 2 };
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ device: { id: "dev-b5-presence" }, serviceConnected: true }) });

      // 1) build-05 精确复现：sidePresence 先于 page-lifecycle 注册，pagehide -> pageshow 必须同步恢复主页面与多面板 visible=true
      const s1 = await setupScenario({ sideFirst: true });
      try {
        assert.equal(s1.calls.length, 2, "初始打开主侧边与面板侧边应各发一次 visible=true");
        fakeWin.dispatchEvent({ type: "pagehide" });
        assert.equal(coreStateMod.getPageLeaving(), true, "pagehide 后 pageLeaving 必须为 true");
        const hideCalls = s1.calls.slice(2);
        assert.equal(hideCalls.length, 2, "pagehide 必须同步释放主页面与多面板租约");
        assert.deepEqual(
          hideCalls.map(c => [c.threadId, c.visible, c.sequence]),
          [
            ["side-b05-main", false, 2],
            ["side-b05-pane", false, 2],
          ],
        );

        fakeWin.dispatchEvent({ type: "pageshow" });
        assert.equal(coreStateMod.getPageLeaving(), false, "pageshow 后 pageLeaving 必须清零");
        const showCalls = s1.calls.slice(4);
        assert.equal(showCalls.length, 2, "sidePresence 先注册时 pageshow 返回前台仍须立即同步发出主页面与多面板 visible=true 续租");
        assert.deepEqual(
          showCalls.map(c => [c.threadId, c.viewId, c.visible, c.sequence]),
          [
            ["side-b05-main", "view-b5-1", true, 3],
            ["side-b05-pane", "view-b5-2", true, 3],
          ],
        );
        assert.equal(s1.timers.size, 2, "pageshow 续租后主页面与多面板须重新挂起 30s 续租定时器");
      } finally {
        s1.cleanup();
      }

      // 2) 正序注册（page-lifecycle 先于 sidePresence）：pagehide -> pageshow 恰好各发一次 visible=true，不得重复发送
      const s2 = await setupScenario({ sideFirst: false });
      try {
        fakeWin.dispatchEvent({ type: "pagehide" });
        fakeWin.dispatchEvent({ type: "pageshow" });
        const showCalls = s2.calls.slice(4);
        assert.equal(showCalls.length, 2, "page-lifecycle 先注册时 pageshow 必须去重且恰好各发一次 visible=true");
        assert.deepEqual(
          showCalls.map(c => [c.threadId, c.visible, c.sequence]),
          [
            ["side-b05-main", true, 3],
            ["side-b05-pane", true, 3],
          ],
        );
      } finally {
        s2.cleanup();
      }

      // 3) installPageLifecycle 重装导致监听排到 sidePresence 后方时，pagehide -> pageshow 仍同步续租
      const s3 = await setupScenario({ sideFirst: false, reinstallLifecycle: true });
      try {
        fakeWin.dispatchEvent({ type: "pagehide" });
        fakeWin.dispatchEvent({ type: "pageshow" });
        const showCalls = s3.calls.slice(4);
        assert.equal(showCalls.length, 2, "重装 installPageLifecycle 后 pageshow 仍须同步续租");
        assert.equal(showCalls[0].visible, true);
        assert.equal(showCalls[1].visible, true);
      } finally {
        s3.cleanup();
      }

      // 4) sidePresence 先注册，pagehide 后通过 visibilitychange 回到前台也必须同步续租
      const s4 = await setupScenario({ sideFirst: true });
      try {
        fakeWin.dispatchEvent({ type: "pagehide" });
        fakeDoc.hidden = false;
        fakeDoc.dispatchEvent({ type: "visibilitychange" });
        const resumeCalls = s4.calls.slice(4);
        assert.equal(resumeCalls.length, 2, "pagehide 后经 visibilitychange 返回前台时必须同步恢复续租");
        assert.equal(resumeCalls[0].visible, true);
        assert.equal(resumeCalls[1].visible, true);
      } finally {
        s4.cleanup();
      }

      // 5) pagehide 后在 document.hidden=true 下触发 pageshow 不得误续租，待真正可见（visibilitychange）再续租
      const s5 = await setupScenario({ sideFirst: true });
      try {
        fakeWin.dispatchEvent({ type: "pagehide" });
        fakeDoc.hidden = true;
        fakeWin.dispatchEvent({ type: "pageshow" });
        assert.equal(s5.calls.length, 4, "document.hidden=true 下的后台 pageshow 不得误发 visible=true");
        fakeDoc.hidden = false;
        fakeDoc.dispatchEvent({ type: "visibilitychange" });
        assert.equal(s5.calls.length, 6, "后台 pageshow 之后切回前台 visibilitychange 必须立即续租");
        assert.equal(s5.calls[4].visible, true);
        assert.equal(s5.calls[5].visible, true);
      } finally {
        s5.cleanup();
      }

      // 6) pagehide 后在离线状态下触发 pageshow 不得误发 visible=true
      const s6 = await setupScenario({ sideFirst: true });
      try {
        fakeWin.dispatchEvent({ type: "pagehide" });
        onlineFlag = false;
        fakeWin.dispatchEvent({ type: "pageshow" });
        assert.equal(s6.calls.length, 4, "离线态 pageshow 经 resumePage 标离线后不得误发 visible=true");
        assert.ok(actionEvents >= 1, "离线态 resumePage 须经 setConnection(false) 通知状态更新");
      } finally {
        s6.cleanup();
      }

      // 7) 卸载与 dispose 后不再响应 pageshow 恢复事件
      const s7 = await setupScenario({ sideFirst: true });
      s7.cleanup();
      const countAfterCleanup = s7.calls.length;
      fakeWin.dispatchEvent({ type: "pageshow" });
      assert.equal(s7.calls.length, countAfterCleanup, "清理监听并 dispose 后 pageshow 不得再触发 sidePresence");
    } finally {
      pageLifecycleMod?.uninstallPageLifecycle();
      if (coreStateMod) {
        coreStateMod.setPageLeaving(false);
        coreStateMod.setSession(null);
        coreStateMod.setConnected(false);
        coreStateMod.setTransportConnected(null);
      }
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
      if (prevNavigatorDesc) Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
      else delete globalThis.navigator;
      if (prevEventSource === undefined) delete globalThis.EventSource;
      else globalThis.EventSource = prevEventSource;
      globalThis.fetch = prevFetch;
      await closeSsr();
    }
  });
});

// LPK-reader-03 功能逻辑对齐回归测试（LP-0771 / LP-0777 / LP-0782 / LP-0785 / LP-0786 / LP-0789 / LP-0795 / LP-0800）
describe("LPK-reader-03: 阅读器交互、变更汇总与移动端历史栈对齐回归", () => {
  const readerFile = name => readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "reader", name), "utf8");
  const loadChangesModels = () => importWorkspaceModule("apps/elves-workspace/src/workspace/reader/changesModels.ts");

  function createFakeHistory(initialState = null) {
    const stack = [{ state: initialState, url: "http://127.0.0.1/#thread=thread-a" }];
    let cursor = 0;
    let backCalls = 0;
    let deferPop = false;
    const popListeners = [];
    const api = {
      get state() {
        return stack[cursor]?.state ?? null;
      },
      get length() {
        return stack.length;
      },
      get cursor() {
        return cursor;
      },
      get backCalls() {
        return backCalls;
      },
      setDeferPop(flag) {
        deferPop = Boolean(flag);
      },
      pushState(state, _title, url = stack[cursor]?.url || "") {
        stack.splice(cursor + 1);
        stack.push({ state, url });
        cursor = stack.length - 1;
      },
      replaceState(state, _title, url = stack[cursor]?.url || "") {
        stack[cursor] = { state, url };
      },
      back() {
        backCalls += 1;
        if (deferPop) return;
        if (cursor > 0) {
          cursor -= 1;
          const evt = { state: stack[cursor].state };
          for (const fn of [...popListeners]) fn(evt);
        }
      },
      goTo(nextIndex) {
        cursor = Math.max(0, Math.min(stack.length - 1, nextIndex));
        const evt = { state: stack[cursor].state };
        for (const fn of [...popListeners]) fn(evt);
      },
      onPop(fn) {
        popListeners.push(fn);
      },
    };
    return api;
  }

  // 旧用例：ref/scripts/harness-ui-state/01-navigation-settings.case.mjs:2354 与 13-context-menu-live-store.case.mjs:956
  test("LP-0771: 会话菜单后台任务点击前二次核对作用域与列表存在性，并支持旧 Claude 纯摘要非交互展示与计数规则", async () => {
    const mod = await loadChangesModels();
    const sideMenuSrc = await readerFile("SideSessionMenu.tsx");

    assert.equal(typeof mod.normalizeSideMenuBackgroundTasks, "function", "changesModels 须导出 normalizeSideMenuBackgroundTasks");
    assert.equal(typeof mod.computeBackgroundTaskCount, "function", "changesModels 须导出 computeBackgroundTaskCount");
    assert.equal(typeof mod.shouldOpenBackgroundTaskRow, "function", "changesModels 须导出 shouldOpenBackgroundTaskRow");

    // 1) 数组明细模式：仅保留 running 且非 ambient 且去重，归一化 icon/name/elapsedMs
    const detailRes = mod.normalizeSideMenuBackgroundTasks([
      { id: "a", kind: "local_bash", name: "任务 A", status: "running", elapsedMs: null },
      { id: "a", kind: "local_bash", name: "重复 A", status: "running", elapsedMs: 1000 },
      { id: "b", kind: "monitor", name: "", status: "running", elapsedMs: 0 },
      { id: "c", kind: "agent", name: "后台代理", status: "completed", elapsedMs: 3000 },
      { id: "d", kind: "task", name: "环境任务", status: "running", ambient: true },
    ]);
    assert.equal(detailRes.interactive, true);
    assert.equal(detailRes.count, 2);
    assert.deepEqual(
      detailRes.items.map(item => ({ id: item.id, kind: item.kind, icon: item.icon, name: item.name, elapsedMs: item.elapsedMs })),
      [
        { id: "a", kind: "shell", icon: "terminal", name: "任务 A", elapsedMs: null },
        { id: "b", kind: "monitor", icon: "eye", name: "监控", elapsedMs: 0 },
      ],
    );

    // 2) 旧 Claude 数量摘要模式（结构化）：非交互 div[role=listitem]，可解析出数量
    const parsedSummary = mod.normalizeSideMenuBackgroundTasks(null, "2 local shells, 1 monitor");
    assert.equal(parsedSummary.interactive, false);
    assert.equal(parsedSummary.count, 3);
    assert.deepEqual(
      parsedSummary.items.map(item => ({ name: item.name, icon: item.icon, count: item.count, elapsedMs: item.elapsedMs })),
      [
        { name: "2 个后台命令", icon: "terminal", count: 2, elapsedMs: null },
        { name: "1 个监控", icon: "eye", count: 1, elapsedMs: null },
      ],
    );

    // 3) 旧 Claude 自由文本摘要模式：非交互且头部不显示数字（count === null）
    const freeSummary = mod.normalizeSideMenuBackgroundTasks(null, "background");
    assert.equal(freeSummary.interactive, false);
    assert.equal(freeSummary.count, null);
    assert.equal(freeSummary.items[0].name, "后台任务");
    assert.equal(freeSummary.items[0].icon, "queue");
    assert.equal(mod.computeBackgroundTaskCount(freeSummary.items), null);

    // 4) 点击行前二次核对：断开连接、scope 变更或任务已消失时拒绝打开
    const liveTasks = [{ id: "task-a", status: "running", name: "构建 A" }];
    assert.equal(
      mod.shouldOpenBackgroundTaskRow({ isConnected: true, expectedScope: "thread-1", currentScope: "thread-1", taskId: "task-a", currentTasks: liveTasks }),
      true,
    );
    assert.equal(
      mod.shouldOpenBackgroundTaskRow({ isConnected: false, expectedScope: "thread-1", currentScope: "thread-1", taskId: "task-a", currentTasks: liveTasks }),
      false,
      "行已断开 DOM 连接不得打开任务详情",
    );
    assert.equal(
      mod.shouldOpenBackgroundTaskRow({ isConnected: true, expectedScope: "thread-1", currentScope: "thread-2", taskId: "task-a", currentTasks: liveTasks }),
      false,
      "作用域变更后不得打开旧会话任务详情",
    );
    assert.equal(
      mod.shouldOpenBackgroundTaskRow({ isConnected: true, expectedScope: "thread-1", currentScope: "thread-1", taskId: "task-gone", currentTasks: liveTasks }),
      false,
      "任务已不在当前运行列表中不得打开任务详情",
    );

    // 5) SideSessionMenu 与拆分后的 SideSessionMenuBackgroundSection 源码接入核对
    const bgSectionSrc = await readerFile("SideSessionMenuBackgroundSection.tsx");
    assert.match(sideMenuSrc, /SideSessionMenuBackgroundSection/, "SideSessionMenu 须挂载后台任务分组子组件");
    assert.match(sideMenuSrc, /normalizeSideMenuBackgroundTasks\(/, "SideSessionMenu 须接入纯摘要字符串非交互分支");
    assert.match(bgSectionSrc, /shouldOpenBackgroundTaskRow\(/, "后台任务行点击前须执行二次核对");
    assert.match(bgSectionSrc, /role="listitem"/, "纯摘要模式须渲染不可交互 div[role=listitem]");
  });

  // 旧位置：ref/assets/harness/session-tools/changes-protocol.js:237-244；2026-12-20 用户要求去除多仓库全局截断/无仓库重复提示
  test("LP-0777: formatChangesSummaryLine 多仓库仅展示计数（不重复拼全局告警）、单仓库保留截断与空变更文案", async () => {
    const mod = await loadChangesModels();
    const listViewsSrc = await readerFile("ReaderListViews.tsx");
    const listViewPartsSrc = await readerFile("ReaderListViewsParts.tsx");

    // 1) 多仓库无仓库：由下方空状态卡片直接展示，汇总行返回空串不重复
    assert.equal(mod.formatChangesSummaryLine([], { repositories: [] }), "");
    assert.equal(mod.formatChangesSummaryLine([], { repositories: [], message: "无可用目录" }), "");

    // 2) 多仓库截断：仅保留数量汇总，不在顶部重复拼接全局告警文案
    const multiMeta = {
      repositories: [
        { path: "", root: "/repo" },
        { path: "sub", root: "/repo/sub" },
      ],
      truncated: true,
    };
    assert.equal(mod.formatChangesSummaryLine([{ path: "a.ts", section: "unstaged", status: "M" }], multiMeta), "2 个仓库 · 1 项变更");
    assert.equal(
      mod.formatChangesSummaryLine([{ path: "a.ts", section: "unstaged", status: "M" }], { ...multiMeta, message: "超出 2000 项上限" }),
      "2 个仓库 · 1 项变更",
    );
    assert.equal(mod.formatChangesSummaryLine([{ path: "a.ts", section: "unstaged", status: "M" }], { ...multiMeta, truncated: false }), "2 个仓库 · 1 项变更");

    // 3) 单仓库：截断、有文件、0 项变更三分支
    assert.equal(
      mod.formatChangesSummaryLine([{ path: "a.ts", section: "unstaged", status: "M" }], { root: "/repo", truncated: true }),
      "变更较多，仅显示部分文件。",
    );
    assert.equal(mod.formatChangesSummaryLine([{ path: "a.ts", section: "unstaged", status: "M" }], { root: "/repo", truncated: false }), "1 项变更");
    assert.equal(mod.formatChangesSummaryLine([], { root: "/repo", truncated: false }), "当前项目没有未提交变更。");
    assert.doesNotMatch(listViewsSrc, /meta\?\.truncated \|\| meta\?\.message/, "变更列表不得渲染冗余全局 meta 强告警横条");
  });

  // 旧位置：ref/assets/harness/session-tools/changes-views.js:150-161, 296-301
  test("LP-0782: 变更列表支持 WSL/DrvFS 还原名搜索、重命名「目录 · 原路径：…」格式与单根仓库不套多余仓库头", async () => {
    const mod = await loadChangesModels();
    const listViewsSrc = await readerFile("ReaderListViews.tsx");
    const listViewPartsSrc = await readerFile("ReaderListViewsParts.tsx");

    // 1) WSL/DrvFS 保留字符（U+F03A -> ':'）还原名搜索匹配，同时覆盖 oldPath 还原名
    const drvfsFiles = [
      { path: "docs/foo\uf03abar.md", oldPath: "legacy/old\uf03aname.md", section: "unstaged", status: "R" },
      { path: "src/index.ts", section: "unstaged", status: "M" },
    ];
    const byNewColon = mod.groupChangesByRepository(drvfsFiles, { root: "/repo" }, "foo:bar");
    assert.equal(byNewColon.length, 1);
    assert.equal(byNewColon[0].fileCount, 1, "搜索还原后的冒号路径须命中 DrvFS 文件");
    assert.equal(byNewColon[0].sections[0].items[0].path, "docs/foo\uf03abar.md");

    const byOldColon = mod.groupChangesByRepository(drvfsFiles, { root: "/repo" }, "old:name");
    assert.equal(byOldColon.length, 1);
    assert.equal(byOldColon[0].fileCount, 1, "搜索还原后的 oldPath 冒号路径须命中重命名文件");

    // 2) 单根仓库（repositories.length === 1 且无 repo.path、无 repo.error）即使存在 git.branch 也不重复套一层仓库头
    const singleRootGroups = mod.groupChangesByRepository([{ path: "src/app.ts", repository: "", section: "unstaged", status: "M" }], {
      root: "/repo",
      git: { branch: "main" },
      repositories: [{ path: "", root: "/repo", git: { branch: "main" } }],
    });
    assert.equal(singleRootGroups.length, 1);
    assert.equal(singleRootGroups[0].useRepoHeader, false, "单根无错仓库不得额外套一层仓库折叠头");

    // 子目录仓库或报错仓库仍展示仓库头
    const subRepoGroups = mod.groupChangesByRepository([{ path: "src/app.ts", repository: "packages/sub", section: "unstaged", status: "M" }], {
      root: "/repo",
      repositories: [{ path: "packages/sub", root: "/repo/packages/sub", git: { branch: "dev" } }],
    });
    assert.equal(subRepoGroups[0].useRepoHeader, true);

    const errRepoGroups = mod.groupChangesByRepository([], {
      root: "/repo",
      repositories: [{ path: "", root: "/repo", error: "git 异常" }],
    });
    assert.equal(errRepoGroups[0].useRepoHeader, true);

    // 3) 重命名副行格式：「{directory} · 原路径：{displayWorkspacePath(oldPath)}」
    assert.equal(typeof mod.formatChangeDirectoryLine, "function", "changesModels 须导出 formatChangeDirectoryLine");
    assert.equal(mod.formatChangeDirectoryLine("docs/new.md", "legacy/old\uf03a1.md"), "docs · 原路径：legacy/old:1.md");
    assert.equal(mod.formatChangeDirectoryLine("root.md", "prev.md"), "项目根目录 · 原路径：prev.md");
    assert.equal(mod.formatChangeDirectoryLine("src/app.ts", null), "src");
    assert.match(listViewsSrc, /<ChangesRepoGroupSection\b/, "ReaderListViews 须渲染 ChangesRepoGroupSection 变更分组子组件");
    assert.match(listViewPartsSrc, /formatChangeDirectoryLine\(/, "ReaderListViewsParts 重命名行须调用 formatChangeDirectoryLine 保留「· 原路径：」格式");
    assert.match(listViewsSrc, /没有匹配的变更文件。/, "无匹配提示须保留「没有匹配的变更文件。」");
  });

  // 旧位置：ref/assets/harness/session-tools/reader-layout.js:123-126, 158-159
  test("LP-0785: 右侧标签面板分隔线同步输出「<width> 像素」aria-valuetext 无障碍朗读值", async () => {
    const mod = await loadChangesModels();
    const readerSrc = await readerFile("WorkspaceReader.tsx");

    assert.equal(typeof mod.formatReaderSeparatorValueText, "function", "changesModels 须导出 formatReaderSeparatorValueText");
    assert.equal(mod.formatReaderSeparatorValueText(480), "480 像素");
    assert.equal(mod.formatReaderSeparatorValueText(320), "320 像素");
    assert.equal(mod.formatReaderSeparatorValueText(612.4), "612 像素");
    assert.match(readerSrc, /aria-valuetext=\{formatReaderSeparatorValueText\(sessionWidth\)\}/, "WorkspaceReader 分隔线须绑定 aria-valuetext");
  });

  // 旧位置：ref/assets/harness/session-tools/reader-layout.js:556-600
  test("LP-0786: 分隔线调宽在 lostpointercapture 时回滚释放，且 pointerdown/keydown 开始前先收敛在途推栏动画", async () => {
    const mod = await loadChangesModels();
    const readerSrc = await readerFile("WorkspaceReader.tsx");
    const hooksSrc = await readerFile("useReaderHooks.ts");

    assert.equal(typeof mod.createReaderResizeSessionController, "function", "changesModels 须导出 createReaderResizeSessionController");

    let width = 480;
    let persistedWidth = 480;
    let resizing = false;
    let settledCount = 0;
    let capturedId = null;
    let releasedId = null;
    let anchorSeq = 0;
    const releasedAnchors = [];
    const rafQueue = [];

    const ctrl = mod.createReaderResizeSessionController({
      getCurrentWidth: () => width,
      getMaxAvailableWidth: () => 900,
      settleActiveTransition: () => {
        settledCount += 1;
      },
      acquireAnchorToken: () => ++anchorSeq,
      releaseAnchorToken: token => releasedAnchors.push(token),
      applyWidth: (next, { persistPreferred }) => {
        width = Math.max(320, Math.min(900, Math.round(next)));
        if (persistPreferred) persistedWidth = width;
        return width;
      },
      onResizingChange: flag => {
        resizing = flag;
      },
      requestFrame: cb => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelFrame: id => {
        rafQueue[id - 1] = null;
      },
    });

    const target = {
      setPointerCapture: id => {
        capturedId = id;
      },
      releasePointerCapture: id => {
        releasedId = id;
        // 模拟浏览器在 releasePointerCapture 后同步派发 lostpointercapture
        ctrl.onLostPointerCapture();
      },
    };

    // 1) pointerdown 收敛在途推栏动画并进入拖拽态
    let prevented = false;
    ctrl.onPointerDown({ button: 0, isPrimary: true, pointerId: 7, clientX: 500, currentTarget: target, preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    assert.equal(settledCount, 1, "pointerdown 开始拖拽前须先收敛在途推栏动画");
    assert.equal(capturedId, 7);
    assert.equal(resizing, true);

    // 2) 拖拽移动后发生 lostpointercapture（失焦/弹窗打断）：回滚宽度、清 resizing、释放锚点，不持久化
    ctrl.onPointerMove({ pointerId: 7, clientX: 400 });
    while (rafQueue.length) rafQueue.shift()?.();
    assert.equal(width, 580);
    assert.equal(persistedWidth, 480, "拖拽中不得提前持久化宽度");

    ctrl.onLostPointerCapture();
    assert.equal(width, 480, "lostpointercapture 须回滚到拖拽起始宽度");
    assert.equal(persistedWidth, 480, "lostpointercapture 不得覆盖持久化宽度");
    assert.equal(resizing, false, "lostpointercapture 须清除 resizing 态防止光标卡死");
    assert.deepEqual(releasedAnchors, [1], "lostpointercapture 须释放 anchorToken");

    // 3) 正常 pointerup 先提交持久化再 releasePointerCapture，紧随的 lostpointercapture 不得误回滚
    ctrl.onPointerDown({ button: 0, isPrimary: true, pointerId: 9, clientX: 500, currentTarget: target, preventDefault: () => {} });
    ctrl.onPointerMove({ pointerId: 9, clientX: 440 });
    while (rafQueue.length) rafQueue.shift()?.();
    ctrl.onPointerUp({ pointerId: 9, currentTarget: target });
    assert.equal(releasedId, 9);
    assert.equal(width, 540, "正常松手后同步触发的 lostpointercapture 不得回滚已提交宽度");
    assert.equal(persistedWidth, 540);
    assert.equal(resizing, false);

    // 4) keydown 调宽（±20 / Home / End）前先收敛在途推栏动画
    const beforeKeySettle = settledCount;
    ctrl.onKeyDown({ key: "ArrowLeft", preventDefault: () => {} });
    assert.equal(settledCount, beforeKeySettle + 1, "keydown 调宽前须先收敛在途推栏动画");
    assert.equal(width, 560);
    assert.equal(persistedWidth, 560);

    ctrl.onKeyDown({ key: "Home", preventDefault: () => {} });
    assert.equal(width, 320);
    ctrl.onKeyDown({ key: "End", preventDefault: () => {} });
    assert.equal(width, 900);

    // 5) 源码接线验证
    assert.match(readerSrc, /onLostPointerCapture=\{handleResizeLostPointerCapture\}/, "WorkspaceReader 分隔线须绑定 onLostPointerCapture");
    assert.match(hooksSrc, /createReaderResizeSessionController\(/, "useReaderPanelPush 须接入统一调宽控制器");
  });

  // 旧用例：ref/scripts/workspace-tabs.test.mjs:1899 & ref/assets/harness/session-tools/reader-tabs.js:700-749
  test("LP-0789: 标签栏键盘拦截 alt/ctrl/meta 修饰键，dock Escape 完整仲裁浮层/会话标签并在收起后回焦显隐开关", async () => {
    const mod = await loadChangesModels();
    const tabBarSrc = await readerFile("ReaderTabBar.tsx");
    const readerSrc = await readerFile("WorkspaceReader.tsx");

    assert.equal(typeof mod.resolveReaderTabKeyAction, "function", "changesModels 须导出 resolveReaderTabKeyAction");
    assert.equal(typeof mod.handleDesktopReaderEscape, "function", "changesModels 须导出 handleDesktopReaderEscape");

    // 1) 标签键盘导航：altKey/ctrlKey/metaKey 一律放行，无修饰键正常切换/关闭/打开右键菜单
    assert.equal(mod.resolveReaderTabKeyAction({ key: "ArrowRight", altKey: true }, 0, 3), null, "Alt+ArrowRight 不得被标签栏误截");
    assert.equal(mod.resolveReaderTabKeyAction({ key: "ArrowLeft", ctrlKey: true }, 1, 3), null, "Ctrl+ArrowLeft 不得被标签栏误截");
    assert.equal(mod.resolveReaderTabKeyAction({ key: "Delete", metaKey: true }, 1, 3), null, "Meta+Delete 不得误关标签");
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "ArrowRight" }, 2, 3), { type: "select", nextIndex: 0 });
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "ArrowLeft" }, 0, 3), { type: "select", nextIndex: 2 });
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "Home" }, 2, 3), { type: "select", nextIndex: 0 });
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "End" }, 0, 3), { type: "select", nextIndex: 2 });
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "Delete" }, 1, 3), { type: "close" });
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "ContextMenu" }, 1, 3), { type: "context-menu" });
    assert.deepEqual(mod.resolveReaderTabKeyAction({ key: "F10", shiftKey: true }, 1, 3), { type: "context-menu" });

    // 2) dock Escape 全分支仲裁
    const mkEvt = (extra = {}) => ({
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      prevented: false,
      stopped: false,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
      ...extra,
    });
    const fakeDoc = ({ dialogOpen = false, tooltipOpen = false } = {}) => ({
      querySelector(sel) {
        if (sel.includes("dialog[open]") && dialogOpen) return {};
        if ((sel.includes("context-usage-tooltip") || sel.includes("claude-usage-tooltip")) && tooltipOpen) return {};
        return null;
      },
    });

    let hiddenCount = 0;
    let toggleFocused = 0;
    let popupClosed = 0;
    const baseOpts = {
      activeScopeKey: "thread:a",
      sessionOpen: true,
      activeTabKind: "file",
      fileContextMenuOpen: false,
      doc: fakeDoc(),
      closeFileContextMenu: () => (popupClosed += 1),
      handleOverlayEscape: () => false,
      hidePanel: () => (hiddenCount += 1),
      focusToggle: () => (toggleFocused += 1),
    };

    // 忽略 defaultPrevented / isComposing / dialog[open]
    assert.equal(mod.handleDesktopReaderEscape(mkEvt({ defaultPrevented: true }), baseOpts), "ignored");
    assert.equal(mod.handleDesktopReaderEscape(mkEvt({ isComposing: true }), baseOpts), "ignored");
    assert.equal(mod.handleDesktopReaderEscape(mkEvt(), { ...baseOpts, doc: fakeDoc({ dialogOpen: true }) }), "ignored");
    assert.equal(hiddenCount, 0);

    // 优先关面板内右键菜单
    const popupEvt = mkEvt();
    assert.equal(mod.handleDesktopReaderEscape(popupEvt, { ...baseOpts, fileContextMenuOpen: true }), "popup");
    assert.equal(popupClosed, 1);
    assert.equal(popupEvt.prevented, true);
    assert.equal(popupEvt.stopped, true);
    assert.equal(hiddenCount, 0);

    // overlay-coordinator 命中时阻止冒泡不收起面板
    const overlayEvt = mkEvt();
    assert.equal(mod.handleDesktopReaderEscape(overlayEvt, { ...baseOpts, handleOverlayEscape: () => true }), "overlay");
    assert.equal(overlayEvt.stopped, true);
    assert.equal(hiddenCount, 0);

    // 存在日期选择器或全局用量提示时放行冒泡不收起面板
    const tipEvt = mkEvt();
    assert.equal(mod.handleDesktopReaderEscape(tipEvt, { ...baseOpts, doc: fakeDoc({ tooltipOpen: true }) }), "passthrough");
    assert.equal(tipEvt.stopped, false);
    assert.equal(hiddenCount, 0);

    // side / subagent 标签保持展开并阻止冒泡
    for (const kind of ["side", "subagent"]) {
      const sideEvt = mkEvt();
      assert.equal(mod.handleDesktopReaderEscape(sideEvt, { ...baseOpts, activeTabKind: kind }), "keep-session-tab");
      assert.equal(sideEvt.stopped, true);
      assert.equal(hiddenCount, 0);
    }

    // 普通文件标签收起面板并把焦点归还右上角显隐开关
    const fileEvt = mkEvt();
    assert.equal(mod.handleDesktopReaderEscape(fileEvt, baseOpts), "hide-panel");
    assert.equal(fileEvt.prevented, true);
    assert.equal(fileEvt.stopped, true);
    assert.equal(hiddenCount, 1);
    assert.equal(toggleFocused, 1, "Esc 收起右侧面板后须把焦点归还右上角显隐开关");

    assert.match(tabBarSrc, /resolveReaderTabKeyAction\(/, "ReaderTabBar 须接入带修饰键守卫的键盘动作解析");
    assert.match(readerSrc, /handleDesktopReaderEscape\(/, "WorkspaceReader 须接入完整 dock Escape 仲裁与回焦");
  });

  // 旧用例：ref/scripts/workspace-tabs.test.mjs:6192-6334 (mountMobileSubagentsView)
  test("LP-0795: 手机端子智能体列表/详情 history.back 同步、防连点锁、popstate 前进回详情与窄转宽清理", async () => {
    const mod = await loadChangesModels();
    const hooksSrc = await readerFile("useReaderHooks.ts");
    const overlaySrc = await readerFile("MobileReaderOverlay.tsx");

    assert.equal(typeof mod.createMobileReaderHistoryController, "function", "changesModels 须导出 createMobileReaderHistoryController");
    assert.equal(mod.resolveMobileReaderRouteKey("subagents"), "elvesSubagentsView");
    assert.equal(mod.resolveMobileReaderRouteKey("subagent"), "elvesSubagentsView");

    const hist = createFakeHistory({ existing: 1, elvesFiles: { owner: "stale" } });
    let currentDepth = 1;
    let canResume = true;
    let suspended = false;
    let currentHash = "#thread=thread-a";
    let pendingStates = [];
    const pops = [];
    let relatedForwards = [];
    let resumedCount = 0;

    const ctrl = mod.createMobileReaderHistoryController({
      routeKey: "elvesSubagentsView",
      parentThreadId: "thread-a",
      history: hist,
      getHref: () => `http://127.0.0.1/${currentHash}`,
      getHashThreadId: () => new URLSearchParams(currentHash.slice(1)).get("thread") || "",
      getCurrentDepth: () => currentDepth,
      isSuspended: () => suspended,
      canResume: () => canResume,
      hasTopOverlay: () => false,
      onBackPendingChange: flag => pendingStates.push(flag),
      onPopToDepth: (depth, opts) => {
        currentDepth = depth;
        if (depth <= 0) suspended = false;
        pops.push({ depth, ...opts });
      },
      onForwardToRelatedSubagent: related => {
        suspended = true;
        relatedForwards.push(related);
      },
      onResumeSubagentList: () => {
        resumedCount += 1;
        suspended = false;
      },
      isRelatedSubagentActive: threadId => currentHash === `#thread=${threadId}` && suspended && threadId !== "sa-dead",
    });
    hist.onPop(evt => ctrl.handlePopState(evt));

    // 1) 打开列表入栈，清理互斥路由键 elvesFiles 并写入 elvesSubagentsView
    ctrl.syncDepth(1, { kind: "subagents" });
    assert.equal(hist.state.elvesFiles, undefined, "入栈时须清理互斥手机整页路由键");
    assert.equal(hist.state.elvesSubagentsView.owner, ctrl.owner);
    assert.equal(hist.state.elvesSubagentsView.depth, 1);

    // 2) 异步 history.back() 防连点重入锁
    hist.setDeferPop(true);
    ctrl.requestBack();
    ctrl.requestBack();
    ctrl.handleNativeBack({ defaultPrevented: false, preventDefault() {} });
    assert.equal(hist.backCalls, 1, "异步 popstate 未到前连点返回/原生返回不得重复触发 history.back()");
    assert.equal(pendingStates.at(-1), true);
    // 回到当前 owner 状态（模拟取消/回到列表）解除 backPending
    ctrl.handlePopState({ state: hist.state });
    assert.equal(pendingStates.at(-1), false);
    hist.setDeferPop(false);

    // 3) 浏览器前进 H1 -> H2 回到同父会话只读子智能体详情时触发挂起；微任务核对失败则自动恢复列表防死锁
    // 自有路由仍在场（options.history.state 含 elvesSubagentsView）且事件跳往 elvesRelatedSession、微任务核对失败时：须调用 onResumeSubagentList 自动恢复列表
    currentHash = "#thread=sa-dead";
    ctrl.handlePopState({ state: { elvesRelatedSession: { kind: "subagent", threadId: "sa-dead", openedFromThreadId: "thread-a" } } });
    assert.equal(relatedForwards.length, 1);
    assert.equal(suspended, true);
    await Promise.resolve();
    assert.equal(resumedCount, 1, "微任务核对失败且自有路由仍在场时必须自动恢复子智能体列表");
    assert.equal(suspended, false, "微任务核对失败后须解除 suspended 防死锁");

    // 无自有路由且核对失败时：须退回 depth=0 且 restoreFocus=false
    hist.replaceState(
      { elvesRelatedSession: { kind: "subagent", threadId: "sa-dead", openedFromThreadId: "thread-a" } },
      "",
      "http://127.0.0.1/#thread=sa-dead",
    );
    ctrl.handlePopState({ state: { elvesRelatedSession: { kind: "subagent", threadId: "sa-dead", openedFromThreadId: "thread-a" } } });
    assert.equal(suspended, true);
    await Promise.resolve();
    assert.equal(suspended, false, "微任务核对失败且无自有路由时须解除 suspended 防死锁");
    assert.equal(pops.at(-1)?.depth, 0);
    assert.equal(pops.at(-1)?.restoreFocus, false, "微任务核对失败无自有路由收尾时不得抢焦");

    // 切回正常存活子智能体详情，供后续窄转宽测试使用
    currentHash = "#thread=sa-run";
    ctrl.handlePopState({ state: { elvesRelatedSession: { kind: "subagent", threadId: "sa-run", openedFromThreadId: "thread-a" } } });
    assert.equal(suspended, true);
    await Promise.resolve();
    assert.equal(suspended, true, "核对存活时不得误解除 suspended");

    // 4) 窄转宽（canResume=false）后收到返回列表 popstate，直接清理并 restoreFocus=false
    canResume = false;
    ctrl.handlePopState({ state: { elvesSubagentsView: { owner: ctrl.owner, depth: 1, parentThreadId: "thread-a" } } });
    assert.equal(pops.at(-1)?.depth, 0);
    assert.equal(pops.at(-1)?.restoreFocus, false, "窄转宽清理列表整页不得抢焦");

    // 5) 源码接线验证
    const mobileHistSrc = await readerFile("useMobileReaderHistory.ts");
    assert.match(hooksSrc, /useMobileReaderHistoryBack/, "useReaderHooks 须持续导出 useMobileReaderHistoryBack");
    assert.match(mobileHistSrc, /createMobileReaderHistoryController\(/, "useMobileReaderHistoryBack 须接入完整移动端历史路由状态机");
    assert.match(overlaySrc, /restoreFocusTo/, "MobileReaderOverlay 须向 MobileScreen 传入 restoreFocusTo");
    assert.match(overlaySrc, /disabled=\{backPending\}/, "MobileReaderOverlay 返回按钮须在 backPending 期间禁用防连点");
  });

  // 旧用例：ref/scripts/workspace-tabs.test.mjs:3119, 6712-6726 (mountMobileTaskView)
  test("LP-0800: 手机端后台任务双层栈按 depth 退栈/前进、剥离 returnToParent 且主动返回归还焦点/被动销毁不抢焦", async () => {
    const mod = await loadChangesModels();
    const readerSrc = await readerFile("WorkspaceReader.tsx");

    assert.equal(mod.resolveMobileReaderRouteKey("records"), "elvesTaskView");
    assert.equal(mod.resolveMobileReaderRouteKey("task"), "elvesTaskView");

    const hist = createFakeHistory({ elvesRelatedSession: { threadId: "parent-1", returnToParent: true } });
    let currentDepth = 0;
    const pops = [];
    const forwards = [];
    const ctrl = mod.createMobileReaderHistoryController({
      routeKey: "elvesTaskView",
      history: hist,
      getHref: () => "http://127.0.0.1/",
      getCurrentDepth: () => currentDepth,
      onPopToDepth: (depth, opts) => {
        currentDepth = depth;
        pops.push({ depth, ...opts });
      },
      onForwardToItem: item => {
        currentDepth += 1;
        forwards.push(item);
      },
    });
    hist.onPop(evt => ctrl.handlePopState(evt));

    // 1) 双层打开：depth=1 (records) -> depth=2 (task detail)
    currentDepth = 1;
    ctrl.syncDepth(1, { kind: "records" });
    currentDepth = 2;
    ctrl.syncDepth(2, { kind: "task", taskId: "task-1", title: "任务 1" });
    assert.equal(hist.state.elvesTaskView.depth, 2);
    assert.equal(hist.state.elvesTaskView.item.taskId, "task-1");

    // 2) 主动返回一层：经 history.back() 由 popstate 按 depth=1 退回列表层（不关闭整页）
    ctrl.requestBack();
    assert.equal(hist.backCalls, 1);
    assert.deepEqual(pops.at(-1), { depth: 1, restoreFocus: false });

    // 3) 浏览器前进回 depth=2 详情层：调用 onForwardToItem 恢复详情，不重复 pushState
    const lenBeforeForward = hist.length;
    hist.goTo(2);
    assert.equal(forwards.length, 1);
    assert.equal(forwards[0].taskId, "task-1");
    assert.equal(hist.length, lenBeforeForward, "浏览器前进恢复详情不得重复 pushState");

    // 4) 连续退回主会话（depth=0）：主动返回归还焦点（restoreFocus: true）
    ctrl.requestBack(); // 2 -> 1
    ctrl.requestBack(); // 1 -> 0
    assert.deepEqual(pops.at(-1), { depth: 0, restoreFocus: true }, "用户主动返回关闭后台任务页应允许归还焦点");

    // 5) 重新打开后被动 dispose：清理 elvesTaskView 并剥离 returnToParent，且不触发 restoreFocus: true
    currentDepth = 1;
    hist.replaceState({ elvesRelatedSession: { threadId: "parent-1", returnToParent: true } }, "");
    ctrl.syncDepth(1, { kind: "records" });
    assert.ok(hist.state.elvesTaskView);
    const popsBeforeDispose = pops.length;
    ctrl.dispose();
    assert.equal(hist.state.elvesTaskView, undefined, "被动销毁须清理残留 elvesTaskView 路由键");
    assert.equal(hist.state.elvesRelatedSession?.returnToParent, undefined, "清理路由须同步剥离 returnToParent");
    assert.equal(pops.length, popsBeforeDispose, "被动 dispose 不得触发主动返回归还焦点");

    assert.match(readerSrc, /restoreFocusTo=\{/, "WorkspaceReader 须区分主动返回与被动关闭并向 MobileReaderOverlay 透传 restoreFocusTo");
  });
});

// LPK-side-runtime-01 功能逻辑对齐回归测试（LP-0023 / LP-0684 / LP-0516 / LP-0243 / LP-0191 / LP-0551 / LP-0552）
describe("LPK-side-runtime-01: 侧边运行时稳定性、排队隔离、审批豁免、跨面板引用与正文占位对齐", () => {
  const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
  after(closeSsr);

  const readWorkspaceFile = (...segs) => readFile(path.join(WORKSPACE_SRC_ROOT, ...segs), "utf8");

  // LP-0023（build-03 回归 + 6072e9be6 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3939,4056）
  test("LP-0023 [build-03 回归]: updateSideTabState 浅相等早退、稳定回调阻断 React #185 且手机关闭退回父会话", async () => {
    // 1) readerStore.updateSideTabState 重复写入相同字段时必须浅相等早退（不产生新 sessions 引用、不触发订阅）
    const store = createReaderStore();
    store.getState().setActiveSessionScope("thread:main-1");
    store
      .getState()
      .openTab({ kind: "side", threadId: "side-185", title: "侧边测试", sideSessionData: { threadId: "side-185", title: "侧边测试" } }, "thread:main-1");
    const firstChanged = store
      .getState()
      .updateSideTabState(
        "side-185",
        { threadId: "side-185", title: "侧边测试", running: false, unread: false, hasUnreadTurn: false, externalWriter: false },
        "thread:main-1",
        "pane",
      );
    assert.equal(firstChanged, true, "首次写入补齐默认布尔字段应生效");
    let notifyCount = 0;
    const unsub = store.subscribe(() => {
      notifyCount += 1;
    });
    const sessionsBefore = store.getState().sessions;
    const secondChanged = store
      .getState()
      .updateSideTabState(
        "side-185",
        { threadId: "side-185", title: "侧边测试", running: false, unread: false, hasUnreadTurn: false, externalWriter: false },
        "thread:main-1",
        "pane",
      );
    unsub();
    assert.equal(secondChanged, false, "相同侧边状态重复同步必须浅相等早退返回 false");
    assert.equal(notifyCount, 0, "浅相等早退期间不得通知 Zustand 订阅者触发重渲染");
    assert.strictEqual(store.getState().sessions, sessionsBefore, "浅相等早退必须保持 sessions 引用不变");

    // 2) WorkspaceRootApp 禁止向 SideSessionView 传入内联匿名箭头 onSyncSideState / onRegisterSidePane
    const rootSrc = await readWorkspaceFile("workspace", "WorkspaceRootApp.tsx");
    const sideSrc = await readWorkspaceFile("workspace", "reader", "SideSessionView.tsx");
    assert.doesNotMatch(
      rootSrc,
      /onSyncSideState=\{\s*\([^)]*\)\s*=>/,
      "WorkspaceRootApp 不得向 SideSessionView 传入内联箭头 onSyncSideState（否则引发 React #185）",
    );
    assert.doesNotMatch(rootSrc, /onRegisterSidePane=\{\s*\([^)]*\)\s*=>/, "WorkspaceRootApp 不得向 SideSessionView 传入内联箭头 onRegisterSidePane");
    assert.match(sideSrc, /onSyncSideStateRef/, "SideSessionView 须经 ref 持有 onSyncSideState 避免回调引用变化重入 useEffect");
    assert.match(sideSrc, /lastTabStateSignatureRef/, "SideSessionView 须按去重签名守卫状态同步");

    // 3) 手机端关闭侧边后，resolveReturnParentThreadId 须同时支持 threadRec 与 relatedSessionView 回落父会话
    const ssr = await getSsr();
    const rootMod = await ssr.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    assert.equal(typeof rootMod.resolveReturnParentThreadId, "function", "WorkspaceRootApp 须导出 resolveReturnParentThreadId");
    assert.equal(
      rootMod.resolveReturnParentThreadId(
        { id: "side-185", viewKind: "side", sideThreadClosed: true },
        { threadId: "side-185", kind: "side", parentThreadId: "main-parent", openedFromThreadId: "main-parent" },
      ),
      "main-parent",
      "threadRec 缺少 parentThreadId 时必须从 relatedSessionView 回落父会话 ID",
    );
    assert.match(rootSrc, /sideThreadClosed\s*===\s*true/, "WorkspaceRootApp 须在手机查看侧边被标记 sideThreadClosed 时自动释放租约并退回父会话");
  });

  // LP-0684（build-03 回归 + 6072e9be6 scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:4023）
  test("LP-0684 [build-03 回归]: PC 侧边面板无渲染循环且手机/PC 关闭侧边时释放 sidePresence 租约", async () => {
    const store = createReaderStore();
    store.getState().setActiveSessionScope("thread:main-p");
    store.getState().openTab({ kind: "side", threadId: "antigravity-side-lp0684", title: "AGY 侧边" }, "thread:main-p");
    const displayStatus = { state: "idle", label: "空闲", icon: "" };
    store
      .getState()
      .updateSideTabState("antigravity-side-lp0684", { title: "AGY 侧边", running: false, unread: false, displayStatus }, "thread:main-p", "pane");
    let rerenders = 0;
    const unsub = store.subscribe(() => {
      rerenders += 1;
    });
    // 传入结构相同的新对象 displayStatus 也不得触发更新（避免 PC sidePresence 挂载被 #185 阻塞）
    const changed = store
      .getState()
      .updateSideTabState(
        "antigravity-side-lp0684",
        { title: "AGY 侧边", running: false, unread: false, displayStatus: { ...displayStatus } },
        "thread:main-p",
        "pane",
      );
    unsub();
    assert.equal(changed, false, "结构等价的 displayStatus 重复写入不得触发 store 更新");
    assert.equal(rerenders, 0);

    const rootSrc = await readWorkspaceFile("workspace", "WorkspaceRootApp.tsx");
    assert.match(rootSrc, /releaseThreadSidePresences/, "WorkspaceRootApp 在手机侧边退回/关闭收尾时须显式释放 sidePresence 租约");
  });

  // LP-0516（6072e9be6 assets/harness/features/composer/session-aux-controller.js:238-253 C3-0104）
  test("LP-0516: 侧边会话与主会话共用排队渲染与全套操作并按 pane 隔离，缺失态隐藏排队区", async () => {
    const ssr = await getSsr();
    const sideMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionView.tsx");
    const { ConversationDockStage } = await ssr.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
    const { createConversationPaneIdentity } = await ssr.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");

    assert.equal(typeof sideMod.resolveSideQueuePanelProps, "function", "SideSessionView 须导出 resolveSideQueuePanelProps 对齐主会话排队区");

    const sampleItems = [{ id: "q-1", prompt: "侧边排队消息 1", state: "queued" }];
    const sampleRecovery = { editId: "ed-1", editState: "pending", draftText: "恢复草稿" };
    const normalProps = sideMod.resolveSideQueuePanelProps({
      isMissing: false,
      queuedMessages: sampleItems,
      queuedEditRecovery: sampleRecovery,
      queueSendNowSupported: true,
    });
    assert.equal(normalProps.queuedMessages.length, 1);
    assert.deepEqual(normalProps.queuedEditRecovery, sampleRecovery);
    assert.equal(normalProps.queueSendNowSupported, true);

    const missingProps = sideMod.resolveSideQueuePanelProps({
      isMissing: true,
      queuedMessages: sampleItems,
      queuedEditRecovery: sampleRecovery,
      queueSendNowSupported: true,
    });
    assert.deepEqual(missingProps.queuedMessages, [], "侧边会话记录缺失时必须隐藏排队消息（session-aux-controller.js:241）");
    assert.equal(missingProps.queuedEditRecovery, null, "侧边会话记录缺失时必须隐藏排队编辑恢复横幅");

    const sideSrc = await readWorkspaceFile("workspace", "reader", "SideSessionView.tsx");
    for (const propName of [
      "onEditQueued",
      "onRecallLastQueuedMessage",
      "editingQueued",
      "onUndoQueuedEdit",
      "queuedEditRecovery",
      "onCheckQueuedEdit",
      "onCopyRecoveryDraft",
      "onResumeQueuedEdit",
      "onDismissQueuedEdit",
      "onManualUnlockQueuedEdit",
      "queueSendNowSupported",
    ]) {
      assert.match(sideSrc, new RegExp(`\\b${propName}\\b`), `SideSessionView 须向 ConversationPane 透传 ${propName} 以与主会话共用排队能力`);
    }

    // 验证侧边面板经 ConversationDockStage 渲染排队区域无多余排队数量头，且保留 aria-label="排队消息"
    const sidePane = createConversationPaneIdentity({ paneId: "side-pane-q", paneKind: "side", threadId: "side-q", backend: "codex" });
    const html = renderToStaticMarkup(
      React.createElement(ConversationDockStage, {
        props: {
          pane: sidePane,
          items: [],
          queuedMessages: sampleItems,
          supportsRemoteQueue: true,
          confirmedRunning: true,
        },
        currentDockMode: "card",
        updateDockMode: () => {},
        dispatchDockEvent: () => {},
        effectiveApprovals: [],
        effectiveQuestions: [],
        effectiveElicitations: [],
        hasActiveDock: false,
        compactComposerForDock: false,
        onSubmitPrompt: () => {},
        onPreviewAttachmentImage: () => {},
      }),
    );
    assert.ok(html.includes('aria-label="排队消息"'), "侧边会话必须复用同一套排队消息区域");
    assert.ok(html.includes("侧边排队消息 1"), "侧边排队消息正文必须渲染");
  });

  // LP-0243（6072e9be6 scripts/workspace-tabs.test.mjs:2274,2424,2486,10476 C2-1469/1473/1475/1536）
  test("LP-0243: 侧边状态九级回落、CSS @layer 层序与审批紧凑态点击 #model-settings/.elves-menu-popup 豁免不误收", async () => {
    // 1) C2-1469 & C2-1473 & C2-1475：九状态逐级回落、不篡改原对象、父回复不盖侧边审批、清洗非法图标（对齐 session-status.js 真实字段）
    const fullItem = {
      externalWriter: true,
      status: { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] },
      requests: [{ method: "item/commandExecution/requestApproval" }, { method: "item/tool/requestUserInput" }],
      lastTurnOutcome: { status: "failed" },
      hasUnreadTurn: true,
      backgroundTaskItems: [{ id: "bg-1", status: "running", kind: "command", count: 1 }],
      scheduledMessageSummary: { count: 1, nextSendAtMs: Date.now() + 60_000 },
    };
    const snapshotBefore = structuredClone(fullItem);
    assert.equal(sessionStatusPresentation(fullItem).state, "occupied");
    assert.deepEqual(fullItem, snapshotBefore, "展示判断不得篡改原始会话对象");

    const cascade = [
      [{ ...fullItem, externalWriter: false }, "approval"],
      [
        {
          ...fullItem,
          externalWriter: false,
          status: { type: "active", activeFlags: ["waitingOnUserInput"] },
          requests: [{ method: "item/tool/requestUserInput" }],
        },
        "reply",
      ],
      [{ ...fullItem, externalWriter: false, status: { type: "active" }, requests: [] }, "active"],
      [{ ...fullItem, externalWriter: false, status: { type: "idle" }, requests: [] }, "error"],
      [{ ...fullItem, externalWriter: false, status: { type: "idle" }, requests: [], lastTurnOutcome: null }, "unread"],
      [{ ...fullItem, externalWriter: false, status: { type: "idle" }, requests: [], lastTurnOutcome: null, hasUnreadTurn: false }, "background"],
      [
        {
          ...fullItem,
          externalWriter: false,
          status: { type: "idle" },
          requests: [],
          lastTurnOutcome: null,
          hasUnreadTurn: false,
          backgroundTaskItems: [],
        },
        "scheduled",
      ],
      [{ status: { type: "idle" } }, "idle"],
    ];
    for (const [sample, expectedState] of cascade) {
      const before = structuredClone(sample);
      assert.equal(sessionStatusPresentation(sample).state, expectedState);
      assert.deepEqual(sample, before, `回落到 ${expectedState} 时不得篡改原对象`);
    }
    const parentReplyAndSideApproval = {
      status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      requests: [{ method: "item/tool/requestUserInput" }],
      sideThreadAttention: { approval: true },
    };
    assert.equal(sessionStatusPresentation(parentReplyAndSideApproval).state, "approval", "父会话回复不得盖住侧边审批");
    assert.equal(sessionStatusPresentation({ waiting: true }).state, "waiting", "类型未明的等待必须映射为 waiting");
    const sanitized = normalizeSessionStatus({ state: "approval", label: "等待审批", icon: "javascript:alert(1)" });
    assert.equal(sanitized?.state, "approval");
    assert.notEqual(sanitized?.icon, "javascript:alert(1)", "非法面板图标必须被清洗回落");

    // 2) C2-1536：CSS @layer 顺序满足 layout < features < overrides（经 PostCSS 结构化解析）
    const uiWorkspaceSheet = loadUiStylesheet("ui-workspace");
    const layerOrderDecl = uiWorkspaceSheet.getAtRules("layer").find(r => !r.hasBlock && r.prelude.includes(","));
    assert.ok(layerOrderDecl, "workspace.css 必须声明顶层 @layer 顺序");
    const layers = layerOrderDecl.prelude.split(",").map(s => s.trim());
    assert.ok(
      layers.indexOf("layout") >= 0 && layers.indexOf("features") > layers.indexOf("layout") && layers.indexOf("overrides") > layers.indexOf("features"),
      `层序须严格满足 layout < features < overrides（实得：${layers.join(", ")}）`,
    );

    // 3) C2-1536：审批 composer-focus 外部点击豁免必须覆盖 #model-settings、.model-settings、.elves-menu-popup、dialog[open] 与正文拖选保护
    const ssr = await getSsr();
    const dockMod = await ssr.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
    assert.match(dockMod.APPROVAL_OUTSIDE_EXEMPT_SELECTOR, /\.elves-menu-popup/, "外部点击豁免表必须包含新版菜单类 .elves-menu-popup");
    assert.match(dockMod.APPROVAL_OUTSIDE_EXEMPT_SELECTOR, /#model-settings/, "外部点击豁免表必须包含 #model-settings");
    assert.match(dockMod.APPROVAL_OUTSIDE_EXEMPT_SELECTOR, /\.model-settings/, "外部点击豁免表必须包含 .model-settings");
    assert.equal(typeof dockMod.isApprovalOutsideClickExempt, "function", "必须导出 isApprovalOutsideClickExempt 统一判定外部点击豁免");

    const makeFakeTarget = matchedSelectors => ({
      closest: sel => {
        const parts = sel.split(",").map(s => s.trim());
        return parts.some(p => matchedSelectors.includes(p)) ? { matched: true } : null;
      },
    });
    assert.equal(dockMod.isApprovalOutsideClickExempt(makeFakeTarget(["#model-settings"]), "main-pane"), true, "点击 #model-settings 不得误收 composer-focus");
    assert.equal(
      dockMod.isApprovalOutsideClickExempt(makeFakeTarget([".elves-menu-popup"]), "main-pane"),
      true,
      "点击 .elves-menu-popup 不得误收 composer-focus",
    );
    assert.equal(dockMod.isApprovalOutsideClickExempt(makeFakeTarget(["dialog[open]"]), "main-pane"), true, "点击 dialog[open] 不得误收 composer-focus");
    assert.equal(dockMod.isApprovalOutsideClickExempt(makeFakeTarget([".sidebar"]), "main-pane"), false, "点击侧栏外部区域必须恢复 card 展开态");

    // 验证 attachApprovalComposerFocusListeners 真实监听行为：.messages-shell 拖选不误收，单击恢复，.elves-menu-popup 豁免
    const listeners = new Map();
    const fakeDoc = {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      querySelector: () => null,
      emit(type, ev) {
        for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
      },
    };
    let restored = 0;
    const detach = dockMod.attachApprovalComposerFocusListeners({
      paneId: "main-pane",
      isOpen: () => true,
      getPromptElement: () => null,
      onRestoreCard: () => {
        restored += 1;
      },
      doc: fakeDoc,
      win: { getSelection: () => ({ isCollapsed: false }) },
      isElement: v => Boolean(v && typeof v.closest === "function"),
    });
    // 点击 .elves-menu-popup 与 #model-settings 均不得触发恢复
    fakeDoc.emit("pointerdown", { target: makeFakeTarget([".elves-menu-popup"]), clientX: 10, clientY: 10 });
    fakeDoc.emit("pointerdown", { target: makeFakeTarget(["#model-settings"]), clientX: 12, clientY: 12 });
    assert.equal(restored, 0, "点击 #model-settings 或 .elves-menu-popup 严禁误收审批紧凑态");
    // 在 .messages-shell 按下拖选不得立即恢复
    fakeDoc.emit("pointerdown", { target: makeFakeTarget([".messages-shell"]), clientX: 20, clientY: 20 });
    assert.equal(restored, 0, "在 .messages-shell 正文区按下拖选不得立即展开卡片打断划词");
    fakeDoc.emit("click", { target: makeFakeTarget([".messages-shell"]), clientX: 120, clientY: 20 });
    assert.equal(restored, 0, "正文区拖选结束（非折叠选区且位移>6px）不得恢复卡片");
    // 点击真正外部区域立即恢复
    fakeDoc.emit("pointerdown", { target: makeFakeTarget([".sidebar"]), clientX: 5, clientY: 5 });
    assert.equal(restored, 1, "点击侧栏等真正外部区域须恢复审批展开态");
    detach();
  });

  // LP-0191（6072e9be6 scripts/quote-references.test.mjs:2441 C2-1380）
  test("LP-0191: 只读子智能体跨面板划词引用接通主会话编辑区，ConversationPane 透传手机全屏留页收集参数", async () => {
    const subagentSrc = await readWorkspaceFile("workspace", "reader", "SubagentSessionView.tsx");
    const rootSrc = await readWorkspaceFile("workspace", "WorkspaceRootApp.tsx");
    const paneSrc = await readWorkspaceFile("workspace", "conversation", "ConversationPane.tsx");

    assert.match(subagentSrc, /\bonQuoteMessage\??\s*:/, "SubagentSessionViewProps 必须声明 onQuoteMessage 回调");
    assert.match(subagentSrc, /onQuoteMessage=\{onQuoteMessage\}/, "SubagentSessionView 必须向 ConversationPane 透传 onQuoteMessage");
    assert.match(rootSrc, /<SubagentSessionView[\s\S]*?onQuoteMessage=/, "WorkspaceRootApp 渲染 SubagentSessionView 时必须传入主会话 onQuoteMessage");

    assert.match(paneSrc, /inMobileFullScreen=\{props\.inMobileFullScreen\}/, "ConversationPane 必须向 QuoteSelectionToolbar 透传 inMobileFullScreen");
    assert.match(
      paneSrc,
      /collectedQuoteCount=\{resolvePaneCollectedQuoteCount\(props\)\}/,
      "ConversationPane 必须向 QuoteSelectionToolbar 透传 collectedQuoteCount（经 resolvePaneCollectedQuoteCount 显式优先）",
    );
    assert.match(
      paneSrc,
      /onReturnToConversationFromMobileScreen=\{props\.onReturnToConversationFromMobileScreen\}/,
      "ConversationPane 必须向 QuoteSelectionToolbar 透传 onReturnToConversationFromMobileScreen",
    );

    const ssr = await getSsr();
    const { ConversationPane, dispatchQuoteSelectionInPane, resolvePaneCollectedQuoteCount } = await ssr.ssrLoadModule(
      "/src/workspace/conversation/ConversationPane.tsx",
    );
    assert.equal(resolvePaneCollectedQuoteCount({ collectedQuoteCount: 2, quotes: [{}] }), 2, "显式 collectedQuoteCount 必须原样透传");
    assert.equal(resolvePaneCollectedQuoteCount({ quotes: [{}], inlineQuotes: [{}] }), 2, "缺省 collectedQuoteCount 须汇总 quotes 与 inlineQuotes");
    const { createConversationPaneIdentity } = await ssr.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");
    const subPane = createConversationPaneIdentity({
      paneId: "subagent-pane-quote",
      paneKind: "subagent",
      threadId: "sa-1",
      capabilityOverrides: { readOnly: true },
    });
    assert.equal(subPane.capabilities.canQuote, true, "只读子智能体面板必须保持 canQuote=true");
    const subItems = [{ id: "m-1", role: "assistant", text: "子智能体可引用正文" }];
    const html = renderToStaticMarkup(
      React.createElement(ConversationPane, {
        pane: subPane,
        items: subItems,
        onQuoteMessage: () => {},
        inMobileFullScreen: true,
        collectedQuoteCount: 2,
        onReturnToConversationFromMobileScreen: () => {},
      }),
    );
    assert.ok(html.includes('data-pane-kind="subagent"'), "子智能体应经同文档 ConversationPane 渲染");
    assert.ok(html.includes('data-readonly="true"'), "子智能体应保持只读态");
    const routedQuotes = [];
    dispatchQuoteSelectionInPane({
      payload: { text: "子智能体可引用正文", messageId: "m-1", role: "assistant", inMobileFullScreen: false },
      visibleItems: subItems,
      threadId: "sa-1",
      hasActiveDock: false,
      dispatchDockEvent: () => {},
      onQuoteMessage: q => routedQuotes.push(q),
    });
    assert.equal(routedQuotes.length, 1, "只读子智能体划词必须经 dispatchQuoteSelectionInPane 路由至主会话 onQuoteMessage");
    assert.equal(routedQuotes[0].selectedText, "子智能体可引用正文");
    assert.equal(routedQuotes[0].sourceThreadId, "sa-1");
  });

  // LP-0551 & 用户要求（2026-12-22）：主会话、侧边会话与子智能体内容加载态统一对齐基线 history.js:809-832，不使用骨架屏
  test("LP-0551: 主会话、侧边会话与子智能体首读无缓存均渲染居中星轨彗星加载态，不使用骨架屏且不误显空态", async () => {
    const ssr = await getSsr();
    const helpersMod = await ssr.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
    const { createConversationPaneIdentity } = await ssr.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");

    assert.equal(helpersMod.ConversationSkeletonPlaceholder, undefined, "应移除已废弃的 ConversationSkeletonPlaceholder 骨架屏导出");
    assert.equal(typeof helpersMod.ConversationLoadingPlaceholder, "function", "必须导出 ConversationLoadingPlaceholder 统一加载占位");

    const assertBaselineSpinnerLoading = (html, label) => {
      assert.ok(html.includes('data-role="ui-state-stage"'), `${label}须使用 StateStage 4:6 居中布局`);
      assert.ok(html.includes("empty-conversation"), `${label}须渲染 .empty-conversation`);
      assert.ok(html.includes('role="status"'), `${label}须设 role='status'`);
      assert.ok(html.includes('class="spinner'), `${label}须含 .spinner 星轨彗星`);
      assert.ok(html.includes("正在加载最新消息…"), `${label}须展示「正在加载最新消息…」`);
      assert.equal(html.includes("conversation-pane-skeleton"), false, `${label}严禁渲染 .conversation-pane-skeleton 骨架屏`);
      assert.equal(html.includes("正在载入会话内容"), false, `${label}严禁保留旧骨架屏 aria-label`);
      assert.equal(html.includes("此会话暂无消息"), false, `${label}严禁误显“此会话暂无消息。”`);
      assert.equal(html.includes("子智能体暂无输出记录"), false, `${label}严禁误显“子智能体暂无输出记录。”`);
    };

    const loadingHtml = renderToStaticMarkup(React.createElement(helpersMod.ConversationLoadingPlaceholder));
    assertBaselineSpinnerLoading(loadingHtml, "ConversationLoadingPlaceholder");

    for (const [paneKind, paneId, threadId, label] of [
      ["main", "main-load", "t-loading", "主会话"],
      ["side", "side-load", "s-loading", "侧边会话"],
      ["subagent", "subagent-load", "sa-loading", "子智能体"],
    ]) {
      const pane = createConversationPaneIdentity({ paneId, paneKind, threadId });
      const htmlLoading = renderToStaticMarkup(
        React.createElement(helpersMod.ConversationDefaultEmptyState, {
          pane,
          creating: false,
          historyLoading: true,
        }),
      );
      assertBaselineSpinnerLoading(htmlLoading, `${label} historyLoading`);

      const htmlUninitialized = renderToStaticMarkup(
        React.createElement(helpersMod.ConversationDefaultEmptyState, {
          pane,
          creating: false,
          historyInitialized: false,
        }),
      );
      assertBaselineSpinnerLoading(htmlUninitialized, `${label} historyInitialized=false`);
    }

    const rootSrc = await readWorkspaceFile("workspace", "WorkspaceRootApp.tsx");
    const sideSrc = await readWorkspaceFile("workspace", "reader", "SideSessionView.tsx");
    const subagentSrc = await readWorkspaceFile("workspace", "reader", "SubagentSessionView.tsx");
    assert.match(rootSrc, /\bhistoryLoading\s*:/, "WorkspaceRootApp 须向主 ConversationPane 透传 historyLoading");
    assert.match(sideSrc, /\bhistoryLoading=/, "SideSessionView 须透传 historyLoading 以渲染统一加载态");
    assert.match(subagentSrc, /\bhistoryLoading=/, "SubagentSessionView 须透传 historyLoading 以渲染统一加载态");
  });

  // 用户要求（2026-12-23）：新建会话欢迎提示使用独立 NewChatWelcomeStage 锚定，且三个实例统一提示模板，不再为 Codex 保留独立文案
  test("新建会话欢迎提示仅在新建分支渲染 NewChatWelcomeStage 且三实例文案统一，其他空态与加载态维持原 StateStage", async () => {
    const ssr = await getSsr();
    const helpersMod = await ssr.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
    const { createConversationPaneIdentity } = await ssr.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");

    assert.equal(typeof helpersMod.NewChatWelcomeStage, "function", "必须导出 NewChatWelcomeStage 组件");

    for (const [backend, label] of [
      ["codex", "Codex"],
      ["claude", "Claude"],
      ["antigravity", "Antigravity"],
    ]) {
      const pane = createConversationPaneIdentity({ paneId: `main-new-${backend}`, paneKind: "main", backend, threadId: null });
      const html = renderToStaticMarkup(React.createElement(helpersMod.ConversationDefaultEmptyState, { pane, creating: true }));
      assert.ok(html.includes('data-role="new-chat-welcome-stage"'), `${backend} 新建会话须渲染 new-chat-welcome-stage`);
      assert.ok(html.includes('data-role="ui-state-stage"'), `${backend} 新建会话须保留 ui-state-stage 选择器兼容`);
      assert.ok(html.includes("new-chat-welcome-stage-spacer"), `${backend} 新建会话须渲染固定顶边锚定占位槽`);
      assert.ok(html.includes('class="welcome'), `${backend} 新建会话须保留 .welcome 选择器兼容`);
      assert.ok(html.includes(`开始 ${label} 会话`), `${backend} 新建会话须渲染统一标题：开始 ${label} 会话`);
      assert.ok(html.includes("选择项目，输入消息开始工作。"), `${backend} 新建会话须渲染统一引导语`);
      assert.ok(html.includes(`消息、工具和上下文由所选 ${label} 实例处理。`), `${backend} 新建会话须渲染统一说明文案`);
      assert.equal(html.includes("继续本机的工作"), false, `${backend} 不得保留旧 Codex 独立标题`);
      assert.equal(html.includes("Codex 桌面共享"), false, `${backend} 不得保留旧 Codex 独立说明`);
      assert.equal(html.includes("经官方 ACP 协议"), false, `${backend} 不得保留额外协议差异说明`);
    }

    const existingPane = createConversationPaneIdentity({ paneId: "main-existing", paneKind: "main", threadId: "t-existing" });
    const existingHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, { pane: existingPane, creating: false, historyInitialized: true }),
    );
    assert.equal(existingHtml.includes('data-role="new-chat-welcome-stage"'), false, "已有空会话不得使用 new-chat-welcome-stage");
    assert.ok(existingHtml.includes("此会话暂无消息。"));

    const loadingHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, { pane: existingPane, creating: false, historyLoading: true }),
    );
    assert.equal(loadingHtml.includes('data-role="new-chat-welcome-stage"'), false, "加载态不得使用 new-chat-welcome-stage");
  });

  // LP-0552（6072e9be6 assets/harness/features/conversation/conversation-pane.js:924-938,1138-1176,1325-1384）
  test("LP-0552: 虚拟轮次拖扫不触远端补载、syncTabState 真实运行态与命名/关闭签名、missing_error 重新检查与同步中标题", async () => {
    const ssr = await getSsr();
    const helpersMod = await ssr.ssrLoadModule("/src/workspace/conversation/ConversationPaneHelpers.tsx");
    const sideMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionView.tsx");
    const { createConversationPaneIdentity } = await ssr.ssrLoadModule("/src/workspace/conversation/conversationCoreModel.ts");

    // 1) 导航栏拖扫命中本地已加载但 DOM 被虚拟卸载的轮次：估算偏移滚动，严禁触发远端补载
    assert.equal(typeof helpersMod.scrollTranscriptToVirtualTurn, "function", "必须导出 scrollTranscriptToVirtualTurn 处理虚拟轮次拖扫");
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `msg-${i}`,
      turnId: `turn-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `消息 ${i}`,
    }));
    const fakeScroller = { scrollTop: 0, scrollHeight: 4000, clientHeight: 500 };
    let detached = 0;
    let progNav = 0;
    const resLoaded = helpersMod.scrollTranscriptToVirtualTurn({
      turnId: "turn-10",
      items,
      scroller: fakeScroller,
      findRenderedTurnNode: () => null,
      onDetachAutoFollow: () => {
        detached += 1;
      },
      onBeginProgrammaticNav: () => {
        progNav += 1;
      },
    });
    assert.equal(resLoaded, true, "本地已加载但虚拟卸载的轮次拖扫必须估算偏移滚动成功");
    assert.ok(fakeScroller.scrollTop > 0, "估算偏移必须实际更新 scrollTop");
    assert.equal(detached, 1, "拖扫跳转前须先解除自动贴底跟随");
    assert.equal(progNav, 1, "拖扫跳转须开启编程式导航保护");

    const resUnloaded = helpersMod.scrollTranscriptToVirtualTurn({
      turnId: "turn-remote-only",
      items,
      scroller: fakeScroller,
      findRenderedTurnNode: () => null,
    });
    assert.equal(resUnloaded, false, "未在本地加载的轮次拖扫必须返回 false 且不触发远程补载");

    // 2) syncTabState：仅基于原生状态与等待判断计算 running，且 title/closed 纳入去重签名不被丢弃
    assert.equal(typeof sideMod.buildSideTabStateSyncPayload, "function", "SideSessionView 须导出 buildSideTabStateSyncPayload");
    const waitingState = sideMod.buildSideTabStateSyncPayload({
      threadId: "s-1",
      rawThread: {
        id: "s-1",
        title: "旧标题",
        status: { type: "active", activeFlags: ["waitingOnApproval"] },
        requests: [{ method: "item/commandExecution/requestApproval" }],
      },
      tabTitle: "旧标题",
      paneOnline: true,
      missing: false,
      externalWriter: false,
    });
    assert.equal(waitingState.patch.running, false, "等待审批态不得显示为 running=true");
    assert.equal(waitingState.patch.displayStatus?.state, "approval");

    const activeState = sideMod.buildSideTabStateSyncPayload({
      threadId: "s-1",
      rawThread: { id: "s-1", title: "旧标题", status: { type: "active" } },
      tabTitle: "旧标题",
      paneOnline: true,
      missing: false,
      externalWriter: false,
    });
    assert.equal(activeState.patch.running, true, "在线原生 active 且无等待时 running=true");

    const renamedState = sideMod.buildSideTabStateSyncPayload({
      threadId: "s-1",
      rawThread: { id: "s-1", title: "新命名标题", status: { type: "active" } },
      tabTitle: "旧标题",
      paneOnline: true,
      missing: false,
      externalWriter: false,
    });
    assert.notEqual(renamedState.signature, activeState.signature, "仅标题变化时去重签名必须变化，不能被丢弃");

    const closedState = sideMod.buildSideTabStateSyncPayload({
      threadId: "s-1",
      rawThread: { id: "s-1", title: "新命名标题", status: { type: "active" }, sideThreadClosed: true },
      tabTitle: "旧标题",
      paneOnline: true,
      missing: false,
      externalWriter: false,
    });
    assert.equal(closedState.patch.running, false, "确认关闭后 running 必须为 false");
    assert.equal(closedState.patch.closed, true);
    assert.notEqual(closedState.signature, renamedState.signature, "确认关闭变化必须使去重签名变化");

    const passiveWakeupSideState = sideMod.buildSideTabStateSyncPayload({
      threadId: "s-passive",
      rawThread: {
        id: "s-passive",
        title: "侧边被动唤醒",
        status: { type: "idle" },
        hasUnreadTurn: true,
        priority: { status: { type: "idle" }, active: false, attentionState: "unread" },
        displayStatus: { state: "unread", label: "未读" },
      },
      liveStatus: { type: "active" },
      isRunning: true,
      tabTitle: "侧边被动唤醒",
      paneOnline: true,
      missing: false,
      externalWriter: false,
    });
    assert.equal(passiveWakeupSideState.patch.running, true, "实时 liveStatus=active 时侧边标签必须同步为 running=true");
    assert.equal(passiveWakeupSideState.patch.unread, false, "执行中侧边标签不得同时残留未读蓝点");
    assert.equal(passiveWakeupSideState.patch.hasUnreadTurn, false);
    assert.equal(passiveWakeupSideState.patch.displayStatus?.state, "active", "执行中侧边展示态必须切换为 active 而非 unread");

    // 3) missing_error 占位 + “重新检查”（含离线保护与失败保护）
    const subPane = createConversationPaneIdentity({ paneId: "sub-m", paneKind: "subagent", threadId: "sa-missing" });
    const sidePane = createConversationPaneIdentity({ paneId: "side-m", paneKind: "side", threadId: "side-missing" });
    const subMissingHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, {
        pane: subPane,
        creating: false,
        missingThreadError: "",
        onRecheckMissingThread: () => {},
      }),
    );
    assert.ok(subMissingHtml.includes("子智能体记录不可用"));
    assert.ok(subMissingHtml.includes("原生会话已关闭、过期或无法找到，当前标签不会影响主会话。"));
    assert.ok(subMissingHtml.includes("重新检查"));

    const sideMissingHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, {
        pane: sidePane,
        creating: false,
        missingThreadError: "",
        onRecheckMissingThread: () => {},
      }),
    );
    assert.ok(sideMissingHtml.includes("侧边会话已关闭或不存在"));
    assert.ok(sideMissingHtml.includes("重新检查"));

    const checkingHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, {
        pane: sidePane,
        creating: false,
        missingThreadError: "已缺失",
        missingThreadChecking: true,
        onRecheckMissingThread: () => {},
      }),
    );
    assert.ok(checkingHtml.includes('data-role="ui-state-stage"'), "missing 重新检查中须使用 StateStage 4:6 居中布局");
    assert.ok(checkingHtml.includes("empty-conversation"), "missing 重新检查中须渲染 .empty-conversation");
    assert.ok(checkingHtml.includes('class="spinner'), "missing 重新检查中须渲染星轨彗星 Spinner");
    assert.ok(checkingHtml.includes("正在加载最新消息…"), "missing 重新检查中须展示「正在加载最新消息…」");
    assert.equal(checkingHtml.includes("conversation-pane-skeleton"), false, "missing 重新检查中不得渲染骨架屏");
    assert.equal(checkingHtml.includes("conversation-missing-error"), false, "missing 重新检查中不得同时显示错误文案");

    assert.equal(typeof helpersMod.executeMissingThreadRecheck, "function", "必须导出 executeMissingThreadRecheck 状态机");
    const offlineStates = [];
    await helpersMod.executeMissingThreadRecheck({
      checking: false,
      paneOnline: false,
      reloadThread: async () => {
        throw new Error("should not call");
      },
      onStateChange: st => offlineStates.push(st),
    });
    assert.equal(offlineStates.at(-1)?.missing, true, "离线点击重新检查必须保持 missing 保护");
    assert.equal(offlineStates.at(-1)?.reason, "当前已离线，请待连接恢复后再重新检查。");

    const failedStates = [];
    await helpersMod.executeMissingThreadRecheck({
      checking: false,
      paneOnline: true,
      reloadThread: async () => {
        throw new Error("");
      },
      onStateChange: st => failedStates.push(st),
    });
    assert.equal(failedStates[0]?.checking, true);
    assert.equal(failedStates[0]?.missing, true, "重新检查期间不得擦除 missing 保护");
    assert.equal(failedStates.at(-1)?.missing, true, "重新检查失败后必须保持 missing 保护");
    assert.equal(failedStates.at(-1)?.reason, "重新检查会话失败，请稍后重试。");

    // 4) history_error 区分 SESSION_STORE_SYNCING_ERROR_CODE 标题
    const syncingHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, {
        pane: sidePane,
        creating: false,
        historyError: "会话记录正在同步中，请稍后重试",
        historyErrorCode: "sessionStoreSyncing",
        onRetryHistory: () => {},
      }),
    );
    assert.ok(syncingHtml.includes("会话记录同步中"), "同步中错误码须显示标题“会话记录同步中”");
    assert.ok(syncingHtml.includes("重试"));

    const genericErrHtml = renderToStaticMarkup(
      React.createElement(helpersMod.ConversationDefaultEmptyState, {
        pane: sidePane,
        creating: false,
        historyError: "网络超时",
        historyErrorCode: "",
        onRetryHistory: () => {},
      }),
    );
    assert.ok(genericErrHtml.includes("最新消息加载失败"), "普通历史错误须显示标题“最新消息加载失败”");
    assert.ok(genericErrHtml.includes("重试"));

    // 5) 持久侧边（ephemeral: false）遇 410 不得被误判为临时侧边 SIDE_EXPIRED，须抛出供 missing_error 占位；遇 503 sessionStoreSyncing 须透传至 SideSessionView
    const convMod = await ssr.ssrLoadModule("/src/workspace/runtime/conversationController.ts");
    const liveMod = await ssr.ssrLoadModule("/src/stores/threadLiveStore.ts");
    const receiptMod = await ssr.ssrLoadModule("/src/stores/receiptStore.ts");
    const sessionMod = await ssr.ssrLoadModule("/src/stores/sessionStore.ts");
    const sideCtrl410 = convMod.createConversationController({
      transport: {
        requestJson: async () => {
          throw Object.assign(new Error("thread not loaded: side-miss-552"), { code: 410, errorCode: "threadNotFound" });
        },
        getAuthScope: () => "scope-552",
      },
      liveStore: liveMod.createThreadLiveStore(),
      receiptStore: receiptMod.createReceiptStore(),
      sessionStore: sessionMod.useSessionStore,
      paneKind: "side",
      paneId: "side-552-410",
      initialThreadId: "side-miss-552",
      ephemeral: false,
    });
    try {
      await assert.rejects(
        () => sideCtrl410.reloadThread("side-miss-552"),
        err => err?.code === 410,
        "持久侧边（ephemeral:false）遇 410 必须抛出缺失异常供 missing_error 占位展示「重新检查」，绝不得误走 SIDE_EXPIRED 返回 expired:true",
      );
    } finally {
      sideCtrl410.dispose();
    }
    const sideViewSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8");
    const sidePartsSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewParts.tsx"), "utf8");
    assert.match(sideViewSrc, /ephemeral\s*:\s*isEphemeral/, "SideSessionView 创建 sideController 必须传入 ephemeral: isEphemeral");
    assert.match(sidePartsSrc, /session_store_syncing/, "useSideThreadLoader 必须消费 reloadThread 返回的 session_store_syncing 并更新 errorCode");
  });
});

// =========================================================================
// LPK-reader-p1-07 功能逻辑对齐回归测试（LP-0283 / LP-0284 / LP-0285）
// =========================================================================
describe("LPK-reader-p1-07: 任务身份守卫、标签右键菜单、并发无差异变更、子智能体挂起与移动端退场重进", () => {
  const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
  after(closeSsr);

  function createDeferredControllerChangesHarness(options = {}) {
    const revA = options.revision ?? "a".repeat(64);
    let defaultFiles = options.defaultFiles ?? [];
    let currentRevision = revA;
    let ignoreAbort = options.ignoreAbort === true;
    let diffStatus = options.diffStatus ?? 200;
    const deferredLists = [];
    const listRequestBodies = [];
    const changeRequests = [];
    const actions = [];
    const store = createReaderStore({ storage: null });
    const controller = readerControllerMod.createReaderController({
      readerStore: store,
      transport: {
        request: async (apiPath, reqOpts = {}) => {
          const body = reqOpts.body ?? {};
          const signal = reqOpts.signal;
          if (apiPath === "/api/workspace/changes") {
            listRequestBodies.push({ ...body });
            return new Promise((resolve, reject) => {
              let settled = false;
              const entry = {
                body: { ...body },
                signal,
                resolve(files = defaultFiles, revision = currentRevision) {
                  if (settled) return;
                  settled = true;
                  resolve({ ok: true, root: "/repo", revision, truncated: false, files });
                },
                reject(err) {
                  if (settled) return;
                  settled = true;
                  reject(err);
                },
              };
              deferredLists.push(entry);
              if (!ignoreAbort && signal) {
                const onAbort = () => {
                  if (settled) return;
                  settled = true;
                  reject(new DOMException("aborted", "AbortError"));
                };
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });
              }
            });
          }
          if (apiPath === "/api/workspace/change") {
            changeRequests.push({ ...body });
            if (diffStatus !== 200) {
              const err = new Error("当前范围已无差异。");
              err.status = diffStatus;
              err.code = diffStatus;
              throw err;
            }
            return {
              ok: true,
              root: "/repo",
              revision: currentRevision,
              path: body.path,
              section: body.section || "unstaged",
              repository: body.repository || "",
              diff: `@@ -1,1 +1,1 @@\n-old\n+const loaded = "${body.path}";`,
              patch: `@@ -1,1 +1,1 @@\n-old\n+const loaded = "${body.path}";`,
            };
          }
          if (apiPath === "/api/read/backgroundTaskDetail") {
            if (typeof options.taskDetailResponder === "function") {
              return options.taskDetailResponder(body, signal);
            }
            return {
              ok: true,
              threadId: body.threadId,
              taskId: body.taskId,
              task: { id: body.taskId, name: "sleep 10", status: "running", canStop: true, token: "tok-1", output: "running..." },
            };
          }
          return { ok: true };
        },
        action: async (name, payload, opts) => {
          actions.push({ name, payload, opts });
          return { ok: true, status: "requested", ...payload };
        },
      },
    });
    return {
      store,
      controller,
      deferredLists,
      listRequestBodies,
      changeRequests,
      actions,
      setDefaultFiles(next) {
        defaultFiles = next;
      },
      setRevision(next) {
        currentRevision = next;
      },
      setIgnoreAbort(next) {
        ignoreAbort = Boolean(next);
      },
      setDiffStatus(next) {
        diffStatus = next;
      },
    };
  }

  // 旧用例：
  // - scripts/workspace-tabs.test.mjs:3104::任务详情读取身份错配时禁用停止，未通知刷新前更换会话身份也不能派发
  // - scripts/workspace-tabs.test.mjs:3291::隐藏创建等待面板保留原操作，迟到会话标签可在隐藏状态接替
  // - scripts/workspace-tabs.test.mjs:3390::侧边文件回调拒绝非激活标签、后台主会话及授权失效后的请求
  // - scripts/workspace-tabs.test.mjs:3571::标签页去除 hover 底色高亮，并支持右键菜单关闭其他、左侧、右侧和全部标签页
  test("LP-0283: 任务详情身份错配禁停、隐藏等待面板静默接替、侧边文件回调守卫与标签右键菜单切签自动关闭及防过期反杀", async () => {
    const ssr = await getSsr();
    const extViewsMod = await ssr.ssrLoadModule("/src/workspace/reader/ReaderExtensionViews.tsx");
    const tabBarMod = await ssr.ssrLoadModule("/src/workspace/reader/ReaderTabBar.tsx");
    const sidePresenceMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sidePresenceManager.ts");

    // 1) C2-1488: 任务详情读取身份错配（raw.taskId !== taskId）时禁用/隐藏停止按钮、显示含「身份」提示，且未通知刷新前更换会话身份绝不派发停止请求
    let detailResponse = createRunningTaskDetailFixture();
    const h = createDeferredControllerChangesHarness({
      taskDetailResponder: () => detailResponse,
    });
    h.store.getState().setActiveSessionScope("thread:thread-a");
    const openedTask = h.store.getState().openTab(
      {
        kind: "task",
        taskId: "task-1",
        title: "任务详情",
        taskDetailData: detailResponse.task,
        loadState: "ready",
      },
      "thread:thread-a",
    );
    assert.ok(openedTask);

    // 模拟读取返回 taskId 错配（raw.task.id 仍为 task-1，但外层 taskId 为 wrong-task，原样对齐旧用例 :3107）
    detailResponse = { ...detailResponse, taskId: "wrong-task" };
    await assert.rejects(
      () => h.controller.readTaskDetail("thread-a", "task-1", new AbortController().signal),
      /身份/,
      "readTaskDetail 收到 taskId 错配响应时必须抛出含「身份」的错误",
    );

    // 刷新路径收到身份错配后，store 须将运行中任务降级为 unknown + canStop=false + reason 含「身份」
    h.store.getState().updateTab(openedTask.tab.id, { loadState: "error", errorMessage: "后台任务响应身份或内容无效" }, "thread:thread-a");
    const degradedTab = h.store.getState().sessions["thread:thread-a"].tabs.find(t => t.id === openedTask.tab.id);
    assert.equal(degradedTab.taskDetailData.status, "unknown", "身份错配后运行中任务状态须降级为 unknown");
    assert.equal(degradedTab.taskDetailData.canStop, false, "身份错配后必须禁用停止入口");
    assert.match(String(degradedTab.taskDetailData.reason || ""), /身份/, "身份错配后须在任务详情提示包含「身份」");

    const degradedHtml = renderToStaticMarkup(
      React.createElement(extViewsMod.TaskDetailView, {
        tab: degradedTab,
        connected: true,
        readOnly: false,
        onStopTask: () => {},
      }),
    );
    assert.equal(degradedHtml.includes("停止任务"), false, "身份错配后 TaskDetailView 必须隐藏停止按钮");
    assert.match(degradedHtml, /身份/, "身份错配后 TaskDetailView 提示栏必须显示含「身份」的说明");

    // 恢复正常响应后，在未通知刷新前切换会话身份（cacheScope 或 activeScopeKey），点击停止绝不派发 stopBackgroundTask
    detailResponse = createRunningTaskDetailFixture();
    const refreshedTask = await h.controller.readTaskDetail("thread-a", "task-1", new AbortController().signal);
    h.store.getState().updateTab(openedTask.tab.id, { loadState: "ready", errorMessage: null, taskDetailData: refreshedTask }, "thread:thread-a");

    let currentCacheScope = "scope-a";
    currentCacheScope = "scope-other";
    const blockedByCacheScope = await h.controller.stopBackgroundTask("thread-a", "task-1", {
      token: "tok-a",
      expectedScopeKey: "thread:thread-a",
      expectedAuthEpoch: h.store.getState().authEpoch,
      expectedCacheScope: "scope-a",
      getCurrentCacheScope: () => currentCacheScope,
    });
    assert.equal(blockedByCacheScope.ok, false, "未通知刷新前更换 cacheScope 必须拦截停止请求");
    assert.equal(h.actions.length, 0, "身份变更后绝不得派发 stopBackgroundTask");

    // 切换主会话 scopeKey 后也绝不派发旧会话任务的停止请求
    h.store.getState().setActiveSessionScope("thread:thread-other");
    const blockedByScope = await h.controller.stopBackgroundTask("thread-a", "task-1", { token: "tok-a" });
    assert.equal(blockedByScope.ok, false, "主会话切换后不得派发旧会话任务的停止请求");
    assert.equal(h.actions.length, 0);

    // 验证导出给 WorkspaceReader 的停止守卫函数
    assert.equal(typeof readerStoreMod.guardTaskDetailStopDispatch, "function", "readerStore 须导出 guardTaskDetailStopDispatch");
    assert.equal(
      readerStoreMod.guardTaskDetailStopDispatch(h.store.getState(), {
        ownerScopeKey: "thread:thread-a",
        tabId: openedTask.tab.id,
        expectedAuthEpoch: h.store.getState().authEpoch,
      }),
      false,
      "当前活动作用域已切换时停止守卫必须拒绝",
    );
    h.controller.dispose();

    // 2) C2-1492: 隐藏创建等待面板保留等待标签、不触发关闭回调，迟到侧边会话可在隐藏态接替，重新展开即可见
    const waitStore = createReaderStore({ storage: null });
    waitStore.getState().setActiveSessionScope("thread:thread-a");
    const closedEvents = [];
    let prevWaitTabs = [];
    const unsubscribeWaitStore = waitStore.subscribe(state => {
      const nextTabs = state.sessions["thread:thread-a"]?.tabs ?? [];
      const nextIds = new Set(nextTabs.map(t => t.id));
      for (const prevTab of prevWaitTabs) {
        if (!nextIds.has(prevTab.id)) closedEvents.push(prevTab.id);
      }
      prevWaitTabs = nextTabs;
    });
    try {
      const waitTab = waitStore.getState().openTab({ kind: "side-creation", requestId: "request-a" }, "thread:thread-a");
      assert.ok(waitTab);
      waitStore.getState().setPanelOpen(false, "thread:thread-a");
      assert.equal(waitStore.getState().sessions["thread:thread-a"].open, false, "隐藏后等待面板不可见");
      assert.equal(waitStore.getState().sessions["thread:thread-a"].tabs.length, 1, "隐藏后须保留等待标签");
      assert.equal(closedEvents.length, 0, "隐藏不能当成用户关闭等待标签");
      const replacedSide = waitStore.getState().openTab({ kind: "side", threadId: "side-a", title: "侧边 A", replaceTabId: waitTab.tab.id }, "thread:thread-a");
      assert.ok(replacedSide);
      assert.equal(waitStore.getState().sessions["thread:thread-a"].open, false, "隐藏态接替后须保持面板隐藏不弹出");
      assert.equal(waitStore.getState().sessions["thread:thread-a"].tabs.length, 1, "接替后只保留 1 个侧边会话标签");
      assert.equal(waitStore.getState().sessions["thread:thread-a"].tabs[0].kind, "side");
      waitStore.getState().setPanelOpen(true, "thread:thread-a");
      assert.equal(waitStore.getState().sessions["thread:thread-a"].open, true, "重新展开即可见接替后的侧边会话");
      assert.equal(waitStore.getState().sessions["thread:thread-a"].activeTabId, replacedSide.tab.id);
      // 反证探针有效：显式关闭标签时订阅器必须捕获到被移除的标签 ID
      closedEvents.length = 0;
      waitStore.getState().closeTab(replacedSide.tab.id, "thread:thread-a");
      assert.deepEqual(closedEvents, [replacedSide.tab.id], "显式 closeTab 时关闭监听必须真实捕获移除事件");
    } finally {
      unsubscribeWaitStore();
    }

    // 3) C2-1496: 侧边文件回调拒绝非激活标签、后台主会话及授权失效后的请求
    const guardStore = createReaderStore({ storage: null });
    guardStore.getState().setActiveSessionScope("thread:thread-a");
    const sideA = guardStore.getState().openTab({ kind: "side", threadId: "side-a", title: "侧边 A" }, "thread:thread-a");
    const sideAEpoch = guardStore.getState().authEpoch;
    guardStore.getState().openTab({ kind: "side", threadId: "side-b", title: "侧边 B" }, "thread:thread-a");
    assert.equal(
      sidePresenceMod.canSessionSlotOpenFile(guardStore.getState(), { ownerScopeKey: "thread:thread-a", tabId: sideA.tab.id, expectedAuthEpoch: sideAEpoch }),
      false,
      "未选中的侧边标签不能打开文件",
    );
    guardStore.getState().selectTab(sideA.tab.id, "thread:thread-a");
    guardStore.getState().setActiveSessionScope("thread:thread-b");
    assert.equal(
      sidePresenceMod.canSessionSlotOpenFile(guardStore.getState(), { ownerScopeKey: "thread:thread-a", tabId: sideA.tab.id, expectedAuthEpoch: sideAEpoch }),
      false,
      "后台主会话不能在当前会话打开文件",
    );
    guardStore.getState().setActiveSessionScope("thread:thread-a");
    guardStore.getState().resetForAuthChange();
    assert.equal(
      sidePresenceMod.canSessionSlotOpenFile(guardStore.getState(), { ownerScopeKey: "thread:thread-a", tabId: sideA.tab.id, expectedAuthEpoch: sideAEpoch }),
      false,
      "授权改变后即使布局尚未刷新也拒绝旧请求",
    );

    // 4) C2-1500: 标签页右键菜单切标签/隐藏自动关闭，且切会话后迟到的旧菜单回调不得关闭标签
    assert.equal(typeof tabBarMod.shouldAcceptTabMenuAction, "function", "ReaderTabBar 须导出 shouldAcceptTabMenuAction 守卫切会话过期菜单动作");
    assert.equal(tabBarMod.shouldAcceptTabMenuAction("thread:thread-a", "thread:thread-a", true), true);
    assert.equal(tabBarMod.shouldAcceptTabMenuAction("thread:thread-a", "thread:thread-other", true), false, "切会话后旧会话菜单回调必须拒绝");
    assert.equal(tabBarMod.shouldAcceptTabMenuAction("thread:thread-a", "thread:thread-a", false), false, "隐藏面板后旧菜单回调必须拒绝");
    const tabBarSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "reader", "ReaderTabBar.tsx"), "utf8");
    assert.match(
      tabBarSrc,
      /\[scopeKey,\s*activeTabId,\s*panelOpen\]/,
      "ReaderTabBar 自动关闭右键菜单的 useEffect 必须监听 scopeKey、activeTabId 与 panelOpen",
    );
  });

  // 旧用例：
  // - scripts/workspace-tabs.test.mjs:9708::[Fix-2 / P1-6 & P2-3 回归] 桌面端并发双击同一变更文件不销毁标签且保留骨架，移动端切上下文与切任务/子智能体后迟到 openChange 不误关新页
  // - scripts/workspace-tabs.test.mjs:9843::[Fix2-2 / P1-3] 桌面端并发双击「已无差异」新变更文件自动关闭临时标签不残留空标签，已确认命中的标签后续无差异不误关
  // - scripts/workspace-tabs.test.mjs:6104,6336,6756,6895::subagent-views 手机整页遮挡拦截、挂起多级返回、删除父会话清理与 session-menu keepPendingSubagents 保活
  test("LP-0284: 并发双击变更不反杀与临时无差异标签自动关闭、移动端切页防反杀、手机子智能体挂起多级返回/遮挡拦截与 SideSessionMenu pending 保活", async () => {
    const ssr = await getSsr();
    const sideMenuMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionMenu.tsx");
    const mobileScreenMod = await ssr.ssrLoadModule(path.join(UI_SRC_ROOT, "primitives", "MobileScreen.tsx"));

    // 1) C2-1529 & C2-1530: 桌面并发双击同文件保留骨架不反杀；并发双击「已无差异」新变更（含列表无差异与详情 409 无差异）自动关临时标签，已确认既有标签不误关
    const d = createDeferredControllerChangesHarness({
      defaultFiles: [{ path: "src/double-click.js", section: "unstaged", status: "M" }],
      ignoreAbort: false,
    });
    d.store.getState().setActiveSessionScope("thread:desk-1");

    // 1a) 并发双击同一文件（AbortError 路径）
    const p1 = d.controller.openChange({ scopeKey: "thread:desk-1", threadId: "desk-1" }, { path: "src/double-click.js", section: "unstaged" });
    assert.equal(d.deferredLists.length, 1);
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 1);

    const p2 = d.controller.openChange({ scopeKey: "thread:desk-1", threadId: "desk-1" }, { path: "src/double-click.js", section: "unstaged" });
    assert.equal(d.deferredLists.length, 2);
    assert.equal(d.deferredLists[0].signal.aborted, true, "第二次双击同文件时应中止前一次列表请求");
    assert.equal(await p1, false, "被新点击取代的旧 openChange 须返回 false");
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 1, "旧请求返回 false 不得反杀关闭请求 2 正在加载的标签");
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs[0].loadState, "loading", "旧请求过期不得清空请求 2 加载骨架");

    d.deferredLists[1].resolve();
    assert.equal(await p2, true, "请求 2 须成功加载并返回 true");
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs[0].loadState, "ready");

    // 1b) 并发双击「已无差异」新文件自动关闭临时标签（列表空）+ 阶段 2 详情 409 无差异同样关闭临时标签
    const g1 = d.controller.openChange({ scopeKey: "thread:desk-1", threadId: "desk-1" }, { path: "src/gone.js", section: "unstaged" });
    const g2 = d.controller.openChange({ scopeKey: "thread:desk-1", threadId: "desk-1" }, { path: "src/gone.js", section: "unstaged" });
    assert.equal(await g1, false);
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 2);
    d.deferredLists[3].resolve([]);
    assert.equal(await g2, false);
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 1, "并发双击已无差异新变更文件后必须自动关闭临时标签不残留空标签");

    // 阶段 2 loadDiff 返回 409 无差异时，首次临时标签也必须自动关闭不残留错误空标签
    d.setDiffStatus(409);
    const g409 = d.controller.openChange({ scopeKey: "thread:desk-1", threadId: "desk-1" }, { path: "src/gone-409.js", section: "unstaged" });
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 2);
    d.deferredLists[4].resolve([{ path: "src/gone-409.js", section: "unstaged", status: "M" }]);
    assert.equal(await g409, false);
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 1, "首次临时变更标签在阶段 2 详情 409 无差异时也须自动关闭");

    // 1c) 已确认命中过真实差异的既有标签（src/double-click.js），后续无差异时不得误关
    d.setDiffStatus(200);
    const reopenClean = d.controller.openChange({ scopeKey: "thread:desk-1", threadId: "desk-1" }, { path: "src/double-click.js", section: "unstaged" });
    d.deferredLists[5].resolve([]);
    assert.equal(await reopenClean, false);
    assert.equal(d.store.getState().sessions["thread:desk-1"].tabs.length, 1, "已确认存在过的既有变更标签在后续无差异时不得被误关");
    d.controller.dispose();

    // 2) C2-1529 移动端部分：切主会话上下文 / 切后台任务 / 切子智能体自动推进 mobileOpenChangeEpoch，迟到 openChange 绝不误关新页
    const m = createDeferredControllerChangesHarness({ ignoreAbort: true });
    m.store.getState().setActiveSessionScope("thread:ctx-1");
    const staleCtxOpen = m.controller.openChange(
      { scopeKey: "thread:ctx-1", threadId: "ctx-1" },
      { path: "src/ctx-old.js", section: "unstaged" },
      { singleInstance: true },
    );
    const epochBeforeCtxSwitch = m.controller.mobileOverlay.getOpenChangeEpoch();
    m.store.getState().setActiveSessionScope("thread:ctx-2");
    assert.ok(m.controller.mobileOverlay.getOpenChangeEpoch() > epochBeforeCtxSwitch, "切主会话上下文必须自动推进 mobileOpenChangeEpoch");
    m.store.getState().openTab({ kind: "files" }, "thread:ctx-2");
    m.deferredLists[0].resolve([]);
    assert.equal(await staleCtxOpen, false);
    assert.equal(m.store.getState().sessions["thread:ctx-2"].open, true, "旧上下文迟到 openChange 返回 false 绝不能关闭新上下文文件页");

    // 切到后台任务页与子智能体页同样自动推进 mobileOpenChangeEpoch
    const staleTaskOpen = m.controller.openChange(
      { scopeKey: "thread:ctx-2", threadId: "ctx-2" },
      { path: "src/before-task.js", section: "unstaged" },
      { singleInstance: true },
    );
    const epochBeforeTask = m.controller.mobileOverlay.getOpenChangeEpoch();
    m.store.getState().openTab({ kind: "task", taskId: "task-m-1", title: "任务详情" }, "thread:ctx-2");
    assert.ok(m.controller.mobileOverlay.getOpenChangeEpoch() > epochBeforeTask, "移动端切到后台任务页须推进 mobileOpenChangeEpoch");
    m.deferredLists[1].resolve([]);
    assert.equal(await staleTaskOpen, false);
    assert.equal(m.store.getState().sessions["thread:ctx-2"].open, true, "迟到 openChange 不得误关后台任务页");

    const staleSubOpen = m.controller.openChange(
      { scopeKey: "thread:ctx-2", threadId: "ctx-2" },
      { path: "src/before-sub.js", section: "unstaged" },
      { singleInstance: true },
    );
    const epochBeforeSub = m.controller.mobileOverlay.getOpenChangeEpoch();
    m.store.getState().openTab({ kind: "subagents" }, "thread:ctx-2");
    assert.ok(m.controller.mobileOverlay.getOpenChangeEpoch() > epochBeforeSub, "移动端切到子智能体页须推进 mobileOpenChangeEpoch");
    m.deferredLists[2].resolve([]);
    assert.equal(await staleSubOpen, false);
    assert.equal(m.store.getState().sessions["thread:ctx-2"].open, true, "迟到 openChange 不得误关子智能体页");
    m.controller.dispose();

    // 3) C2-1511 / C2-1512: 手机端子智能体详情内开文件保留逐级挂起返回栈（file -> subagent -> subagents），删除父会话清理挂起页
    assert.equal(typeof readerStoreMod.resolveMobileReaderParentTab, "function", "readerStore 须导出 resolveMobileReaderParentTab");
    const subStore = createReaderStore({ storage: null });
    subStore.getState().setActiveSessionScope("thread:parent-del");
    const tList = subStore.getState().openTab({ kind: "subagents" }, "thread:parent-del");
    const tSub = subStore.getState().openTab({ kind: "subagent", threadId: "sa-del-1", title: "子代理" }, "thread:parent-del");
    const tFile = subStore.getState().openTab({ kind: "file", path: "src/from-sub.ts", sourceThreadId: "sa-del-1" }, "thread:parent-del");
    const tabsNow = subStore.getState().sessions["thread:parent-del"].tabs;
    assert.equal(
      readerStoreMod.resolveMobileReaderParentTab(true, tFile.tab, tabsNow)?.id,
      tSub.tab.id,
      "手机端子智能体详情内打开文件时父层应回溯到来源 subagent 详情而非丢弃挂起栈",
    );
    assert.equal(
      readerStoreMod.resolveMobileReaderParentTab(true, tSub.tab, tabsNow)?.id,
      tList.tab.id,
      "手机端 subagent 详情的父层应回溯到挂起的 subagents 列表",
    );
    subStore.getState().disposeSession("thread:parent-del");
    assert.equal(subStore.getState().sessions["thread:parent-del"], undefined, "删除父会话须立即销毁挂起的子智能体整页栈");

    // 4) C2-1511: MobileScreen 遮挡检测拦截上层可见工具屏与 workspace.inert，忽略隐藏于 .workspace-reader-view 的桌面标签及 .subagents-mobile-suspended
    assert.equal(typeof mobileScreenMod.hasOccludingTopMobileOverlay, "function", "MobileScreen 须导出 hasOccludingTopMobileOverlay");
    const makeFakeScreenEl = (opts = {}) => ({
      hidden: Boolean(opts.hidden),
      inert: Boolean(opts.inert),
      classList: { contains: cls => Boolean(opts.classes?.includes(cls)) },
      contains: node => node === opts.child,
      closest: sel => (opts.inDesktopReader && sel.includes(".workspace-reader-view") ? {} : null),
      compareDocumentPosition: other => (opts.order < other._order ? 4 : 2),
      _order: opts.order ?? 0,
    });
    const baseScreen = makeFakeScreenEl({ order: 1 });
    const hiddenDesktopScreen = makeFakeScreenEl({ order: 2, inDesktopReader: true });
    const suspendedScreen = makeFakeScreenEl({ order: 2, classes: ["subagents-mobile-suspended"] });
    const upperVisibleScreen = makeFakeScreenEl({ order: 3 });
    assert.equal(
      mobileScreenMod.hasOccludingTopMobileOverlay(baseScreen, {
        doc: {
          querySelector: () => null,
          querySelectorAll: sel => (sel.includes(".session-tools-screen") ? [baseScreen, hiddenDesktopScreen, suspendedScreen] : []),
        },
      }),
      false,
      "隐藏在 .workspace-reader-view 内的桌面标签与 .subagents-mobile-suspended 不得阻断移动端返回",
    );
    assert.equal(
      mobileScreenMod.hasOccludingTopMobileOverlay(baseScreen, {
        doc: {
          querySelector: () => null,
          querySelectorAll: sel => (sel.includes(".session-tools-screen") ? [baseScreen, upperVisibleScreen] : []),
        },
      }),
      true,
      "存在叠在上层的可见移动端工具整页时 Escape 不得穿透关闭底层列表页",
    );
    assert.equal(
      mobileScreenMod.hasOccludingTopMobileOverlay(baseScreen, {
        workspace: { inert: true },
        doc: { querySelector: () => null, querySelectorAll: () => [] },
      }),
      true,
      "退出动画锁定 workspace.inert 期间不得穿透关闭列表页",
    );

    // 5) C2-1515: SideSessionMenu keepPendingSubagents 在 subagentsEnabled=false 期间保活原子智能体列表不清空置灰
    const agySnap = {
      threadId: "antigravity-11111111-2222-3333-4444-555555555555",
      subagents: [{ id: "sub-run-1", name: "运行中子代理", status: "active", elapsedMs: 1000 }],
      completedSubagents: [],
      completedSubagentCount: 0,
      subagentsComplete: true,
      sideThreads: [],
      sideThreadsComplete: true,
      canCreateSideThread: false,
      loadedAtMs: Date.now(),
    };
    assert.equal(typeof readerControllerMod.resolveSideMenuPendingSubagents, "function", "必须导出 resolveSideMenuPendingSubagents");
    const keptPending = readerControllerMod.resolveSideMenuPendingSubagents({
      base: { ...agySnap, subagents: [] },
      previousSnapshot: agySnap,
      preservedSnapshot: agySnap,
      subagentsEnabled: false,
      keepPendingSubagents: true,
    });
    assert.equal(keptPending.effectiveSubagentsEnabled, true, "keepPendingSubagents 生效期间即使 subagentsEnabled=false 也必须保持子智能体分组启用");
    assert.equal(keptPending.snapshot.subagents[0]?.id, "sub-run-1", "keepPendingSubagents 生效期间必须保留原子智能体列表不被空快照覆写");
    const pendingHtml = renderToStaticMarkup(
      React.createElement(sideMenuMod.SideSessionMenu, {
        open: true,
        snapshot: { ...agySnap, subagents: [] },
        previousSnapshot: agySnap,
        subagentsEnabled: false,
        keepPendingSubagents: true,
        sideThreadsEnabled: false,
        onOpenSubagent: () => {},
      }),
    );
    assert.ok(pendingHtml.includes('data-active-subagent-count="1"'), "SideSessionMenu 在 keepPendingSubagents 期间须保持运行中子智能体活跃不清空");

    const exitedPending = readerControllerMod.resolveSideMenuPendingSubagents({
      base: { ...agySnap, subagents: [] },
      previousSnapshot: agySnap,
      preservedSnapshot: null,
      subagentsEnabled: false,
      keepPendingSubagents: false,
    });
    assert.equal(exitedPending.effectiveSubagentsEnabled, false, "退出 pending 且确认 subagentsEnabled=false 后须关闭子智能体分组");
    const disabledHtml = renderToStaticMarkup(
      React.createElement(sideMenuMod.SideSessionMenu, {
        open: true,
        snapshot: { ...agySnap, subagents: [] },
        previousSnapshot: agySnap,
        subagentsEnabled: false,
        keepPendingSubagents: false,
        sideThreadsEnabled: false,
        onOpenSubagent: () => {},
      }),
    );
    assert.ok(
      disabledHtml.includes('aria-label="会话菜单"') && !disabledHtml.includes("data-active-subagent-count"),
      "退出 pending 且确认 subagentsEnabled=false 后必须清空保留态",
    );
  });

  // 旧用例：
  // - scripts/workspace-tabs.test.mjs:9887::[Fix2-2 / P1-4 & P2-7] 移动端异步 openChange 期间返回不泄漏 mobileOverride，且返回后经 popstate 重进变更页不被迟到旧请求反杀
  // - scripts/workspace-tabs.test.mjs:9974::[StructFix-3 / 用例 1] 移动端 openChange 挂起期间返回：保留 165ms 异步退场动画与主会话回焦，不被 AbortError 微任务强刷砍断
  // - scripts/workspace-tabs.test.mjs:10053::[StructFix-3 / 用例 2] 移动端跨项目 openChange 异步退场期内 popstate 重进：取消退场并清零旧 mobileOverride，旧迟到请求不反杀且边界退出全部闭合
  test("LP-0285: 移动端异步 openChange 挂起返回保留 165ms 退场与回焦、退场期 popstate 重进取消退场清零 mobileOverride 及边界退出全闭合", async () => {
    // 1) [StructFix-3 用例 1] 移动端跨项目 openChange 挂起期间返回：
    //    onOverlayExitStart 先递增代次再中止在途请求 -> openChange 返回 false 但不强刷砍断 165ms 退场，退场期间保留 mobileOverride，165ms 完成后清零
    const h1 = createDeferredControllerChangesHarness({ ignoreAbort: false });
    try {
      h1.store.getState().setActiveSessionScope("thread:thread-async-1");
      h1.controller.mobileOverlay.setBaseContext({ threadId: "thread-async-1" });
      let flushCount1 = 0;
      h1.controller.mobileOverlay.subscribeFlushExit(() => {
        flushCount1 += 1;
      });

      const openPromise = h1.controller.openChange(
        { scopeKey: "thread:thread-async-1", threadId: "thread-async-1", projectId: "proj-async-1", sourceProjectId: "proj-async-1" },
        { path: "src/async-exit.js", section: "unstaged" },
        { singleInstance: true },
      );
      assert.equal(h1.deferredLists.length, 1);
      assert.equal(h1.controller.mobileOverlay.resolveContext().projectId, "proj-async-1", "加载期间跨项目覆写应生效");
      assert.equal(h1.controller.mobileOverlay.isOverlayActive(), true);

      // 模拟挂起期间点击返回触发逻辑关闭（启动 165ms 退场）
      h1.controller.mobileOverlay.onOverlayExitStart();
      assert.equal(h1.deferredLists[0].signal.aborted, true, "onOverlayExitStart 必须立即中止在途移动端变更列表请求");
      assert.equal(h1.controller.mobileOverlay.isExiting(), true);
      assert.equal(h1.controller.mobileOverlay.resolveContext().projectId, "proj-async-1", "165ms 退场播放期间不得提前清空 mobileOverride");

      assert.equal(await openPromise, false, "被用户返回中断的 openChange 须返回 false");
      await Promise.resolve();
      assert.equal(flushCount1, 0, "AbortError 微任务绝不得触发 flushImmediateExit 砍断 165ms 退场动画");
      assert.equal(h1.controller.mobileOverlay.isExiting(), true, "等待微任务后退场仍应平滑进行中");
      assert.equal(h1.controller.mobileOverlay.isOverlayActive(), true, "165ms 视觉退场未结束前覆盖层仍应维持激活态");

      // 165ms 退场自然完成 -> 清零 mobileOverride 恢复主会话
      h1.controller.mobileOverlay.onOverlayChange(false);
      assert.equal(h1.controller.mobileOverlay.isOverlayActive(), false);
      assert.equal(h1.controller.mobileOverlay.resolveContext().threadId, "thread-async-1");
      assert.equal(h1.controller.mobileOverlay.resolveContext().projectId, "", "退场完成后不得残留跨项目 projectId");

      // 对照组：用户未点返回、文件真实无差异返回空列表时，自动收起并清零 mobileOverride
      const missingOpen = h1.controller.openChange(
        { scopeKey: "thread:thread-async-1", threadId: "thread-async-1", projectId: "proj-async-2", sourceProjectId: "proj-async-2" },
        { path: "src/already-clean.js", section: "unstaged" },
        { singleInstance: true },
      );
      h1.deferredLists[1].resolve([]);
      assert.equal(await missingOpen, false);
      assert.equal(h1.store.getState().sessions["thread:thread-async-1"].open, false, "无差异场景仍应立即收起移动端覆盖层");
      assert.equal(h1.controller.mobileOverlay.resolveContext().projectId, "", "无差异自动关闭后应清零 mobileOverride");
    } finally {
      h1.controller.dispose();
    }

    // 2) [StructFix-3 用例 2 & P1-4/P2-7] 165ms 退场期内 popstate 重进（拒绝过期跨项目路由、放行主会话路由取消退场清零 mobileOverride、迟到旧请求不反杀）
    //    以及 6a~6e 边界退出全闭合（closeAllMobileScreens / setActiveSessionScope / hideMobileOverlays / disposeSession / 新跨项目 openChange）
    const h2 = createDeferredControllerChangesHarness({ ignoreAbort: true });
    h2.store.getState().setActiveSessionScope("thread:thread-pop-main");
    h2.controller.mobileOverlay.setBaseContext({ threadId: "thread-pop-main" });
    const reenterClearedEvents = [];
    const flushEvents2 = [];
    assert.equal(typeof h2.controller.mobileOverlay.subscribeReenterCleared, "function", "mobileOverlay 须支持 subscribeReenterCleared 通知恢复面板");
    h2.controller.mobileOverlay.subscribeReenterCleared(() => reenterClearedEvents.push(true));
    h2.controller.mobileOverlay.subscribeFlushExit(() => flushEvents2.push(true));

    const crossOpen = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-main", threadId: "thread-pop-main", projectId: "proj-cross-99", sourceProjectId: "proj-cross-99" },
      { path: "src/cross-reenter.js", section: "unstaged" },
      { singleInstance: true },
    );
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "proj-cross-99");
    h2.controller.mobileOverlay.onOverlayExitStart();

    // 4a) 过期跨项目路由不得取消在途退场或复活旧跨项目页
    const rejectedOutcome = h2.controller.mobileOverlay.onOverlayReenter(base => base.projectId === "proj-cross-99");
    assert.equal(rejectedOutcome, "rejected", "过期跨项目路由必须返回 rejected");
    assert.equal(h2.controller.mobileOverlay.isExiting(), true, "拒绝过期跨项目路由后退场仍应继续");

    // 4b) 匹配主会话的 popstate 重进取消退场、清零旧 mobileOverride 并通知恢复面板
    const clearedOutcome = h2.controller.mobileOverlay.onOverlayReenter(base => base.threadId === "thread-pop-main");
    assert.equal(clearedOutcome, "cleared", "匹配主会话路由必须返回 cleared");
    assert.equal(reenterClearedEvents.length, 1, "popstate 重进清零后须通知恢复面板");
    assert.equal(h2.controller.mobileOverlay.isExiting(), false);
    assert.equal(h2.controller.mobileOverlay.isOverlayActive(), true);
    assert.equal(h2.controller.mobileOverlay.resolveContext().threadId, "thread-pop-main");
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "", "重进主会话路由须立即清零旧跨项目 projectId");

    // 5) 旧跨项目 openChange 迟到返回空列表绝不反杀重进后的变更页
    h2.deferredLists[0].resolve([]);
    assert.equal(await crossOpen, false);
    assert.equal(h2.controller.mobileOverlay.isOverlayActive(), true, "迟到旧跨项目 openChange 绝不能反杀重进后的变更页");
    assert.equal(h2.store.getState().sessions["thread:thread-pop-main"].open, true);

    // 6a) 退场期内 closeAllMobileScreens 立即 flush 结算退场并清零 mobileOverride
    assert.equal(typeof h2.controller.closeAllMobileScreens, "function", "readerController 须导出 closeAllMobileScreens");
    const c6a = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-main", threadId: "thread-pop-main", projectId: "proj-6a", sourceProjectId: "proj-6a" },
      { path: "src/6a.js", section: "unstaged" },
      { singleInstance: true },
    );
    h2.controller.mobileOverlay.onOverlayExitStart();
    const flushesBefore6a = flushEvents2.length;
    h2.controller.closeAllMobileScreens();
    assert.equal(flushEvents2.length, flushesBefore6a + 1, "closeAllMobileScreens 须立即 flush 结算退场");
    assert.equal(h2.controller.mobileOverlay.isOverlayActive(), false);
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "");
    h2.deferredLists[1].resolve([]);
    assert.equal(await c6a, false);

    // 6b) 退场期内切换主会话 setActiveSessionScope 立即 flush 结算旧退场并清零 mobileOverride
    const c6b = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-main", threadId: "thread-pop-main", projectId: "proj-6b", sourceProjectId: "proj-6b" },
      { path: "src/6b.js", section: "unstaged" },
      { singleInstance: true },
    );
    h2.controller.mobileOverlay.onOverlayExitStart();
    const flushesBefore6b = flushEvents2.length;
    h2.store.getState().setActiveSessionScope("thread:thread-pop-next");
    assert.equal(flushEvents2.length, flushesBefore6b + 1, "退场期内切主会话须立即 flush 结算旧退场");
    assert.equal(h2.controller.mobileOverlay.resolveContext().threadId, "thread-pop-next");
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "");
    h2.deferredLists[2].resolve([]);
    assert.equal(await c6b, false);

    // 6c) 退场期内 hideMobileOverlays 立即 flush 结算退场并清零 mobileOverride
    assert.equal(typeof h2.controller.hideMobileOverlays, "function", "readerController 须导出 hideMobileOverlays");
    const c6c = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-next", threadId: "thread-pop-next", projectId: "proj-6c", sourceProjectId: "proj-6c" },
      { path: "src/6c.js", section: "unstaged" },
      { singleInstance: true },
    );
    h2.controller.mobileOverlay.onOverlayExitStart();
    const flushesBefore6c = flushEvents2.length;
    h2.controller.hideMobileOverlays();
    assert.equal(flushEvents2.length, flushesBefore6c + 1, "hideMobileOverlays 须立即 flush 结算退场");
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "");
    h2.deferredLists[3].resolve([]);
    assert.equal(await c6c, false);

    // 6d) 退场期内 disposeSession 删除当前会话立即 flush 结算退场并清零 mobileOverride
    const c6d = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-next", threadId: "thread-pop-next", projectId: "proj-6d", sourceProjectId: "proj-6d" },
      { path: "src/6d.js", section: "unstaged" },
      { singleInstance: true },
    );
    h2.controller.mobileOverlay.onOverlayExitStart();
    const flushesBefore6d = flushEvents2.length;
    h2.controller.disposeSession("thread:thread-pop-next");
    assert.equal(flushEvents2.length, flushesBefore6d + 1, "disposeSession 须立即 flush 结算退场");
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "");
    h2.deferredLists[4].resolve([]);
    assert.equal(await c6d, false);

    // 6e) 退场期内外部触发新跨项目 openChange：先 flush 旧退场再保活新 mobileOverride，旧迟到请求不反杀
    h2.store.getState().setActiveSessionScope("thread:thread-pop-final");
    const c6eOld = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-final", threadId: "thread-pop-final", projectId: "proj-6e-old", sourceProjectId: "proj-6e-old" },
      { path: "src/6e-old.js", section: "unstaged" },
      { singleInstance: true },
    );
    h2.controller.mobileOverlay.onOverlayExitStart();
    const flushesBefore6e = flushEvents2.length;
    const c6eNew = h2.controller.openChange(
      { scopeKey: "thread:thread-pop-final", threadId: "thread-pop-final", projectId: "proj-6e-new", sourceProjectId: "proj-6e-new" },
      { path: "src/6e-new.js", section: "unstaged" },
      { singleInstance: true },
    );
    assert.equal(flushEvents2.length, flushesBefore6e + 1, "跨项目切至另一新跨项目 openChange 时须先冲刷旧退场");
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "proj-6e-new", "新跨项目 openChange 必须保持新 mobileOverride 不被旧退场误清");
    assert.equal(h2.controller.mobileOverlay.isOverlayActive(), true);
    h2.deferredLists[5].resolve([]);
    assert.equal(await c6eOld, false);
    assert.equal(h2.controller.mobileOverlay.isOverlayActive(), true, "旧跨项目迟到请求绝不能反杀新跨项目 openChange");
    assert.equal(h2.controller.mobileOverlay.resolveContext().projectId, "proj-6e-new");
    h2.deferredLists[6].resolve([{ path: "src/6e-new.js", section: "unstaged", status: "M" }]);
    assert.equal(await c6eNew, true, "新跨项目 openChange 应正常完成加载");
    h2.controller.dispose();
  });

  // ---------------------------------------------------------------------------
  // LPK-root-perm-p0-01 功能逻辑对齐回归测试（LP-0178 / LP-0194 / LP-0196 / LP-0291 / LP-0497）
  // ---------------------------------------------------------------------------

  // 搬运旧用例：08-reconnect-side-drafts.case.mjs:4348,4368,4464（C2-0716 / C2-0717 / C2-0721）
  test("LP-0178: 侧边创建等待主会话权限保存、连点仅创建一次、保存失败或切会话取消，及新建侧边快捷键平台与只读拦截", async () => {
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const globalInputMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/shellGlobalInputModel.ts");
    assert.equal(typeof auxMod.createSideThreadCreationWaitQueue, "function", "必须导出 createSideThreadCreationWaitQueue");

    // 1) C2-0716: 侧边创建等待主会话权限保存，重复点击仅创建一次
    let finishSave;
    const permCtrl = createCodexPermissionModeControllerStub(
      auxMod,
      () =>
        new Promise(resolve => {
          finishSave = ok => resolve(ok ? { appliesTo: "nextTurn" } : Promise.reject(new Error("perm failed")));
        }),
    );
    const permChange = permCtrl.change("fullAccess");
    const queue = auxMod.createSideThreadCreationWaitQueue();
    const writes = [];
    const activeOps = new Set();
    let sideCreationView = null;
    const runCreate = () =>
      queue.run({
        ownerParentId: "main",
        ownerAuthScope: "scope-a",
        awaitPermissionWrite: (tid, scope) => permCtrl.awaitWrite(tid, scope),
        isStillEligible: () => true,
        execute: async () => {
          activeOps.add("createSideThread:main");
          sideCreationView = { parentThreadId: "main" };
          writes.push("createSideThread");
        },
      });
    const first = runCreate();
    const second = runCreate();
    await Promise.resolve();
    assert.equal(writes.length, 0, "权限保存未完成前不得发创建请求");
    assert.equal(activeOps.size, 0, "权限保存未完成前不得登记待核对操作");
    assert.equal(sideCreationView, null, "权限保存未完成前不得挂载 sideCreationView");
    finishSave(true);
    await permChange;
    await Promise.all([first, second]);
    assert.equal(writes.length, 1, "连续点击新建侧边仅应发 1 次创建请求");

    // 2) C2-0717: 等待主会话权限期间保存失败或切换会话，不创建侧边也不留待核对操作
    for (const changedThread of [false, true]) {
      let settlePerm;
      let selectedId = "main";
      const ctrl2 = createCodexPermissionModeControllerStub(
        auxMod,
        () =>
          new Promise((resolve, reject) => {
            settlePerm = ok => (ok ? resolve({ appliesTo: "nextTurn" }) : reject(new Error("save failed")));
          }),
      );
      const pendingPerm = ctrl2.change("fullAccess");
      const q2 = auxMod.createSideThreadCreationWaitQueue();
      const writes2 = [];
      const ops2 = new Set();
      let view2 = null;
      const opPromise = q2.run({
        ownerParentId: "main",
        ownerAuthScope: "scope-a",
        awaitPermissionWrite: (tid, scope) => ctrl2.awaitWrite(tid, scope),
        isStillEligible: () => selectedId === "main",
        execute: async () => {
          ops2.add("createSideThread:main");
          view2 = { parentThreadId: "main" };
          writes2.push("createSideThread");
        },
      });
      if (changedThread) selectedId = "other";
      settlePerm(changedThread);
      await pendingPerm;
      const ok = await opPromise;
      assert.equal(ok, false);
      assert.equal(writes2.length, 0, `changedThread=${changedThread} 时不得发创建请求`);
      assert.equal(ops2.size, 0, `changedThread=${changedThread} 时不得残留待核对操作`);
      assert.equal(view2, null, `changedThread=${changedThread} 时不得残留 sideCreationView`);
    }

    // 3) 校验 WorkspaceRootApp 接线（awaitPermissionWrite + createSideThreadCreationWaitQueue）
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /awaitPermissionWrite/, "WorkspaceRootApp 必须在新建侧边前等待 aux.awaitPermissionWrite");
    assert.match(rootSrc, /createSideThreadCreationWaitQueue/, "WorkspaceRootApp 必须接入 createSideThreadCreationWaitQueue");

    // 4) C2-0721: 新建侧边快捷键兼容 Ctrl+Alt+S 与 Cmd+Option+S（含 ß），输入法/长按重复/非桌面/只读拦截
    assert.equal(
      globalInputMod.isCreateSideThreadShortcut(
        { key: "s", code: "KeyS", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, repeat: false, isComposing: false },
        false,
      ),
      true,
    );
    assert.equal(
      globalInputMod.isCreateSideThreadShortcut(
        { key: "ß", code: "KeyS", ctrlKey: false, altKey: true, metaKey: true, shiftKey: false, repeat: false, isComposing: false },
        true,
      ),
      true,
    );
    assert.equal(
      globalInputMod.isCreateSideThreadShortcut(
        { key: "s", code: "KeyS", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, repeat: true, isComposing: false },
        false,
      ),
      false,
      "长按重复不得触发多次新建侧边",
    );
    let shortcutFired = 0;
    globalInputMod.dispatchShellCaptureKeydown(
      {
        key: "s",
        code: "KeyS",
        ctrlKey: true,
        altKey: true,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: false,
        defaultPrevented: false,
        preventDefault() {},
      },
      { canCreateSideThread: () => false, onCreateSideThread: () => shortcutFired++ },
      null,
    );
    assert.equal(shortcutFired, 0, "手机/只读/子智能体下 canCreateSideThread=false 时不触发");
  });

  // 搬运旧用例：workspace-tabs.test.mjs:2253,2941,3151（C2-1468 / C2-1483 / C2-1490）
  test("LP-0194: 侧边同文档面板已读同步外层菜单（隐藏/切会话保留、子智能体忽略、释放停止），任务详情 6 态禁用停止且断线显示最近输出", async () => {
    const projectorsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");

    // 1) C2-1468: 侧边已读同步外层菜单，子智能体不触发，切主会话隐藏期间保留同步，释放后停止
    const read = [];
    const store = createReaderStore();
    store.getState().setActiveSessionScope("thread:thread-a");
    store
      .getState()
      .openTab(
        { kind: "side", threadId: "side-a", title: "侧边 A", sideSessionData: { threadId: "side-a", title: "侧边 A", hasUnreadTurn: true } },
        "thread:thread-a",
      );
    store
      .getState()
      .openTab({ kind: "side", threadId: "side-b", title: "侧边 B", sideSessionData: { threadId: "side-b", title: "侧边 B" } }, "thread:thread-a");
    store.getState().openTab({ kind: "subagent", threadId: "agent-a", title: "子智能体 A" }, "thread:thread-a");
    const ctrl = readerControllerMod.createReaderController({
      readerStore: store,
      transport: {
        request: async () => ({}),
        action: async () => ({ ok: true }),
      },
      onSideThreadRead: threadId => read.push(threadId),
    });
    assert.equal(typeof ctrl.subscribeSideThreadRead, "function", "readerController 必须支持 subscribeSideThreadRead");
    const mirrored = [];
    ctrl.subscribeSideThreadRead(tid => mirrored.push(tid));

    // 只读子智能体不触发侧边已读同步
    ctrl.syncSideThreadState("agent-a", { unread: false, hasUnreadTurn: false }, { scopeKey: "thread:thread-a", source: "pane" });
    assert.deepEqual(read, [], "只读子智能体不触发侧边已读同步");
    assert.deepEqual(mirrored, []);

    // 侧边面板已读确认同步外层
    ctrl.syncSideThreadState("side-a", { unread: false, hasUnreadTurn: false }, { scopeKey: "thread:thread-a", source: "pane" });
    assert.deepEqual(read, ["side-a"]);
    assert.deepEqual(mirrored, ["side-a"]);

    // 切换主会话后侧边面板仍保留在旧 scope，已读确认继续同步外层
    store.getState().setActiveSessionScope("thread:thread-b");
    ctrl.syncSideThreadState("side-a", { unread: false, hasUnreadTurn: false }, { scopeKey: "thread:thread-a", source: "pane" });
    assert.deepEqual(read, ["side-a", "side-a"], "切换主会话后侧边面板仍保留，已读确认继续同步外层");

    // 销毁释放后不再触发外层已读回调
    ctrl.dispose();
    ctrl.syncSideThreadState("side-a", { unread: false, hasUnreadTurn: false }, { scopeKey: "thread:thread-a", source: "pane" });
    assert.deepEqual(read, ["side-a", "side-a"], "释放后不再触发外层已读回调");
    assert.deepEqual(mirrored, ["side-a", "side-a"]);

    // 校验 WorkspaceRootApp 同步更新外层 sideMenuSnapshot
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /subscribeSideThreadState/, "WorkspaceRootApp 必须订阅 reader.subscribeSideThreadState 同步外层 SideSessionMenu");

    // 2) C2-1483: 任务详情 6 种场景（readonly/disconnected/no-capability/no-token/unknown/reason）均禁用停止，断线切「最近输出」
    assert.equal(typeof readerControllerMod.resolveTaskDetailOutputCaption, "function", "必须导出 resolveTaskDetailOutputCaption");
    const stopCalls = [];
    const taskStore = createReaderStore();
    taskStore.getState().setActiveSessionScope("thread:thread-t1");
    const taskCtrl = readerControllerMod.createReaderController({
      readerStore: taskStore,
      transport: {
        request: async () => ({
          ok: true,
          threadId: "thread-t1",
          taskId: "task-1",
          reason: "原生身份待核对",
          task: { id: "task-1", name: "cmd", status: "running", canStop: true, token: "tok-1", output: "line 1\n", outputKind: "live" },
        }),
        action: async (name, payload) => {
          stopCalls.push({ name, payload });
          return { ok: true };
        },
      },
    });
    const detailWithTopReason = await taskCtrl.readTaskDetail("thread-t1", "task-1", new AbortController().signal);
    assert.equal(detailWithTopReason.reason, "原生身份待核对", "readTaskDetail 必须保留顶层 reason 以阻止不可靠态停止");

    for (const kind of ["readonly", "disconnected", "no-capability", "no-token", "unknown", "reason"]) {
      const task = {
        id: "task-1",
        name: "build task",
        status: kind === "unknown" ? "unknown" : "running",
        canStop: kind !== "no-capability",
        token: kind === "no-token" ? "" : "tok-1",
        output: kind === "disconnected" ? "" : "line 1\n",
        outputKind: "live",
        ...(kind === "reason" ? { reason: "原生身份待核对" } : {}),
      };
      const resolved = projectorsMod.resolveReaderTaskViewActions(
        task,
        {
          connected: kind !== "disconnected",
          readOnly: kind === "readonly",
          sessionAvailable: true,
          readFailed: Boolean(task.reason),
          readReason: task.reason ?? "",
          supportsStop: true,
          supportsRetry: false,
          supportsOpenDetail: false,
          supportsCopyOutput: true,
        },
        { onStop: () => stopCalls.push({ kind }) },
      );
      assert.equal(resolved.stopAction, null, `${kind} 场景不得生成停止动作`);
      if (kind === "disconnected") {
        const caption = readerControllerMod.resolveTaskDetailOutputCaption(task, { connected: false, ended: false });
        assert.equal(caption, "最近输出", "断线时即便输出为空字符串也须显示「最近输出」而非「实时输出」");
      }
      if (["no-capability", "no-token", "unknown", "reason"].includes(kind)) {
        taskStore.getState().openTab({ kind: "task", taskId: "task-1", title: "任务详情", loadState: "ready", taskDetailData: task }, "thread:thread-t1");
        const res = await taskCtrl.stopBackgroundTask("thread-t1", "task-1", { token: task.token });
        assert.equal(res.blocked, "identity-mismatch", `${kind} 场景下 stopBackgroundTask 必须拦截`);
      }
    }
    assert.equal(stopCalls.length, 0, "6 种禁用场景均不得派发停止请求");
    taskCtrl.dispose();

    // 3) C2-1490 & ReaderExtensionViews 接线校验（已有 snapshot 切回可见不闪骨架，且使用 resolveTaskDetailOutputCaption）
    const extSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderExtensionViews.tsx"), "utf8");
    assert.match(extSrc, /resolveTaskDetailOutputCaption/, "TaskDetailView 必须使用 resolveTaskDetailOutputCaption");
    assert.match(extSrc, /tab\.loadState === "loading" && !snapshot/, "已有任务记录切回可见刷新时不得闪退回骨架");
    assert.match(extSrc, /key=\{row\.id\}/, "任务记录列表必须以 row.id 原位复用按钮节点");
  });

  // 搬运旧用例：03-files-subagents-filters.case.mjs:4532,4626,5097（C2-0331 / C2-0332 / C2-0338）
  test("LP-0196: 仅实例 CLI 保留服务端 occupancy；会话右键与顶部 Open in 实时强刷占用判定、确认释放、延时重载与五项异步复核", async () => {
    assert.equal(typeof readerControllerMod.executeThreadContextOpenIn, "function", "readerController 必须导出 executeThreadContextOpenIn");

    // 1) C2-0331: 仅 codexCli/claudeCli/antigravityCli 接收合法 occupancy，伪造值/wsl/vscode 均剥离
    const store = createReaderStore({ storage: null });
    const ctrl = readerControllerMod.createReaderController({
      readerStore: store,
      transport: {
        request: async () => ({
          ok: true,
          root: "E:\\项目",
          targets: [
            { target: "codexCli", label: "Codex CLI", available: true, occupancy: "harnessIdle" },
            { target: "claudeCli", label: "Claude CLI", available: true, occupancy: "伪造" },
            { target: "antigravityCli", label: "Antigravity CLI", available: true, occupancy: "external" },
            { target: "wsl", label: "WSL", available: true, occupancy: "external" },
            { target: "vscode", label: "VS Code", available: true, occupancy: "external" },
          ],
        }),
        action: async () => ({ state: "completed" }),
      },
    });
    const loaded = await ctrl.loadOpenInTargets({ threadId: "t1" }, undefined, { force: true });
    const byId = new Map(loaded.targets.map(t => [t.target, t]));
    assert.equal(byId.get("codexCli")?.occupancy, "harnessIdle");
    assert.equal(byId.get("claudeCli")?.occupancy, undefined, "未知占用状态不能进入点击逻辑");
    assert.equal(byId.get("antigravityCli")?.occupancy, "external");
    assert.equal(byId.get("wsl")?.occupancy, undefined, "纯 WSL 系统入口不带会话占用状态");
    assert.equal(byId.get("vscode")?.occupancy, undefined, "普通编辑器不带会话占用状态");
    ctrl.dispose();

    // 2) C2-0332: 会话右键打开方式对 external / harnessBusy / harnessIdle / free / wsl 逐分支校验
    const item = { id: "thread-1", backend: "claude", instanceId: "claude:wsl:u", wslDistribution: "Ubuntu", cwd: "E:\\项目" };
    const runContextOpen = async (targetSpec, { confirmAnswer = true } = {}) => {
      const notices = [];
      const confirms = [];
      const openCalls = [];
      const reloads = [];
      const res = await readerControllerMod.executeThreadContextOpenIn({
        thread: item,
        target: targetSpec,
        getContextSnapshot: () => ({
          authScope: "scope-1",
          transport: "desktop",
          workspaceOpenIn: true,
          isThreadAvailable: () => true,
          currentInstanceId: item.instanceId,
        }),
        loadFreshTargets: async () => [targetSpec],
        confirmRelease: async (title, message, label) => {
          confirms.push({ title, message, label });
          return confirmAnswer;
        },
        openInApplication: async (tid, appTarget, opts) => {
          openCalls.push({ tid, appTarget, opts });
          return { state: "completed" };
        },
        onNotice: (msg, isErr) => notices.push({ msg, isErr }),
        scheduleReload: (tid, delays) => reloads.push({ tid, delays }),
      });
      return { res, notices, confirms, openCalls, reloads };
    };

    const ext = await runContextOpen({ target: "claudeCli", label: "Claude CLI", available: true, occupancy: "external" });
    assert.match(ext.notices[0]?.msg || "", /已在另一个应用中打开/);
    assert.equal(ext.openCalls.length, 0);

    const busy = await runContextOpen({ target: "claudeCli", label: "Claude CLI", available: true, occupancy: "harnessBusy" });
    assert.match(busy.notices[0]?.msg || "", /无法关闭占用/);
    assert.equal(busy.openCalls.length, 0);

    const idleDeclined = await runContextOpen(
      { target: "claudeCli", label: "Claude CLI", available: true, occupancy: "harnessIdle" },
      { confirmAnswer: false },
    );
    assert.equal(idleDeclined.confirms.length, 1);
    assert.equal(idleDeclined.openCalls.length, 0);

    const idleAccepted = await runContextOpen({ target: "claudeCli", label: "Claude CLI", available: true, occupancy: "harnessIdle" }, { confirmAnswer: true });
    assert.equal(idleAccepted.confirms.length, 1);
    assert.equal(idleAccepted.confirms[0].label, "关闭占用并打开");
    assert.equal(idleAccepted.openCalls.length, 1);
    assert.equal(idleAccepted.openCalls[0].opts.releaseHarness, true);
    assert.deepEqual(idleAccepted.reloads, [{ tid: "thread-1", delays: [2500, 7000] }]);

    const wslDirect = await runContextOpen({ target: "wsl", label: "WSL", available: true });
    assert.equal(wslDirect.confirms.length, 0);
    assert.equal(wslDirect.openCalls.length, 1);
    assert.equal(wslDirect.openCalls[0].opts.releaseHarness, false);
    assert.equal(wslDirect.reloads.length, 0);

    // 3) C2-0338: 异步准备期间注入 5 种变化（authorization / transport / capability / deletion / instance），零写入派发
    for (const change of ["authorization", "transport", "capability", "deletion", "instance"]) {
      let authScope = "device";
      let transport = "desktop";
      let workspaceOpenIn = true;
      let available = true;
      let instanceId = "claude:wsl:u";
      let writes = 0;
      await readerControllerMod.executeThreadContextOpenIn({
        thread: { ...item, instanceId },
        target: { target: "powershell", label: "PowerShell", available: true },
        getContextSnapshot: () => ({
          authScope,
          transport,
          workspaceOpenIn,
          isThreadAvailable: () => available,
          currentInstanceId: instanceId,
        }),
        loadFreshTargets: async () => {
          if (change === "authorization") authScope = "other-device";
          else if (change === "transport") transport = "remote";
          else if (change === "capability") workspaceOpenIn = false;
          else if (change === "deletion") available = false;
          else instanceId = "claude:wsl:other";
          return [{ target: "powershell", label: "PowerShell", available: true }];
        },
        confirmRelease: async () => true,
        openInApplication: async () => {
          writes += 1;
          return { state: "completed" };
        },
        onNotice: () => {},
        scheduleReload: () => {},
      });
      assert.equal(writes, 0, `异步准备后 ${change} 变化必须中止且零写入`);
    }

    // 4) 校验 WorkspaceRootApp 与 WorkspaceHeaderControls 接线
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    const headerSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceHeaderControls.tsx"), "utf8");
    assert.match(rootSrc, /executeThreadContextOpenIn/, "WorkspaceRootApp 会话右键打开方式必须接入 executeThreadContextOpenIn");
    assert.match(headerSrc, /force:\s*true/, "顶部 Open in 点击实例 CLI 前必须强刷最新 occupancy");
  });

  // 搬运旧用例：12-instances-ui-components.case.mjs:3258（C2-1008）
  test("LP-0291: Antigravity 主会话能力缓存、所有实例侧边会话拦截历史消息编辑、统计源与 canSelectRelatedView 选择边界", async () => {
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const coreModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts");
    assert.equal(typeof auxMod.resolveMainThreadSentMessageEditAllowed, "function", "必须导出 resolveMainThreadSentMessageEditAllowed");
    assert.equal(typeof auxMod.canSelectRelatedView, "function", "必须导出 canSelectRelatedView");

    const parentId = "antigravity-00000000-0000-4000-8000-000000000001";
    const sideId = "antigravity-00000000-0000-4000-8000-000000000002";
    const claudeId = "claude-00000000-0000-4000-8000-000000000001";
    const caps = { serviceSideThreads: true, antigravitySessions: true, claudeSessions: true, serviceSubagents: true };

    // 1) AGY 主会话 capabilities.sideThreads=true 开放侧边，rebind 暂态 thread=null 命中缓存不闪灰，Claude 禁用
    assert.equal(
      coreModelMod.resolveMainSideThreadsEnabled({
        creating: false,
        selectedThreadId: parentId,
        backend: "antigravity",
        thread: { id: parentId, capabilities: { sideThreads: true } },
        sessionCapabilities: caps,
        cachedEnabled: false,
      }),
      true,
    );
    assert.equal(
      coreModelMod.resolveMainSideThreadsEnabled({
        creating: false,
        selectedThreadId: parentId,
        backend: "antigravity",
        thread: null,
        sessionCapabilities: caps,
        cachedEnabled: true,
      }),
      true,
      "rebind 暂态应命中 threadSideCapabilities 缓存",
    );
    assert.equal(
      coreModelMod.resolveMainSideThreadsEnabled({
        creating: false,
        selectedThreadId: claudeId,
        backend: "claude",
        thread: null,
        sessionCapabilities: caps,
        cachedEnabled: true,
      }),
      false,
      "Claude 侧边仍保持禁用",
    );

    // 2) AGY 侧边会话本身 sideThreadsEnabled=true，但优先拦截历史消息编辑入口（防止手机/Android 整页侧边漏出编辑按钮）
    const agySideThread = {
      id: sideId,
      backend: "antigravity",
      instanceId: "antigravity:local",
      viewKind: "side",
      serviceSide: true,
      ephemeral: false,
      parentThreadId: parentId,
      messageEditReady: true,
      capabilities: { sideThreads: false, messageEdit: true },
    };
    assert.equal(
      coreModelMod.resolveMainSideThreadsEnabled({
        creating: false,
        selectedThreadId: sideId,
        backend: "antigravity",
        thread: agySideThread,
        sessionCapabilities: caps,
      }),
      true,
    );
    assert.equal(
      auxMod.resolveMainThreadSentMessageEditAllowed({
        threadId: sideId,
        backend: "antigravity",
        thread: agySideThread,
        relatedView: { kind: "side", threadId: sideId, parentThreadId: parentId },
        readOnly: false,
        hasPendingRequests: false,
      }),
      false,
      "AGY 侧边会话必须优先拦截历史消息编辑入口",
    );
    // 主会话正常可编辑时放行
    assert.equal(
      auxMod.resolveMainThreadSentMessageEditAllowed({
        threadId: parentId,
        backend: "antigravity",
        thread: { id: parentId, backend: "antigravity", messageEditReady: true, capabilities: { messageEdit: true } },
        relatedView: null,
        readOnly: false,
        hasPendingRequests: false,
      }),
      true,
    );

    // 3) canSelectRelatedView：冷刷新 thread=null 放行 AGY 侧边，主会话显式 sideThreads: false 拦截，Claude 侧边拦截
    assert.equal(
      auxMod.canSelectRelatedView({ kind: "side", threadId: sideId, parentThreadId: parentId }, sideId, {
        currentThread: null,
        sessionCapabilities: caps,
      }),
      true,
    );
    assert.equal(
      auxMod.canSelectRelatedView({ kind: "side", threadId: sideId, parentThreadId: parentId }, sideId, {
        currentThread: { id: parentId, backend: "antigravity", capabilities: { sideThreads: false } },
        sessionCapabilities: caps,
      }),
      false,
    );
    assert.equal(
      auxMod.canSelectRelatedView({ kind: "side", threadId: claudeId, parentThreadId: parentId }, claudeId, {
        currentThread: null,
        sessionCapabilities: caps,
      }),
      false,
    );

    // 4) 校验 WorkspaceRootApp 接入
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /resolveMainThreadSentMessageEditAllowed/, "WorkspaceRootApp 必须接入 resolveMainThreadSentMessageEditAllowed");
    assert.match(rootSrc, /canSelectRelatedView/, "WorkspaceRootApp 必须接入 canSelectRelatedView");
  });

  // 搬运旧用例：features/composer/metrics.js:631-637,687-715（C4-0259 / C3-0080）
  test("LP-0497: 轮次执行期间父组件实时驱动 activeTurnDurationMs 刷新本轮耗时，并保留主/侧边共享下半区指标注释", async () => {
    const auxMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts");
    const metricsMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/metrics.ts");
    assert.equal(typeof auxMod.resolveActiveTurnDurationMs, "function", "useWorkspaceRootAux 必须导出 resolveActiveTurnDurationMs");

    const startedAtMs = 1_700_000_000_000;
    const rawSnapshot = {
      source: "codex-rollout",
      turnId: "turn-live-1",
      steps: 1,
      turnTokens: 1200,
      totalTokens: 5000,
      tokensPerSecond: 42,
    };
    const turns = [{ id: "turn-live-1", status: "inProgress", turnStartedAtMs: startedAtMs, items: [] }];

    const durT1 = auxMod.resolveActiveTurnDurationMs(rawSnapshot, turns, true, { now: startedAtMs + 4_000 });
    const durT2 = auxMod.resolveActiveTurnDurationMs(rawSnapshot, turns, true, { now: startedAtMs + 9_000 });
    assert.equal(durT1, 4_000);
    assert.equal(durT2, 9_000);

    // 即使 snapshot 未携带 turnDurationContext，传入 activeTurnDurationMs 也能刷新「本轮耗时」文案
    const p1 = metricsMod.buildComposerMetricsPresentation(rawSnapshot, { activeTurnDurationMs: durT1 });
    const p2 = metricsMod.buildComposerMetricsPresentation(rawSnapshot, { activeTurnDurationMs: durT2 });
    assert.equal(p1.orderedTimings.find(([k]) => k === "本轮耗时")?.[1], "4s");
    assert.equal(p2.orderedTimings.find(([k]) => k === "本轮耗时")?.[1], "9s");

    // 校验 ConversationDockStage 实时驱动 activeTurnDurationMs 与旧需求注释恢复（阶段 2-3 已下沉出 WorkspaceRootApp）
    const dockSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8");
    const auxSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
    assert.match(
      dockSrc,
      /activeTurnDurationMs:\s*useMainAux\s*\?\s*\(activeTurnDurationInfo\?\.durationMs\s*\?\?\s*null\)\s*:\s*props\.activeTurnDurationMs/,
      "ConversationDockStage 必须实时驱动并透传 activeTurnDurationMs",
    );
    assert.match(auxSrc, /主面板与侧边面板共用弹窗下半区指标与无障碍摘要拼接（用户要求 2026-12-10）/, "必须恢复 C3-0080 用户要求注释");
  });

  // 搬运旧逻辑：assets/harness/features/session/related-state.js:59,90-110（LP-0680）
  test("LP-0680: persistRelatedOperations 提交前强制持久化至 sessionStorage[elves-related-operations]，存储不可用时中止提交，清空时移除键", async () => {
    const relOpMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/relatedOperationController.ts");
    let mutateCalls = 0;

    // 1) storage=null（会话存储不可用）且提交前 required=true：抛错中止且绝不调用 mutate
    const ctrlNullStorage = createRelatedOperationControllerStub(relOpMod, {
      storage: null,
      mutate: async () => {
        mutateCalls += 1;
        return { ok: true, parentThreadId: "main", threadId: "side-1" };
      },
    });
    await assert.rejects(
      () => ctrlNullStorage.runRelatedOperation("createSideThread"),
      /无法保存侧边会话操作回执，操作未提交。请允许浏览器会话存储。/,
      "storage=null 时提交前强制持久化必须抛错并中止提交",
    );
    assert.equal(mutateCalls, 0, "持久化失败时绝不得提交请求");
    ctrlNullStorage.dispose();

    // 2) 正常存储：提交期间写入 elves-related-operations，收敛清空时 removeItem
    const saved = new Map();
    let removeCalls = 0;
    let releaseMutate;
    const ctrlOk = createRelatedOperationControllerStub(relOpMod, {
      storage: {
        getItem: k => (saved.has(k) ? saved.get(k) : null),
        setItem: (k, v) => saved.set(k, String(v)),
        removeItem: k => {
          removeCalls += 1;
          saved.delete(k);
        },
      },
      mutate: () =>
        new Promise(resolve => {
          releaseMutate = () => resolve({ ok: true, parentThreadId: "main", threadId: "side-ok" });
        }),
    });
    const runPromise = ctrlOk.runRelatedOperation("createSideThread");
    assert.ok(saved.has("elves-related-operations"), "提交前必须写入 sessionStorage['elves-related-operations']");
    const storedArr = JSON.parse(saved.get("elves-related-operations"));
    assert.equal(storedArr.length, 1);
    assert.equal(storedArr[0].action, "createSideThread");
    releaseMutate();
    await runPromise;
    assert.equal(saved.has("elves-related-operations"), false, "操作收敛清空后必须 removeItem 清理残留");
    assert.ok(removeCalls >= 1);
    ctrlOk.dispose();

    // 3) WorkspaceRootApp 接线核对：实例化 createRelatedOperationController 并调用 restoreRelatedOperations
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    assert.match(rootSrc, /createRelatedOperationController\(/, "WorkspaceRootApp 必须接入 createRelatedOperationController");
    assert.match(rootSrc, /restoreRelatedOperations\(/, "WorkspaceRootApp 必须启动恢复 sessionStorage['elves-related-operations']");
  });

  // 搬运旧逻辑：assets/harness/features/session/related.js:1035-1305 & 08-reconnect-side-drafts.case.mjs:4015（LP-0683）
  test("LP-0683: WorkspaceRootApp 接入关闭二次确认/创建回执防重状态机，ConversationDockStage 渲染查回执与终态解除锁定横幅", async () => {
    const rootSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
    const dockSrc = await readFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8");

    // 1) WorkspaceRootApp 创建/关闭统一经 relatedOperationController，复用 requestProtocolConfirm + createSideThreadRaw / closeSideThreadRaw
    assert.match(rootSrc, /runRelatedOperation\(\s*"createSideThread"/, "WorkspaceRootApp 新建侧边须经 relatedOperationController.runRelatedOperation");
    assert.match(rootSrc, /runRelatedOperation\(\s*"closeSideThread"/, "WorkspaceRootApp 关闭侧边须经 relatedOperationController.runRelatedOperation");
    assert.match(rootSrc, /createSideThreadRaw\(/, "WorkspaceRootApp 须调用 reader.createSideThreadRaw 透传原始回执给状态机校验");
    assert.match(rootSrc, /closeSideThreadRaw\(/, "WorkspaceRootApp 须调用 reader.closeSideThreadRaw 透传原始回执区分持久/临时关闭");
    assert.match(rootSrc, /relatedOperationBanners/, "WorkspaceRootApp 须向 ConversationPane/ConversationDockStage 透传 relatedOperationBanners");

    // 2) ConversationDockStage 渲染待确认横幅（含非终态仅「查回执」与终态「已核对，解除锁定」）
    assert.match(dockSrc, /relatedOperationBanners/, "ConversationDockStage 必须接收并渲染 relatedOperationBanners");
    assert.match(dockSrc, /data-role="related-operation-banner"/, "ConversationDockStage 须标记 related-operation-banner");

    const ssr = await getSsr();
    const dockMod = await ssr.ssrLoadModule("/src/workspace/conversation/ConversationDockStage.tsx");
    assert.equal(typeof dockMod.RelatedOperationStatusBanners, "function", "ConversationDockStage 必须导出 RelatedOperationStatusBanners");
    const nonTerminalHtml = renderToStaticMarkup(
      React.createElement(dockMod.RelatedOperationStatusBanners, {
        banners: [
          {
            key: "k1",
            record: {
              id: "r1",
              action: "createSideThread",
              scope: "dev",
              parentThreadId: "main",
              state: "unknown",
              selectionToken: 1,
              time: 1,
              autoOpen: true,
            },
            text: "正在确认侧边会话创建结果。",
            checkButton: { label: "查回执", ariaLabel: "查询原操作回执，不会重复创建或关闭", disabled: false },
            clearButton: null,
          },
        ],
        onCheck: () => {},
        onClear: () => {},
      }),
    );
    assert.ok(nonTerminalHtml.includes("正在确认侧边会话创建结果。"));
    assert.ok(nonTerminalHtml.includes('aria-label="查询原操作回执，不会重复创建或关闭"'));
    assert.equal(nonTerminalHtml.includes("已核对，解除锁定"), false, "非终态 unknown 不得显示解除锁定按钮");

    const terminalHtml = renderToStaticMarkup(
      React.createElement(dockMod.RelatedOperationStatusBanners, {
        banners: [
          {
            key: "k2",
            record: {
              id: "r2",
              action: "closeSideThread",
              scope: "dev",
              parentThreadId: "main",
              threadId: "s1",
              state: "unknown",
              terminalUnknown: true,
              selectionToken: 1,
              time: 1,
              autoOpen: false,
            },
            text: "未找到该侧边会话回执（服务可能已重启），请核对关联会话列表后解除锁定。",
            checkButton: { label: "查回执", ariaLabel: "查询原操作回执，不会重复创建或关闭", disabled: true },
            clearButton: { label: "已核对，解除锁定", ariaLabel: "确认已核对关联会话列表并解除锁定", disabled: false },
          },
        ],
        onCheck: () => {},
        onClear: () => {},
      }),
    );
    assert.ok(terminalHtml.includes("未找到该侧边会话回执（服务可能已重启），请核对关联会话列表后解除锁定。"));
    assert.ok(terminalHtml.includes('aria-label="确认已核对关联会话列表并解除锁定"'));
    assert.ok(terminalHtml.includes("已核对，解除锁定"));
  });

  test("LP-0787：侧边会话输入区点击跨项目 @file 芯片须将 opts.projectId 透传给 onOpenFile(path, null, projectId)", async () => {
    const ssr = await getSsr();
    const partsMod = await ssr.ssrLoadModule("/src/workspace/reader/SideSessionViewParts.tsx");
    const calls = [];
    const handlers = partsMod.createSideDraftAndFileHandlers({
      updateDraft: () => {},
      onNotice: () => {},
      onOpenFile: (filePath, line, sourceProjectId) => {
        calls.push({ filePath, line, sourceProjectId });
      },
    });
    assert.equal(typeof handlers.onOpenFileMention, "function");
    handlers.onOpenFileMention("cross-secret.txt", { isDir: false, projectId: "lpv-proj-other" });
    handlers.onOpenFileMention("dir-entry", { isDir: true, projectId: "lpv-proj-other" });
    assert.deepEqual(calls, [{ filePath: "cross-secret.txt", line: null, sourceProjectId: "lpv-proj-other" }]);
  });

  test("阶段 3.7（A-06）：pulseEnteringAttribute 首次触发零强制回流，仅进行中重播触发回流", () => {
    const prevWin = globalThis.window;
    const prevGcs = globalThis.getComputedStyle;
    const attrs = new Map();
    const listeners = new Map();
    let reflowCount = 0;
    globalThis.window = {
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ animationName: "workspace-reader-view-in", animationDuration: "140ms" }),
    };
    globalThis.getComputedStyle = globalThis.window.getComputedStyle;
    try {
      const fakeEl = {
        hasAttribute: k => attrs.has(k),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: k => attrs.delete(k),
        getBoundingClientRect: () => {
          reflowCount += 1;
          return { width: 100, height: 100 };
        },
        addEventListener: (t, fn) => listeners.set(t, fn),
        removeEventListener: t => listeners.delete(t),
      };
      motionMod.pulseEnteringAttribute(fakeEl, 180);
      assert.equal(attrs.get("data-entering"), "true", "首次触发应写入 data-entering 属性启动动画");
      assert.equal(reflowCount, 0, "元素当前无 data-entering 属性时严禁调用 getBoundingClientRect 强制整页同步回流");
      motionMod.pulseEnteringAttribute(fakeEl, 180);
      assert.equal(reflowCount, 1, "同一元素动画尚未结束再次触发重播时才应强制回流重启关键帧");
      listeners.get("animationend")?.({ target: fakeEl });
      assert.equal(attrs.has("data-entering"), false, "动画结束后应清理 data-entering 属性");
      motionMod.pulseEnteringAttribute(fakeEl, 180);
      assert.equal(reflowCount, 1, "上次动画已正常结束清理后再触发不得再次强制回流");
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevGcs === undefined) delete globalThis.getComputedStyle;
      else globalThis.getComputedStyle = prevGcs;
    }
  });

  test("阶段 3.7（A-06）：selectMobileReaderOpenForMenuCover 桌面端恒返 false 零订阅推栏开关，移动端/Android 如实返回", async () => {
    const ssr = await getSsr();
    const rootMod = await ssr.ssrLoadModule("/src/workspace/WorkspaceRootApp.tsx");
    assert.equal(typeof rootMod.selectMobileReaderOpenForMenuCover, "function", "WorkspaceRootApp 须导出 selectMobileReaderOpenForMenuCover");
    const openState = { sessions: { "thread:1": { open: true } } };
    const closedState = { sessions: { "thread:1": { open: false } } };
    assert.equal(rootMod.selectMobileReaderOpenForMenuCover(openState, "thread:1", false, false), false, "桌面端不得响应 readerOpen=true 触发根组件重渲染");
    assert.equal(rootMod.selectMobileReaderOpenForMenuCover(closedState, "thread:1", false, false), false, "桌面端关闭态同样恒返 false");
    assert.equal(rootMod.selectMobileReaderOpenForMenuCover(openState, "thread:1", true, false), true, "移动端须如实反映 readerOpen=true");
    assert.equal(rootMod.selectMobileReaderOpenForMenuCover(closedState, "thread:1", true, false), false, "移动端须如实反映 readerOpen=false");
    assert.equal(rootMod.selectMobileReaderOpenForMenuCover(openState, "thread:1", false, true), true, "Android 容器须如实反映 readerOpen=true");
    assert.equal(rootMod.selectMobileReaderOpenForMenuCover(openState, null, true, true), false, "无 activeScopeKey 时返 false");
  });

  test("阶段 3.7（空载热点 #1）：WorkspaceApp 外壳零订阅桌面推栏开关/调宽/过渡态，且叶子同步器精准驱动 .workspace DOM 与显隐按钮", async () => {
    const appSrc = await readFile(path.join(WORKSPACE_SRC_ROOT, "workspace", "WorkspaceApp.tsx"), "utf8");
    const appBody = appSrc.slice(appSrc.indexOf("export function WorkspaceApp("));
    assert.equal(
      /useState<PanelPushControllerState>/.test(appBody),
      false,
      "WorkspaceApp 外壳严禁直接 useState 订阅 panelPushController 全量状态导致每次推栏整壳重渲染 465+ 组件",
    );
    assert.equal(/const rawReaderWidth\s*=\s*readerStoreHook\(/.test(appBody), false, "WorkspaceApp 外壳严禁直接订阅 rawReaderWidth");
    assert.equal(
      /const readerOpen\s*=\s*readerStoreHook\(/.test(appBody),
      false,
      "WorkspaceApp 外壳严禁直接订阅全端 readerOpen，须下沉至移动端菜单门控与叶子开关组件",
    );

    const ssr = await getSsr();
    const bridgeMod = await ssr.ssrLoadModule("/src/workspace/WorkspaceReaderStageBridge.tsx");
    const { selectWorkspaceAppMobileReaderOpen, selectSuspendedSubagentsTab, computeWorkspaceStageMotionAttrs, applyWorkspaceStageMotionDom } = bridgeMod;

    // 1) 选择器门控：桌面端与非子智能体整页恒返 false
    const storeState = {
      preferredWidth: 520,
      sessions: {
        "thread:1": { open: true, width: 610, tabs: [{ id: "t1", kind: "subagents" }] },
      },
    };
    assert.equal(selectWorkspaceAppMobileReaderOpen(storeState, "thread:1", false), false, "桌面端不得订阅 readerOpen");
    assert.equal(selectWorkspaceAppMobileReaderOpen(storeState, "thread:1", true), true, "移动端菜单遮罩须如实反映 readerOpen");
    assert.equal(selectSuspendedSubagentsTab(storeState, "thread:1", undefined), false, "主会话无 relatedHeader 时恒返 false");
    assert.equal(selectSuspendedSubagentsTab(storeState, "thread:1", "side"), false, "侧边关联整页恒返 false");
    assert.equal(selectSuspendedSubagentsTab(storeState, "thread:1", "subagent"), true, "子智能体整页须如实检测挂起子智能体列表");

    // 2) DOM 同步器：零 React 重渲染直接驱动 .workspace 类名、属性与 --workspace-reader-width
    const controller = panelPushMod.createPanelPushController({
      initialLeftOpen: true,
      initialRightOpen: false,
      initialRightWidthPx: 480,
      prefersReducedMotion: () => false,
    });
    const classSet = new Set(["workspace", "workspace-desktop-grid"]);
    const attrMap = new Map();
    const styleMap = new Map();
    const fakeStageEl = {
      classList: {
        toggle: (cls, force) => {
          if (force) classSet.add(cls);
          else classSet.delete(cls);
        },
        contains: cls => classSet.has(cls),
      },
      getAttribute: k => attrMap.get(k) ?? null,
      setAttribute: (k, v) => attrMap.set(k, String(v)),
      style: {
        getPropertyValue: k => styleMap.get(k) ?? "",
        setProperty: (k, v) => styleMap.set(k, String(v)),
        removeProperty: k => styleMap.delete(k),
      },
    };

    const snapEntering = controller.transition({ side: "right", open: true, widthPx: 610, reason: "toggle", twoPhase: true });
    assert.equal(snapEntering.isPreparing, true);
    const attrsPreparing = computeWorkspaceStageMotionAttrs({
      readerState: storeState,
      pushState: controller.getState(),
      activeScopeKey: "thread:1",
      isReaderScopeSwitching: false,
      isDesktopGrid: true,
      isDesktopReaderMode: true,
      isSessionWindow: false,
      maxAvailableWidth: 960,
      resizing: false,
    });
    applyWorkspaceStageMotionDom(fakeStageEl, attrsPreparing);
    assert.equal(classSet.has("workspace-reader-entering"), true);
    assert.equal(classSet.has("workspace-reader-open"), false, "twoPhase 首帧准备态须保持 0px 起点");
    assert.equal(attrMap.get("data-reader-open"), "true");
    assert.equal(styleMap.get("--workspace-reader-width"), "610px");

    controller.commitTransitionFrame("right", snapEntering.anchorToken);
    applyWorkspaceStageMotionDom(
      fakeStageEl,
      computeWorkspaceStageMotionAttrs({
        readerState: storeState,
        pushState: controller.getState(),
        activeScopeKey: "thread:1",
        isReaderScopeSwitching: false,
        isDesktopGrid: true,
        isDesktopReaderMode: true,
        isSessionWindow: false,
        maxAvailableWidth: 960,
        resizing: false,
      }),
    );
    assert.equal(classSet.has("workspace-reader-open"), true, "commitTransitionFrame 后必须加上 workspace-reader-open 驱动 220ms 推栏");
    assert.equal(classSet.has("workspace-reader-entering"), true);

    controller.completeTransition("right", snapEntering.anchorToken);
    const closing = controller.transition({ side: "right", open: false, widthPx: 610, reason: "toggle", twoPhase: false });
    applyWorkspaceStageMotionDom(
      fakeStageEl,
      computeWorkspaceStageMotionAttrs({
        readerState: { ...storeState, sessions: { "thread:1": { open: false, width: 610, tabs: [] } } },
        pushState: controller.getState(),
        activeScopeKey: "thread:1",
        isReaderScopeSwitching: false,
        isDesktopGrid: true,
        isDesktopReaderMode: true,
        isSessionWindow: false,
        maxAvailableWidth: 960,
        resizing: true,
      }),
    );
    assert.equal(classSet.has("workspace-reader-closing"), true, "收起须写入 workspace-reader-closing 驱动 165ms 退场");
    assert.equal(classSet.has("workspace-reader-open"), false);
    assert.equal(attrMap.get("data-reader-open"), "false");
    assert.equal(attrMap.get("data-reader-resizing"), "true");
    controller.completeTransition("right", closing.anchorToken);
    controller.dispose();
  });

  test("阶段 3.7（#311 回归）：生产打包产物真实浏览器首屏与多轮推栏开关零 ErrorBoundary、零 React error #311", async () => {
    const exe = await findHeadlessBrowserExecutable();
    assert.ok(exe, "缺少无头浏览器，无法执行生产产物多轮渲染回归校验");
    const { openIsolatedCdpPage } = await import("./harness-browser-cdp.mjs");
    const { startMockHarnessServer } = await import("./parity/mock-harness-server.mjs");
    const mock = await startMockHarnessServer({ assetRoot: path.join(REPO_ROOT, "assets/harness") });
    let browser = null;
    let session = null;
    try {
      browser = await launchHeadlessBrowserProcess({
        executablePath: exe,
        prefix: "elves-r311-reg-",
        windowSize: "1440,900",
      });
      session = await openIsolatedCdpPage(browser, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const { cdp } = session;
      await cdp.send("Runtime.enable");
      const consoleErrors = [];
      const runtimeExceptions = [];
      cdp.on("Runtime.consoleAPICalled", ev => {
        if (ev.type === "error") {
          consoleErrors.push(ev.args.map(a => a.value ?? a.description ?? "").join(" "));
        }
      });
      cdp.on("Runtime.exceptionThrown", ev => {
        runtimeExceptions.push(ev.exceptionDetails?.exception?.description || ev.exceptionDetails?.text || "unknown");
      });

      await cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=th-conv-rich`);
      await waitForPageCondition(
        cdp,
        `Boolean(document.querySelector('.conversation-pane[data-thread-id="th-conv-rich"]') || document.querySelector('[data-slot="workspace-error-boundary-fallback"]'))`,
        { timeoutMs: 12000, intervalMs: 50 },
      );

      const initialBoundaryText = await cdp.eval(`document.querySelector('[data-slot="workspace-error-boundary-fallback"]')?.innerText || ""`);
      assert.equal(initialBoundaryText, "", `生产打包产物首屏不得触发 ErrorBoundary 崩溃（实际：${initialBoundaryText.slice(0, 200)}）`);
      assert.equal(
        consoleErrors.some(msg => msg.includes("Minified React error #311") || msg.includes("ErrorBoundary")),
        false,
        `生产打包产物首屏不得抛出 React #311 或 ErrorBoundary 错误：${consoleErrors.join(" | ")}`,
      );
      assert.deepEqual(runtimeExceptions, [], `首屏不得出现未捕获异常：${runtimeExceptions.join(" | ")}`);

      // 多轮点击阅读器开关触发 ConnectedHeaderSessionToolsTrigger / ConnectedPinnedReaderToggle 编译后重复渲染
      for (let round = 0; round < 3; round += 1) {
        const clicked = await cdp.eval(`(() => {
          const btn = document.querySelector('button[data-action="toggle-reader"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        assert.equal(clicked, true, `第 ${round + 1} 轮应找到并点击阅读器显隐开关`);
        await new Promise(resolve => setTimeout(resolve, 260));
      }

      const afterToggleBoundary = await cdp.eval(`document.querySelector('[data-slot="workspace-error-boundary-fallback"]')?.innerText || ""`);
      assert.equal(afterToggleBoundary, "", `多轮推栏开关后不得触发 ErrorBoundary 崩溃（实际：${afterToggleBoundary.slice(0, 200)}）`);
      assert.equal(
        consoleErrors.some(msg => msg.includes("Minified React error #311") || msg.includes("ErrorBoundary")),
        false,
        `多轮推栏开关后不得抛出 React #311 或 ErrorBoundary 错误：${consoleErrors.join(" | ")}`,
      );
      assert.deepEqual(runtimeExceptions, [], `多轮推栏开关后不得出现未捕获异常：${runtimeExceptions.join(" | ")}`);
    } finally {
      await session?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await mock.close().catch(() => {});
    }
  });
});
