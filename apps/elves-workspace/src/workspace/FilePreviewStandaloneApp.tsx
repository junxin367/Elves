import { Button, GlobalTextContextMenu, StateBlock, StateStage, cn, showToast } from "@elves/ui";
import { createWorkspaceCopyCommands } from "./clipboard/workspaceCopyCommands";
import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { safeInlineImageSource } from "../engines/markdown";
import { installThemeObserver } from "../stores";
import { installLocalFileOpenListener, openLocalFileInBrowser } from "./localFileMenuController";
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
  bindTabSearchPruningToReaderStore,
  closeActiveMediaPreviews,
  createReaderStore,
  isHtmlPreviewTab,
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

export const STANDALONE_PREVIEW_OPEN_TAB_CHANNEL = "elves-standalone-preview-open-tab";
export const STANDALONE_PREVIEW_OPEN_TAB_STORAGE_KEY = "elves:standalone-preview-open-tab";

export interface StandalonePreviewOpenTabMessage {
  readonly nonce: string;
  readonly path: string;
  readonly line?: number | null;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
}

export function dispatchStandalonePreviewOpenTab(payload: Omit<StandalonePreviewOpenTabMessage, "nonce">): boolean {
  const path = typeof payload.path === "string" ? payload.path.trim() : "";
  if (!path) return false;
  const message: StandalonePreviewOpenTabMessage = {
    nonce: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    path,
    ...(typeof payload.line === "number" && Number.isSafeInteger(payload.line) && payload.line > 0 ? { line: payload.line } : {}),
    ...(payload.sourceThreadId ? { sourceThreadId: payload.sourceThreadId } : {}),
    ...(payload.sourceProjectId ? { sourceProjectId: payload.sourceProjectId } : {}),
  };
  let dispatched = false;
  if (typeof BroadcastChannel === "function") {
    try {
      const bc = new BroadcastChannel(STANDALONE_PREVIEW_OPEN_TAB_CHANNEL);
      bc.postMessage(message);
      bc.close();
      dispatched = true;
    } catch {}
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.setItem(STANDALONE_PREVIEW_OPEN_TAB_STORAGE_KEY, JSON.stringify(message));
      dispatched = true;
    } catch {}
  }
  return dispatched;
}

export function subscribeStandalonePreviewOpenTab(handler: (msg: StandalonePreviewOpenTabMessage) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const seenNonces = new Set<string>();
  const accept = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const rec = raw as Record<string, unknown>;
    const nonce = typeof rec.nonce === "string" ? rec.nonce : "";
    const path = typeof rec.path === "string" ? rec.path.trim() : "";
    if (!nonce || !path || seenNonces.has(nonce)) return;
    seenNonces.add(nonce);
    if (seenNonces.size > 64) {
      const oldest = seenNonces.values().next().value;
      if (oldest) seenNonces.delete(oldest);
    }
    handler({
      nonce,
      path,
      line: typeof rec.line === "number" && Number.isSafeInteger(rec.line) && rec.line > 0 ? rec.line : null,
      sourceThreadId: typeof rec.sourceThreadId === "string" && rec.sourceThreadId.trim() ? rec.sourceThreadId.trim() : undefined,
      sourceProjectId: typeof rec.sourceProjectId === "string" && rec.sourceProjectId.trim() ? rec.sourceProjectId.trim() : undefined,
    });
  };
  let bc: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    try {
      bc = new BroadcastChannel(STANDALONE_PREVIEW_OPEN_TAB_CHANNEL);
      bc.onmessage = ev => accept(ev?.data);
    } catch {
      bc = null;
    }
  }
  const onStorage = (ev: StorageEvent) => {
    if (ev.key !== STANDALONE_PREVIEW_OPEN_TAB_STORAGE_KEY || !ev.newValue) return;
    try {
      accept(JSON.parse(ev.newValue));
    } catch {}
  };
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
    try {
      bc?.close();
    } catch {}
  };
}

// 按 6072e9be6 恢复（LP-0837）：旧位置 assets/harness/workspace-preview.js:392-458
export const STANDALONE_PREVIEW_LOADING_TEXT = "正在读取文件预览…";
export const STANDALONE_PREVIEW_INVALID_AUTH_TEXT = "远程授权响应无效。";
export const STANDALONE_PREVIEW_TIMEOUT_TEXT = "读取超时，请检查网络后重试。";
export const STANDALONE_PREVIEW_TIMEOUT_MS = 15_000;

export interface StandalonePreviewCapabilities {
  readonly workspaceFilePreview: boolean;
  readonly workspaceHtmlPreview: boolean;
  readonly workspaceChangesLive: boolean;
  readonly workspaceFilesLive: boolean;
}

// 按 6072e9be6 恢复（LP-0837）：旧位置 assets/harness/workspace-preview.js:424-426；
// 严格按 === true 读取能力开关，防止旧后端省略字段时误判支持新接口。
export function resolveStandalonePreviewCapabilities(capabilities?: Readonly<Record<string, boolean | undefined>> | null): StandalonePreviewCapabilities {
  return {
    workspaceFilePreview: capabilities?.workspaceFilePreview === true,
    workspaceHtmlPreview: capabilities?.workspaceHtmlPreview === true,
    workspaceChangesLive: capabilities?.workspaceChangesLive === true,
    workspaceFilesLive: capabilities?.workspaceFilesLive === true,
  };
}

export interface StandalonePreviewLoadState {
  readonly bootState: "loading" | "ready" | "error" | "permission";
  readonly bootError: string;
  readonly retryable: boolean;
  readonly tabId?: string | null;
  readonly capabilities?: StandalonePreviewCapabilities;
}

// 按 6072e9be6 恢复（LP-0837）：旧位置 assets/harness/workspace-preview.js:392-458；
// 独立预览窗加载代次守卫（generation）、中止前一次在途请求与清理旧会话/通道、15s 超时提示及 desktop/device.id 严格校验。
export function createStandalonePreviewLoader(deps: {
  readonly hasDesktop: () => boolean;
  readonly allowNonDesktop: () => boolean;
  readonly getTarget: () => StandalonePreviewTarget | null;
  readonly getScopeKey: () => string | null;
  readonly requestSession: (signal: AbortSignal) => Promise<PreviewSessionResponse>;
  readonly activateRemoteChannels: (deviceId: string) => void;
  readonly clearRemoteChannels: () => void;
  readonly disposePrevious: () => void;
  readonly openTarget: (
    target: StandalonePreviewTarget,
    scopeKey: string,
    capabilities: StandalonePreviewCapabilities,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly onState: (next: StandalonePreviewLoadState) => void;
  readonly timeoutMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}) {
  const timeoutMs = deps.timeoutMs ?? STANDALONE_PREVIEW_TIMEOUT_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? (id => clearTimeout(id));
  let generation = 0;
  let activeController: AbortController | null = null;

  const abort = () => {
    generation += 1;
    activeController?.abort();
    activeController = null;
  };

  const load = async () => {
    const version = ++generation;
    activeController?.abort();
    activeController = null;
    deps.disposePrevious();
    deps.clearRemoteChannels();

    // 旧缓存打开此页时也不允许远程独立读取；本机页面还须由会话接口确认本机授权。（LP-0837 按 6072e9be6 恢复）
    if (!deps.hasDesktop()) {
      deps.onState({
        bootState: "permission",
        bootError: "独立预览仅可在 Elves 本机客户端使用。",
        retryable: false,
      });
      return;
    }

    const target = deps.getTarget();
    const scopeKey = deps.getScopeKey();
    if (!target || !scopeKey) {
      deps.onState({
        bootState: "error",
        bootError: "文件预览参数无效，请从文件或变更列表重新打开。",
        retryable: true,
      });
      return;
    }

    deps.onState({ bootState: "loading", bootError: "", retryable: true });
    const controller = new AbortController();
    activeController = controller;
    let timedOut = false;
    const timeoutId = setTimer(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const session = await deps.requestSession(controller.signal);
      if (version !== generation || controller.signal.aborted) return;
      if (!deps.allowNonDesktop() && session?.transport !== "desktop") {
        deps.onState({
          bootState: "permission",
          bootError: "独立预览仅可在 Elves 本机客户端使用。",
          retryable: false,
        });
        return;
      }
      if (typeof session?.device?.id !== "string" || !session.device.id) {
        throw new Error(STANDALONE_PREVIEW_INVALID_AUTH_TEXT);
      }
      deps.activateRemoteChannels(session.device.id);
      const capabilities = resolveStandalonePreviewCapabilities(session.capabilities);
      const tabId = await deps.openTarget(target, scopeKey, capabilities, controller.signal);
      if (version !== generation || controller.signal.aborted) return;
      deps.onState({ bootState: "ready", bootError: "", retryable: true, tabId, capabilities });
    } catch (error) {
      if (version !== generation) return;
      if (timedOut || controller.signal.aborted) {
        deps.onState({ bootState: "error", bootError: STANDALONE_PREVIEW_TIMEOUT_TEXT, retryable: true });
        return;
      }
      const apiErr = toRuntimeApiError(error, "读取文件预览失败，请重试。");
      deps.onState({
        bootState: "error",
        bootError: apiErr.status === 401 ? "访问授权已失效，请在原会话窗口重新登录后重试。" : apiErr.message,
        retryable: true,
      });
    } finally {
      clearTimer(timeoutId);
      if (activeController === controller) activeController = null;
    }
  };

  return { load, abort };
}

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

type StandaloneBootState = "loading" | "ready" | "error" | "permission";

function useStandalonePreviewLifecycle(params: {
  readonly bootState: StandaloneBootState;
  readonly controller: ReturnType<typeof createReaderController>;
  readonly store: ReaderStoreHook;
  readonly hostDepsRef: MutableRefObject<WorkspaceHostDeps>;
  readonly previewLoaderRef: MutableRefObject<ReturnType<typeof createStandalonePreviewLoader> | null>;
  readonly loadPreview: () => Promise<void>;
  readonly setBootState: Dispatch<SetStateAction<StandaloneBootState>>;
  readonly setBootError: Dispatch<SetStateAction<string>>;
}) {
  const { bootState, controller, store, hostDepsRef, previewLoaderRef, loadPreview, setBootState, setBootError } = params;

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
  }, [bootState, controller, hostDepsRef, setBootError, setBootState]);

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
      previewLoaderRef.current?.abort();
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
      previewLoaderRef.current?.abort();
      closeActiveMediaPreviews();
      stopGuards();
      stopTheme();
      hostDepsRef.current.clearRemoteChannels?.();
      store.getState().disposeAllSessions();
    };
  }, [hostDepsRef, loadPreview, previewLoaderRef, store]);
}

function StandalonePreviewContent({
  bootState,
  bootError,
  retryable,
  activeTab,
  identity,
  store,
  controller,
  transport,
  allowHtmlPreview,
  isDesktopClient,
  onRetry,
  onCopyText,
  onCopyCode,
}: {
  readonly bootState: StandaloneBootState;
  readonly bootError: string;
  readonly retryable: boolean;
  readonly activeTab: ReaderTab | null;
  readonly identity: { readonly scopeKey: string; readonly threadId?: string; readonly projectId?: string } | null;
  readonly store: ReaderStoreHook;
  readonly controller: ReturnType<typeof createReaderController>;
  readonly transport: RuntimeTransport;
  readonly allowHtmlPreview: boolean;
  readonly isDesktopClient: boolean;
  readonly onRetry: () => void;
  readonly onCopyText: (text: string) => void;
  readonly onCopyCode: (code: string, language?: string) => void;
}) {
  if (bootState === "loading") {
    return (
      <StateStage className="flex-1 px-4">
        <StateBlock kind="loading" title={STANDALONE_PREVIEW_LOADING_TEXT} />
      </StateStage>
    );
  }
  if (bootState === "permission") {
    return (
      <StateStage className="flex-1 px-4">
        <StateBlock kind="permission" title="无法使用独立文件预览" description={bootError} />
      </StateStage>
    );
  }
  if (bootState === "error" || !activeTab || !identity) {
    return (
      <StateStage className="flex-1 px-4">
        <StateBlock
          kind="error"
          title="文件预览加载失败"
          description={bootError || "无法读取目标文件内容。"}
          actions={
            retryable ? (
              <Button variant="secondary" size="sm" onClick={onRetry}>
                重试
              </Button>
            ) : undefined
          }
        />
      </StateStage>
    );
  }
  if (isHtmlPreviewTab(activeTab)) {
    return (
      <HtmlPreviewView
        tab={activeTab}
        onOpenSource={() => {
          // 用户要求（2026-12-20）：独立预览窗同样在同一个文件标签内原地切换「预览 / 源码」并撤销旧预览租约。
          store.getState().updateTab(
            activeTab.id,
            {
              viewMode: "source",
              preferredSourceMode: true,
              computedViewMode: "source",
              htmlPreviewData: null,
              loadState: activeTab.fileData ? "ready" : "loading",
              errorMessage: null,
            },
            identity.scopeKey,
          );
          if (!activeTab.fileData) {
            void controller.loadFile(identity, activeTab.id, activeTab.path);
          }
        }}
        // 用户要求（2026-12-19 02:15 裁决，LP-0187）：独立预览窗 HTML 预览降级态「浏览器打开」走 /api/workspace/open-browser。
        onOpenExternal={filePath => {
          void openLocalFileInBrowser({
            path: filePath,
            isAndroidContainer: false,
            threadId: identity.threadId ?? null,
            projectId: identity.projectId ?? null,
            request: (endpoint, init) => transport.request(endpoint, init),
            onNotice: (msg, isError) => showToast(msg, { variant: isError ? "error" : "info" }),
          });
        }}
        onReload={() => void controller.openHtmlPreviewTab(identity, activeTab.path, { reloadSeq: (activeTab.htmlPreviewData?.reloadSeq ?? 0) + 1 })}
        onClose={() => {
          store.getState().closeTab(activeTab.id, identity.scopeKey);
        }}
      />
    );
  }
  if (activeTab.kind === "diff") {
    return (
      <DiffDetailView
        tab={activeTab}
        visible
        isDesktopClient={isDesktopClient}
        onToggleWrapLines={() => store.getState().updateTab(activeTab.id, { wrapLines: !activeTab.wrapLines }, identity.scopeKey)}
        onCopyText={onCopyText}
        onRefresh={() =>
          void controller.loadDiff(
            identity,
            activeTab.id,
            { path: activeTab.path, section: (activeTab.section ?? "unstaged") as ReaderDiffSection, repository: activeTab.repository },
            { fresh: true },
          )
        }
      />
    );
  }
  return (
    <FileDetailView
      tab={activeTab}
      authEpoch={store.getState().authEpoch}
      visible
      isDesktopClient={isDesktopClient}
      allowHtmlPreview={allowHtmlPreview}
      onChangeViewMode={(mode: ReaderFileViewMode) => store.getState().updateTab(activeTab.id, { viewMode: mode }, identity.scopeKey)}
      onToggleWrapLines={() => store.getState().updateTab(activeTab.id, { wrapLines: !activeTab.wrapLines }, identity.scopeKey)}
      onToggleSpreadsheetLayout={() =>
        store
          .getState()
          .updateTab(activeTab.id, { spreadsheetLayout: (activeTab.spreadsheetLayout ?? "compact") === "compact" ? "original" : "compact" }, identity.scopeKey)
      }
      onToggleLineNumbers={() => store.getState().updateTab(activeTab.id, { showLineNumbers: activeTab.showLineNumbers === false }, identity.scopeKey)}
      onLoadTextWindow={(req: ReaderFileWindowRequest) => controller.loadFile(identity, activeTab.id, activeTab.path, { window: req })}
      onRequestFormat={(req: ReaderFileFormatRequest) => void controller.loadFile(identity, activeTab.id, activeTab.path, { format: req })}
      // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，未声明 workspaceHtmlPreview 时不暴露 HTML 预览切换回调。
      onOpenHtmlPreview={
        allowHtmlPreview
          ? path => {
              void controller.openHtmlPreviewTab(identity, path);
            }
          : undefined
      }
      onOpenExternalHtml={filePath => {
        void openLocalFileInBrowser({
          path: filePath,
          isAndroidContainer: false,
          threadId: identity.threadId ?? null,
          projectId: identity.projectId ?? null,
          request: (endpoint, init) => transport.request(endpoint, init),
          onNotice: (msg, isError) => showToast(msg, { variant: isError ? "error" : "info" }),
        });
      }}
      onOpenFileLink={(filePath, line) => {
        dispatchStandalonePreviewOpenTab({
          path: filePath,
          line: line ?? null,
          sourceThreadId: identity.threadId ?? undefined,
          sourceProjectId: identity.projectId ?? undefined,
        });
      }}
      onCopyText={onCopyText}
      onCopyCode={onCopyCode}
      onRefresh={() => void controller.loadFile(identity, activeTab.id, activeTab.path)}
      onScrollTopChange={scrollTop => store.getState().setTabScrollTop(activeTab.id, scrollTop, identity.scopeKey)}
    />
  );
}

/**
 * 独立桌面文件/变更预览窗口根应用（供 file-preview.html 挂载）：
 * - 复用 FileDetailView（含 RichFilePreviewers 与 MarkdownView）、DiffDetailView、HtmlPreviewView 与 StateBlock；
 * - 同步禁用非纯 Ctrl+F5 刷新、维护 :root[data-input-modality] 与 Esc 浮层仲裁，零 dangerouslySetInnerHTML。
 */
export function FilePreviewStandaloneApp({ hostDeps = {}, initialTarget, className }: FilePreviewStandaloneAppProps) {
  const [store] = useState<ReaderStoreHook>(() => createReaderStore({ storage: null }));
  const target = useMemo(() => parseStandalonePreviewTarget(initialTarget), [initialTarget]);
  const [bootState, setBootState] = useState<StandaloneBootState>("loading");
  const [bootError, setBootError] = useState("");
  const [retryable, setRetryable] = useState(true);
  const [allowHtmlPreview, setAllowHtmlPreview] = useState(false);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const capabilitiesRef = useRef<StandalonePreviewCapabilities>({
    workspaceFilePreview: false,
    workspaceHtmlPreview: false,
    workspaceChangesLive: false,
    workspaceFilesLive: false,
  });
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
    return activeTabId && sessionTabs ? (sessionTabs.find(t => t.id === activeTabId) ?? null) : null;
  }, [activeTabId, sessionTabs]);

  const targetRef = useRef(target);
  targetRef.current = target;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const previewLoaderRef = useRef<ReturnType<typeof createStandalonePreviewLoader> | null>(null);
  if (!previewLoaderRef.current) {
    previewLoaderRef.current = createStandalonePreviewLoader({
      hasDesktop: () => {
        const deps = hostDepsRef.current;
        return deps.allowNonDesktopPreview === true || isNativeDesktopClient(deps) || typeof readDesktopClientBridge()?.openPreview === "function";
      },
      allowNonDesktop: () => hostDepsRef.current.allowNonDesktopPreview === true,
      getTarget: () => targetRef.current,
      getScopeKey: () => scopeKeyRef.current,
      requestSession: signal => transport.request<PreviewSessionResponse>("/api/session", { method: "GET", timeoutMs: STANDALONE_PREVIEW_TIMEOUT_MS, signal }),
      activateRemoteChannels: deviceId => hostDepsRef.current.activateRemoteChannels?.(deviceId),
      clearRemoteChannels: () => hostDepsRef.current.clearRemoteChannels?.(),
      disposePrevious: () => {
        store.getState().disposeAllSessions();
        setActiveTabId(null);
      },
      openTarget: async (resolvedTarget, resolvedScopeKey, capabilities) => {
        capabilitiesRef.current = capabilities;
        setAllowHtmlPreview(capabilities.workspaceHtmlPreview);
        store.getState().setActiveSessionScope(resolvedScopeKey);
        const identity = { scopeKey: resolvedScopeKey, threadId: resolvedTarget.threadId, projectId: resolvedTarget.projectId };
        return resolvedTarget.kind === "change"
          ? controller.openDiffTab(
              identity,
              { path: resolvedTarget.path, section: resolvedTarget.section ?? "unstaged", repository: resolvedTarget.repository },
              { line: resolvedTarget.line ?? null },
            )
          : controller.openFileTab(identity, resolvedTarget.path, { line: resolvedTarget.line ?? null });
      },
      onState: next => {
        setBootState(next.bootState);
        setBootError(next.bootError);
        setRetryable(next.retryable);
        if (next.bootState !== "ready") return;
        const resolvedScopeKey = scopeKeyRef.current;
        const resolvedTarget = targetRef.current;
        const tabId = next.tabId ?? null;
        // 用户要求（2026-12-18 15:33 & 2026-12-20）：独立预览窗打开 HTML 文件同样默认在同一个 file 标签内展示隔离预览（超 4 MiB 原地降级源码、指定行号临时源码）。
        setActiveTabId(tabId);
        if (resolvedTarget && typeof document !== "undefined") {
          const baseName = resolvedTarget.path.split(/[\\/]/).at(-1) || resolvedTarget.path;
          document.title = `${baseName}${resolvedTarget.kind === "change" ? " · 变更" : ""} · Elves`;
        }
      },
    });
  }

  const loadPreview = useCallback(async () => {
    if (!target || !scopeKey) {
      previewLoaderRef.current?.abort();
      hostDepsRef.current.clearRemoteChannels?.();
      store.getState().disposeAllSessions();
      const deps = hostDepsRef.current;
      const hasDesktop = deps.allowNonDesktopPreview === true || isNativeDesktopClient(deps) || typeof readDesktopClientBridge()?.openPreview === "function";
      if (!hasDesktop) {
        setBootState("permission");
        setBootError("独立预览仅可在 Elves 本机客户端使用。");
        setRetryable(false);
        return;
      }
      setBootState("error");
      setBootError("文件预览参数无效，请从文件或变更列表重新打开。");
      // 按 v0.1.3 基线还原（UIP-0344，对齐 baseline-src/assets/harness/workspace-preview.js:187-206）：
      // 参数无效错误态保留「重试」按钮，同时保持 UIP-0345 居中红边错误卡片容器。
      setRetryable(true);
      return;
    }
    await previewLoaderRef.current?.load();
  }, [scopeKey, store, target]);

  useStandalonePreviewLifecycle({
    bootState,
    controller,
    store,
    hostDepsRef,
    previewLoaderRef,
    loadPreview,
    setBootState,
    setBootError,
  });

  useEffect(() => bindTabSearchPruningToReaderStore(store), [store]);

  useEffect(() => {
    return installLocalFileOpenListener({
      isAndroidContainer: () => false,
      getSelectedThreadId: () => targetRef.current?.threadId ?? null,
      getSelectedProjectId: () => targetRef.current?.projectId ?? null,
      isCreating: () => !targetRef.current?.threadId && Boolean(targetRef.current?.projectId),
      request: (endpoint, init) => transport.request(endpoint, init),
      onNotice: (msg, isError) => showToast(msg, { variant: isError ? "error" : "info" }),
    });
  }, [transport]);

  const copyCommands = useMemo(
    () =>
      createWorkspaceCopyCommands({
        notify: (msg, isError) => showToast(msg, { variant: isError ? "error" : "success" }),
      }),
    [],
  );

  const identity = useMemo(() => (target && scopeKey ? { scopeKey, threadId: target.threadId, projectId: target.projectId } : null), [scopeKey, target]);
  const isMacOverlayWindow = typeof document !== "undefined" && document.documentElement.dataset.platform === "macos";
  const macOverlayTitle = useMemo(() => {
    if (!target) return "文件预览";
    const baseName = target.path.split(/[\\/]/).at(-1) || target.path;
    return target.kind === "change" ? `${baseName} · 变更` : baseName;
  }, [target]);

  return (
    <main
      aria-label="独立文件预览"
      data-slot="elves-file-preview-standalone"
      className={cn("flex h-full min-h-screen w-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]", className)}
    >
      {isMacOverlayWindow ? (
        <div
          data-slot="macos-standalone-titlebar"
          data-tauri-drag-region=""
          className="flex h-9 w-full shrink-0 items-center justify-center border-b border-line bg-side px-20 select-none [-webkit-user-select:none]"
        >
          <span data-tauri-drag-region="" className="truncate text-[12px] font-medium text-fg-secondary">
            {macOverlayTitle}
          </span>
        </div>
      ) : null}
      <StandalonePreviewContent
        bootState={bootState}
        bootError={bootError}
        retryable={retryable}
        activeTab={activeTab}
        identity={identity}
        store={store}
        controller={controller}
        transport={transport}
        allowHtmlPreview={allowHtmlPreview}
        isDesktopClient={isNativeDesktopClient(hostDepsRef.current)}
        onRetry={() => void loadPreview()}
        onCopyText={text => void copyCommands.copyPlainText(text)}
        onCopyCode={copyCommands.copyCode}
      />
      <GlobalTextContextMenu isDesktopClient={() => isNativeDesktopClient(hostDepsRef.current)} />
    </main>
  );
}
