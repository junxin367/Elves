import { Button, GlobalTextContextMenu, StateBlock, StateStage, cn, copyText as copyClipboardText, showToast } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { safeInlineImageSource } from "../engines/markdown";
import { installThemeObserver } from "../stores";
import {
  DiffDetailView,
  FileDetailView,
  HtmlPreviewView,
  type ReaderDiffSection,
  type ReaderFileFormatRequest,
  type ReaderFileViewMode,
  type ReaderFileWindowRequest,
  type ReaderStoreHook,
  type ReaderTab,
  closeActiveMediaPreviews,
  createReaderStore,
  validWorkspaceMediaPath,
} from "./reader/index";
import { createReaderController } from "./runtime/readerController";
import { type RuntimeTransport, createFetchRuntimeTransport, createHostBridgedTransport, toRuntimeApiError } from "./runtime/runtimeTransport";
import {
  type DesktopPreviewTarget,
  type WorkspaceHostDeps,
  installWorkspaceInputGuards,
  isNativeDesktopClient,
  readDesktopClientBridge,
} from "./runtime/useWorkspaceRuntime";

export const PREVIEW_APPEARANCE_KEY = "elves-preview-appearance";
export const PREVIEW_COLOR_TOKENS = new Set(
  "bg text text-secondary accent on-accent accent-text accent-text-hover accent-solid accent-solid-hover accent-solid-active accent-soft accent-soft-hover accent-soft-active accent-indicator focus-ring selection-bg selection-text primary-bg primary-text primary-hover primary-active button-bg button-text button-hover button-active button-outline button-card-bg button-card-text button-card-hover button-card-active button-card-outline button-side-bg button-side-text button-side-hover button-side-active button-side-outline notice-bg notice-text notice-border notice-accent notice-error-bg notice-error-text notice-error-border user-message-bg user-message-text appearance-card-bg appearance-card-translucent side-tint muted side code hover line line-heavy line-light composer-bg composer-hover control-bg control-hover menu-divider tooltip-bg tooltip-text info warning warning-text danger danger-text green green-text skill skill-text skill-mention-text file-mention-text".split(
    " ",
  ),
);
export const PREVIEW_SIZE_TOKENS = new Set([
  "font-size",
  "control-font-size-lg",
  "control-font-size-md",
  "control-font-size-sm",
  "menu-font-size",
  "menu-description-font-size",
  "menu-search-font-size",
  "code-font-size",
  "file-reading-font-size",
]);
export const PREVIEW_FONT_TOKENS = new Set(["ui-font-family", "code-font-family", "ui-font-weight", "code-font-weight"]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

/** 校验独立预览窗口图片/视频来源白名单：默认放行安全内联图片（含 ICO、经 XML 净化的安全静态 SVG）或 64 位 hex 的 /api/workspace/media/ 路径。 */
export function isAllowedStandaloneMediaSource(raw: string | null | undefined, options: { readonly allowSvg?: boolean } = {}): boolean {
  const value = String(raw ?? "").trim();
  if (!value) return false;
  if (validWorkspaceMediaPath(value)) return true;
  return Boolean(safeInlineImageSource(value, { allowSvg: options.allowSvg !== false, allowIco: true }));
}

export type StandalonePreviewTarget = DesktopPreviewTarget;

export interface FilePreviewStandaloneAppProps {
  readonly hostDeps?: WorkspaceHostDeps;
  readonly initialTarget?: Partial<StandalonePreviewTarget> | null;
  readonly className?: string;
}

/** 校验并归一化独立文件预览 URL 参数（兼容 workspace-preview.js Hash 协议与标准 Query 参数）。 */
export function parseStandalonePreviewTarget(
  input?: Partial<StandalonePreviewTarget> | Record<string, string | number | undefined> | null,
): StandalonePreviewTarget | null {
  const raw: Record<string, unknown> = input && typeof input === "object" ? { ...input } : {};
  if (!input && typeof window !== "undefined") {
    for (const [k, v] of new URLSearchParams(window.location.search.slice(1)).entries()) raw[k] = v;
    for (const [k, v] of new URLSearchParams(window.location.hash.slice(1)).entries()) raw[k] = v;
  }

  const rawMode = typeof raw.kind === "string" ? raw.kind : typeof raw.mode === "string" ? raw.mode : "";
  const kind: "file" | "change" | null =
    rawMode === "file" ? "file" : rawMode === "change" || rawMode === "diff" ? "change" : raw.section ? "change" : raw.path ? "file" : null;
  const path = typeof raw.path === "string" ? raw.path : "";
  if (!kind || !path || path.length > 32768 || CONTROL_CHAR_RE.test(path)) return null;

  const threadId = typeof raw.threadId === "string" ? raw.threadId : undefined;
  const projectId = typeof raw.projectId === "string" ? raw.projectId : undefined;
  const validThread = typeof threadId === "string" && THREAD_ID_RE.test(threadId);
  const validProject = typeof projectId === "string" && projectId.length > 0 && projectId.length <= 4096 && !CONTROL_CHAR_RE.test(projectId);
  if (validThread === validProject || (threadId !== undefined && !validThread) || (projectId !== undefined && !validProject)) return null;

  let line: number | undefined;
  if (raw.line !== undefined && raw.line !== null && raw.line !== "") {
    const parsedLine = typeof raw.line === "number" ? raw.line : /^\d+$/.test(String(raw.line)) ? Number(raw.line) : NaN;
    if (!Number.isSafeInteger(parsedLine) || parsedLine < 1 || parsedLine > 4294967295) return null;
    line = parsedLine;
  }

  const base = { kind, path, ...(validThread ? { threadId } : { projectId }), ...(line !== undefined ? { line } : {}) };
  if (kind === "change") {
    const section = typeof raw.section === "string" ? raw.section : "unstaged";
    const repository = typeof raw.repository === "string" ? raw.repository : "";
    if (
      !["staged", "unstaged", "untracked"].includes(section) ||
      repository.length > 16384 ||
      /[\\:\u0000-\u001f\u007f]/u.test(repository) ||
      (repository && repository.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase())))
    ) {
      return null;
    }
    return { ...base, kind: "change", section: section as "staged" | "unstaged" | "untracked", repository };
  }
  return raw.section != null || raw.repository != null ? null : { ...base, kind: "file" };
}

export function applyStoredPreviewAppearance(
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): boolean {
  if (!storage || !root) return false;
  try {
    const raw = storage.getItem(PREVIEW_APPEARANCE_KEY);
    const snapshot = raw ? (JSON.parse(raw) as { theme?: string; values?: Record<string, unknown> }) : null;
    if (!snapshot || (snapshot.theme !== "light" && snapshot.theme !== "dark")) return false;
    root.dataset.theme = snapshot.theme;
    root.style.colorScheme = snapshot.theme;
    const cssSupports = typeof CSS !== "undefined" && typeof CSS.supports === "function" ? CSS.supports.bind(CSS) : null;
    for (const [name, value] of Object.entries(snapshot.values ?? {})) {
      if (typeof value !== "string" || value.length > 512 || /[;{}<>\u0000-\u001f]/u.test(value)) continue;
      const valid = PREVIEW_COLOR_TOKENS.has(name)
        ? cssSupports
          ? cssSupports("color", value)
          : /^(#[0-9a-f]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|[a-z]+)$/i.test(value)
        : PREVIEW_SIZE_TOKENS.has(name)
          ? /^\d+(?:\.\d+)?px$/.test(value) && parseFloat(value) >= 6 && parseFloat(value) <= 32
          : PREVIEW_FONT_TOKENS.has(name) &&
            (cssSupports ? cssSupports(name.endsWith("weight") ? "font-weight" : "font-family", value) : value.trim().length > 0);
      if (valid) root.style.setProperty(`--${name}`, value);
    }
    return true;
  } catch {
    return false;
  }
}

interface PreviewSessionResponse {
  readonly transport?: string;
  readonly device?: { readonly id?: string };
  readonly capabilities?: Readonly<Record<string, boolean | undefined>>;
}

/**
 * 独立桌面文件/变更预览窗口根应用（供 file-preview.html 挂载）：
 * - 复用 FileDetailView（含 RichFilePreviewers 与 MarkdownView）、DiffDetailView、HtmlPreviewView 与 StateBlock；
 * - 同步禁用非纯 Ctrl+F5 刷新、维护 :root[data-input-modality] 与 Esc 浮层仲裁，零 dangerouslySetInnerHTML。
 */
export function FilePreviewStandaloneApp({ hostDeps = {}, initialTarget, className }: FilePreviewStandaloneAppProps) {
  const [store] = useState<ReaderStoreHook>(() => createReaderStore({ storage: null }));
  const target = useMemo(() => parseStandalonePreviewTarget(initialTarget), [initialTarget]);
  const [bootState, setBootState] = useState<"loading" | "ready" | "error" | "permission">("loading");
  const [bootError, setBootError] = useState("");
  const [retryable, setRetryable] = useState(true);
  const [allowHtmlPreview, setAllowHtmlPreview] = useState(true);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [htmlPreviewTabId, setHtmlPreviewTabId] = useState<string | null>(null);
  const capabilitiesRef = useRef({ workspaceFilePreview: true, workspaceHtmlPreview: true, workspaceChangesLive: false, workspaceFilesLive: false });
  const hostDepsRef = useRef(hostDeps);
  hostDepsRef.current = hostDeps;

  const transport = useMemo<RuntimeTransport>(() => {
    const deps = hostDepsRef.current;
    const onUnauthorized = () => {
      setBootState("error");
      setBootError("访问授权已失效，请在原会话窗口重新登录后重试。");
      setRetryable(true);
    };
    return typeof deps.hostApi === "function"
      ? createHostBridgedTransport({ hostApi: deps.hostApi, fetchImpl: deps.fetchImpl, onUnauthorized })
      : createFetchRuntimeTransport({
          baseUrl: deps.baseUrl,
          fetchImpl: deps.fetchImpl,
          readOverWs: deps.readOverWs,
          scheduleRequest: deps.scheduleRequest,
          onUnauthorized,
        });
  }, []);

  const controller = useMemo(
    () =>
      createReaderController({
        transport,
        readerStore: store,
        getCapabilities: () => capabilitiesRef.current,
        onNotice: (msg, isError) => showToast(msg, { variant: isError ? "error" : "info" }),
      }),
    [store, transport],
  );

  const scopeKey = target ? (target.threadId ? `thread:${target.threadId}` : `new:${target.projectId}`) : null;
  const sessionTabs = store(s => (scopeKey ? s.sessions[scopeKey]?.tabs : undefined));
  const activeTab: ReaderTab | null = useMemo(() => {
    const id = htmlPreviewTabId ?? activeTabId;
    return id && sessionTabs ? (sessionTabs.find(t => t.id === id) ?? null) : null;
  }, [activeTabId, htmlPreviewTabId, sessionTabs]);

  const loadPreview = useCallback(async () => {
    setBootState("loading");
    setBootError("");
    setRetryable(true);
    setHtmlPreviewTabId(null);
    const deps = hostDepsRef.current;
    const allowNonDesktop = deps.allowNonDesktopPreview === true;
    const hasDesktop = allowNonDesktop || isNativeDesktopClient(deps) || typeof readDesktopClientBridge()?.openPreview === "function";
    if (!hasDesktop) {
      setBootState("permission");
      setBootError("独立预览仅可在 Elves 本机客户端使用。");
      setRetryable(false);
      return;
    }
    if (!target || !scopeKey) {
      setBootState("error");
      setBootError("文件预览参数无效，请从文件或变更列表重新打开。");
      // 按 v0.1.3 基线还原（UIP-0344，对齐 baseline-src/assets/harness/workspace-preview.js:187-206）：
      // 参数无效错误态保留「重试」按钮，同时保持 UIP-0345 居中红边错误卡片容器。
      setRetryable(true);
      return;
    }
    try {
      const session = await transport.request<PreviewSessionResponse>("/api/session", { method: "GET", timeoutMs: 15_000 });
      if (!allowNonDesktop && session?.transport !== "desktop") {
        setBootState("permission");
        setBootError("独立预览仅可在 Elves 本机客户端使用。");
        setRetryable(false);
        return;
      }
      if (typeof session?.device?.id !== "string" || !session.device.id) throw new Error("本机授权响应无效。");
      deps.activateRemoteChannels?.(session.device.id);
      capabilitiesRef.current = {
        workspaceFilePreview: session.capabilities?.workspaceFilePreview !== false,
        workspaceHtmlPreview: session.capabilities?.workspaceHtmlPreview !== false,
        workspaceChangesLive: session.capabilities?.workspaceChangesLive === true,
        workspaceFilesLive: session.capabilities?.workspaceFilesLive === true,
      };
      setAllowHtmlPreview(capabilitiesRef.current.workspaceHtmlPreview);
      store.getState().setActiveSessionScope(scopeKey);
      const identity = { scopeKey, threadId: target.threadId, projectId: target.projectId };
      const tabId =
        target.kind === "change"
          ? await controller.openDiffTab(
              identity,
              { path: target.path, section: target.section ?? "unstaged", repository: target.repository },
              { line: target.line ?? null },
            )
          : await controller.openFileTab(identity, target.path, { line: target.line ?? null });
      // 用户要求（2026-12-18 15:33）：独立预览窗打开 HTML 文件同样默认直接展示隔离预览（超过 4 MiB 自动降级源码、指定行号临时源码）。
      const openedTab = tabId ? (store.getState().sessions[scopeKey]?.tabs.find(t => t.id === tabId) ?? null) : null;
      if (openedTab?.kind === "html-preview") {
        setHtmlPreviewTabId(tabId);
        setActiveTabId(null);
      } else {
        setActiveTabId(tabId);
        setHtmlPreviewTabId(null);
      }
      setBootState("ready");
      if (typeof document !== "undefined") {
        const baseName = target.path.split(/[\\/]/).at(-1) || target.path;
        document.title = `${baseName}${target.kind === "change" ? " · 变更" : ""} · Elves`;
      }
    } catch (error) {
      const apiErr = toRuntimeApiError(error, "读取文件预览失败，请重试。");
      setBootState("error");
      setBootError(apiErr.status === 401 ? "访问授权已失效，请在原会话窗口重新登录后重试。" : apiErr.message);
      setRetryable(true);
    }
  }, [controller, scopeKey, store, target, transport]);

  useEffect(() => {
    if (bootState !== "ready") return;
    let stop = controller.startLiveRefresh();
    const unsubscribe = hostDepsRef.current.subscribeEvents?.(
      event => {
        if (event.method === "remote/disconnected" && event.params?.serviceConnected !== false) stop();
        else if (event.method === "remote/reconnected" && !event.params?.initial) stop = controller.startLiveRefresh();
        else if (event.method === "remote/unauthorized" || event.method === "remote/authorizationChanged") {
          stop();
          controller.handleAuthChanged();
          setBootState("error");
          setBootError("访问授权已失效，请在原会话窗口重新登录后重试。");
        } else controller.handleReaderEvent(event);
      },
      () => {},
    );
    return () => {
      stop();
      unsubscribe?.();
    };
  }, [bootState, controller]);

  useEffect(() => {
    applyStoredPreviewAppearance();
    const stopTheme = installThemeObserver();
    const stopGuards = installWorkspaceInputGuards();
    const onStorage = (event: StorageEvent) => {
      if (event.key === PREVIEW_APPEARANCE_KEY && applyStoredPreviewAppearance()) {
        window.dispatchEvent(new CustomEvent("elves-appearance-changed"));
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void loadPreview();
    };
    // 用户要求图片、视频与流程图查看共用同一个顶层媒体预览容器（PC 同文档侧边标签与独立预览窗直接复用），
    // 页面隐藏、卸载或原生返回时互斥关闭全部在途媒体弹窗并清理通道，避免加载计时器残留。
    const onPageHide = () => {
      closeActiveMediaPreviews();
      hostDepsRef.current.clearRemoteChannels?.();
      store.getState().disposeAllSessions();
    };
    const onNativeBack = (event: Event) => {
      const hasOpenPreview = Boolean(document.querySelector("dialog#image-preview-dialog[open], dialog#video-preview-dialog[open]"));
      if (hasOpenPreview) {
        event.preventDefault();
        closeActiveMediaPreviews();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("elves-native-back", onNativeBack);
    void loadPreview();
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("elves-native-back", onNativeBack);
      closeActiveMediaPreviews();
      stopGuards();
      stopTheme();
      hostDepsRef.current.clearRemoteChannels?.();
      store.getState().disposeAllSessions();
    };
  }, [loadPreview, store]);

  const handleCopyText = useCallback(async (text: string) => {
    await copyClipboardText(text, {
      notify: (msg, isError) => showToast(msg, { variant: isError ? "error" : "success" }),
    });
  }, []);

  const identity = useMemo(() => (target && scopeKey ? { scopeKey, threadId: target.threadId, projectId: target.projectId } : null), [scopeKey, target]);

  return (
    <main
      aria-label="独立文件预览"
      data-slot="elves-file-preview-standalone"
      className={cn("flex h-full min-h-screen w-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]", className)}
    >
      {bootState === "loading" ? (
        <StateStage className="flex-1 px-4">
          <StateBlock kind="loading" title="正在打开文件预览…" />
        </StateStage>
      ) : bootState === "permission" ? (
        <StateStage className="flex-1 px-4">
          <StateBlock kind="permission" title="无法使用独立文件预览" description={bootError} />
        </StateStage>
      ) : bootState === "error" || !activeTab || !identity ? (
        <StateStage className="flex-1 px-4">
          <StateBlock
            kind="error"
            title="文件预览加载失败"
            description={bootError || "无法读取目标文件内容。"}
            actions={
              retryable ? (
                <Button variant="secondary" size="sm" onClick={() => void loadPreview()}>
                  重试
                </Button>
              ) : undefined
            }
          />
        </StateStage>
      ) : activeTab.kind === "html-preview" ? (
        <HtmlPreviewView
          tab={activeTab}
          onOpenSource={() => {
            if (activeTabId) {
              store.getState().selectTab(activeTabId, identity.scopeKey);
              setHtmlPreviewTabId(null);
              return;
            }
            void controller.openFileTab(identity, activeTab.path, { preferSource: true }).then(sourceTabId => {
              if (sourceTabId) {
                setActiveTabId(sourceTabId);
                setHtmlPreviewTabId(null);
              }
            });
          }}
          onReload={() => void controller.openHtmlPreviewTab(identity, activeTab.path, { reloadSeq: (activeTab.htmlPreviewData?.reloadSeq ?? 0) + 1 })}
          onClose={() => {
            store.getState().closeTab(activeTab.id, identity.scopeKey);
            setHtmlPreviewTabId(null);
          }}
        />
      ) : activeTab.kind === "diff" ? (
        <DiffDetailView
          tab={activeTab}
          visible
          isDesktopClient={isNativeDesktopClient(hostDepsRef.current)}
          onToggleWrapLines={() => store.getState().updateTab(activeTab.id, { wrapLines: !activeTab.wrapLines }, identity.scopeKey)}
          onCopyText={text => void handleCopyText(text)}
          onRefresh={() =>
            void controller.loadDiff(
              identity,
              activeTab.id,
              { path: activeTab.path, section: (activeTab.section ?? "unstaged") as ReaderDiffSection, repository: activeTab.repository },
              { fresh: true },
            )
          }
        />
      ) : (
        <FileDetailView
          tab={activeTab}
          authEpoch={store.getState().authEpoch}
          visible
          isDesktopClient={isNativeDesktopClient(hostDepsRef.current)}
          allowHtmlPreview={allowHtmlPreview}
          onChangeViewMode={(mode: ReaderFileViewMode) => store.getState().updateTab(activeTab.id, { viewMode: mode }, identity.scopeKey)}
          onToggleWrapLines={() => store.getState().updateTab(activeTab.id, { wrapLines: !activeTab.wrapLines }, identity.scopeKey)}
          onToggleSpreadsheetLayout={() =>
            store
              .getState()
              .updateTab(
                activeTab.id,
                { spreadsheetLayout: (activeTab.spreadsheetLayout ?? "compact") === "compact" ? "original" : "compact" },
                identity.scopeKey,
              )
          }
          onToggleLineNumbers={() => store.getState().updateTab(activeTab.id, { showLineNumbers: activeTab.showLineNumbers === false }, identity.scopeKey)}
          onLoadTextWindow={(req: ReaderFileWindowRequest) => controller.loadFile(identity, activeTab.id, activeTab.path, { window: req })}
          onRequestFormat={(req: ReaderFileFormatRequest) => void controller.loadFile(identity, activeTab.id, activeTab.path, { format: req })}
          onOpenHtmlPreview={path => {
            void controller.openHtmlPreviewTab(identity, path).then(nextId => {
              if (nextId) setHtmlPreviewTabId(nextId);
            });
          }}
          onCopyText={text => void handleCopyText(text)}
          onRefresh={() => void controller.loadFile(identity, activeTab.id, activeTab.path)}
          onScrollTopChange={scrollTop => store.getState().setTabScrollTop(activeTab.id, scrollTop, identity.scopeKey)}
        />
      )}
      <GlobalTextContextMenu isDesktopClient={() => isNativeDesktopClient(hostDepsRef.current)} />
    </main>
  );
}
