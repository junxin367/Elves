import { useCallback, useEffect, useRef } from "react";
import type { LocalFileMenuOption } from "../engines/markdown";
import type { ReaderController, ReaderTargetIdentity } from "./runtime/readerController";
import type { RuntimeTransport } from "./runtime/runtimeTransport";
import { FILE_MENU_CAPABILITY_CACHE_TTL_MS, OPEN_IN_SUBMENU_WIDTH, type OpenInTargetItem, resolveLocalFileContextActions } from "./shell/openInModel";
import { renderOpenInTargetIcon } from "./shell/WorkspaceHeaderControls";

export interface LocalFileCapabilitySnapshot {
  readonly exists: boolean;
  readonly kind: "file" | "directory" | null;
  readonly outsideWorkspace: boolean | null;
  readonly workspaceRelativePath: string;
  readonly canPreview: boolean;
  readonly canOpenBrowserDesktop: boolean;
  readonly canOpenBrowserAndroid: boolean;
  readonly canReveal: boolean;
  readonly canOpenIn: boolean;
}

export interface UseLocalFileContextMenuParams {
  readonly scopeKey: string | null;
  readonly authEpoch: number;
  readonly readerIdentity: ReaderTargetIdentity;
  readonly workspaceCwd: string;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly workspaceOpenIn: boolean;
  readonly explorerIconFallback?: string | null;
  readonly readOnly: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly transport: RuntimeTransport;
  readonly reader: ReaderController;
  readonly onOpenFile: (path: string, line?: number | null) => void;
  readonly onOpenIndependentWindow?: (path: string, line?: number | null) => void;
  readonly onQuoteFileMention: (path: string, isDir: boolean) => void;
  readonly onCopyText: (value: string) => void;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}

function isAbsoluteFilePath(raw: string): boolean {
  const s = raw.trim();
  return /^([a-z]:[\\/]|\/|\\\\)/i.test(s);
}

function normalizeSlash(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/\/+$/, "");
}

function resolveCopyPaths(rawPath: string, workspaceCwd: string): { readonly fullPath: string; readonly relativePath: string } {
  const cleaned = rawPath.trim().replace(/^\\\\\?\\/, "");
  const base = workspaceCwd.trim().replace(/^\\\\\?\\/, "");
  if (!cleaned) return { fullPath: "", relativePath: "" };
  if (!isAbsoluteFilePath(cleaned)) {
    const rel = cleaned.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
    const sep = base.includes("\\") ? "\\" : "/";
    const full = base ? `${base.replace(/[\\/]+$/, "")}${sep}${rel.replaceAll("/", sep)}` : rel;
    return { fullPath: full, relativePath: rel };
  }
  const normFile = normalizeSlash(cleaned);
  const normBase = normalizeSlash(base);
  if (normBase) {
    const lowerFile = normFile.toLowerCase();
    const lowerBase = normBase.toLowerCase();
    if (lowerFile.startsWith(`${lowerBase}/`)) {
      return { fullPath: cleaned, relativePath: normFile.slice(normBase.length + 1) };
    }
  }
  return { fullPath: cleaned, relativePath: "" };
}

function hasDesktopPreviewBridge(): boolean {
  if (typeof window === "undefined") return false;
  const g = window as unknown as { __ELVES_CLIENT__?: { openPreview?: unknown }; __TAURI__?: { core?: { invoke?: unknown } } };
  // 对齐 6072e9be6 platform.js:232-236：独立窗口桥接必须同时具备 Tauri 原生 invoke 与 __ELVES_CLIENT__.openPreview。
  return typeof g.__TAURI__?.core?.invoke === "function" && typeof g.__ELVES_CLIENT__?.openPreview === "function";
}

function isWideDesktopViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 761px)").matches;
}

function normalizeCapabilityResponse(raw: unknown): LocalFileCapabilitySnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.ok !== true || typeof r.exists !== "boolean" || typeof r.canPreview !== "boolean") return null;
  return {
    exists: r.exists,
    kind: r.kind === "directory" ? "directory" : r.kind === "file" ? "file" : null,
    outsideWorkspace: typeof r.outsideWorkspace === "boolean" ? r.outsideWorkspace : null,
    workspaceRelativePath: typeof r.workspaceRelativePath === "string" ? r.workspaceRelativePath.trim() : "",
    canPreview: r.canPreview,
    canOpenBrowserDesktop: r.canOpenBrowserDesktop === true,
    canOpenBrowserAndroid: r.canOpenBrowserAndroid === true,
    canReveal: r.canReveal === true,
    canOpenIn: r.canOpenIn === true,
  };
}

/**
 * 会话正文内本地文件链接右键菜单控制器（对齐 6072e9be6 features/local-files.js + UI-005）：
 * - 15s 文件能力缓存（/api/workspace/file-capabilities）+ 在途去重 + 悬停/右键按下预热；
 * - 跨端裁剪与固定项顺序：打开文件 → 独立窗口打开 → 浏览器打开 → 在 File Explorer 打开 → 打开方式（178px 预加载子菜单）→ 引用此文件到输入框 → 分隔线 → 复制路径 → 复制相对路径。
 */
export function useLocalFileContextMenu(params: UseLocalFileContextMenuParams) {
  const {
    scopeKey,
    authEpoch,
    readerIdentity,
    workspaceCwd,
    isDesktopClient,
    isAndroidContainer,
    workspaceOpenIn,
    explorerIconFallback,
    readOnly,
    creating,
    selectedThreadId,
    selectedProjectId,
    transport,
    reader,
    onOpenFile,
    onOpenIndependentWindow,
    onQuoteFileMention,
    onCopyText,
    onShowNotice,
  } = params;

  const capCacheRef = useRef<Map<string, { readonly value: LocalFileCapabilitySnapshot; readonly at: number }>>(new Map());
  const capInFlightRef = useRef<Map<string, Promise<LocalFileCapabilitySnapshot | null>>>(new Map());
  const openInCacheRef = useRef<Map<string, readonly OpenInTargetItem[]>>(new Map());

  useEffect(() => {
    capCacheRef.current.clear();
    capInFlightRef.current.clear();
    openInCacheRef.current.clear();
  }, [authEpoch, scopeKey]);

  const buildPayload = useCallback(
    (path: string): Record<string, unknown> | null => {
      const clean = path.trim();
      if (!clean) return null;
      if (!creating && selectedThreadId) return { threadId: selectedThreadId, path: clean };
      if (creating && selectedProjectId) return { projectId: selectedProjectId, path: clean };
      return null;
    },
    [creating, selectedProjectId, selectedThreadId],
  );

  const probeCapabilities = useCallback(
    async (path: string): Promise<LocalFileCapabilitySnapshot | null> => {
      const key = `${scopeKey ?? ""}::${path}`;
      const hit = capCacheRef.current.get(key);
      if (hit && Date.now() - hit.at < FILE_MENU_CAPABILITY_CACHE_TTL_MS) return hit.value;
      const inflight = capInFlightRef.current.get(key);
      if (inflight) return inflight;
      const body = buildPayload(path);
      if (!body) return null;
      const req = transport
        .request<Record<string, unknown>>("/api/workspace/file-capabilities", { method: "POST", body })
        .then(raw => {
          const parsed = normalizeCapabilityResponse(raw);
          if (parsed) capCacheRef.current.set(key, { value: parsed, at: Date.now() });
          return parsed;
        })
        .catch(() => null)
        .finally(() => {
          if (capInFlightRef.current.get(key) === req) capInFlightRef.current.delete(key);
        });
      capInFlightRef.current.set(key, req);
      return req;
    },
    [buildPayload, scopeKey, transport],
  );

  const prefetchFileContextMenu = useCallback(
    (path: string) => {
      if (!scopeKey || !path.trim()) return;
      void probeCapabilities(path);
      if (isDesktopClient && workspaceOpenIn) {
        void reader
          .loadOpenInTargets(readerIdentity, path)
          .then(res => {
            openInCacheRef.current.set(`${scopeKey}::${path}`, res.targets);
          })
          .catch(() => {});
      }
    },
    [isDesktopClient, probeCapabilities, reader, readerIdentity, scopeKey, workspaceOpenIn],
  );

  const openBrowser = useCallback(
    (path: string) => {
      const body = buildPayload(path);
      if (!body) return;
      void transport.request("/api/workspace/open-browser", { method: "POST", body }).catch(err => {
        onShowNotice(err instanceof Error ? err.message : "无法在浏览器中打开文件", true);
      });
    },
    [buildPayload, onShowNotice, transport],
  );

  const mapOpenInTargetsToSubmenu = useCallback(
    (path: string, targets: readonly OpenInTargetItem[]): readonly LocalFileMenuOption[] => {
      const visibleTargets = targets.filter(item => item.target !== "fileManager" && item.target !== "explorer");
      if (visibleTargets.length === 0) {
        return [{ value: "open-with-empty", label: "未检测到可用应用", disabled: true }];
      }
      return visibleTargets.map(target => ({
        value: `open-with-${target.target}`,
        label: target.label,
        iconNode: renderOpenInTargetIcon(target, "size-[1em]", explorerIconFallback),
        disabled: target.disabled === true,
        action: () => {
          void reader.openInApplication(readerIdentity, target.target, { path }).catch(err => {
            onShowNotice(err instanceof Error ? err.message : "无法打开应用", true);
          });
        },
      }));
    },
    [explorerIconFallback, onShowNotice, reader, readerIdentity],
  );

  const getFileMenuOptions = useCallback(
    (path: string, line: number | null): readonly LocalFileMenuOption[] => {
      if (!scopeKey || !path.trim()) return [];
      const capHit = capCacheRef.current.get(`${scopeKey}::${path}`);
      const cap = capHit && Date.now() - capHit.at < FILE_MENU_CAPABILITY_CACHE_TTL_MS ? capHit.value : null;
      const isDirectory = cap?.kind === "directory";
      const { fullPath, relativePath } = resolveCopyPaths(path, workspaceCwd);
      const quotePath = cap?.outsideWorkspace !== true ? cap?.workspaceRelativePath || relativePath : "";
      const hasDistinctRelative = Boolean(relativePath && relativePath !== fullPath);
      const showDesktopOpenIn = isDesktopClient && workspaceOpenIn && (cap ? cap.canOpenIn || cap.canReveal : true);

      const { actions, showSeparatorBeforeCopy } = resolveLocalFileContextActions({
        isDesktopClient,
        isWideDesktop: isWideDesktopViewport(),
        isAndroid: isAndroidContainer,
        workspaceOpenIn: showDesktopOpenIn,
        isDirectory,
        canOpenFile: cap ? cap.canPreview : !isDirectory,
        canOpenWindow: Boolean(onOpenIndependentWindow && hasDesktopPreviewBridge() && (cap ? cap.canPreview : !isDirectory)),
        canOpenBrowser: cap ? (isAndroidContainer ? cap.canOpenBrowserAndroid : cap.canOpenBrowserDesktop) : !isDirectory,
        canQuote: !readOnly && Boolean(quotePath),
        hasAbsolutePath: Boolean(fullPath),
        hasRelativePath: hasDistinctRelative,
        scopeMatchesCurrent: Boolean(scopeKey),
      });

      const options: LocalFileMenuOption[] = [];
      let copySeparatorInserted = false;

      for (const act of actions) {
        const separatorBefore = act.section === "copy" && showSeparatorBeforeCopy && !copySeparatorInserted;
        if (separatorBefore) copySeparatorInserted = true;

        switch (act.id) {
          case "open-file":
            options.push({
              value: "openFile",
              label: act.label,
              icon: "folder",
              action: () => onOpenFile(path, line),
            });
            break;
          case "open-window":
            options.push({
              value: "openWindow",
              label: act.label,
              icon: "window",
              action: () => onOpenIndependentWindow?.(path, line),
            });
            break;
          case "open-browser":
            options.push({
              value: "openBrowser",
              label: act.label,
              icon: "globe",
              action: () => openBrowser(path),
            });
            break;
          case "open-explorer":
            if (cap && !cap.canReveal) break;
            options.push({
              value: "openExplorer",
              label: act.label,
              iconNode: renderOpenInTargetIcon({ target: "fileManager", label: "File Explorer" }, "size-[1em]", explorerIconFallback),
              action: () => {
                void reader.openInApplication(readerIdentity, "fileManager", { path }).catch(err => {
                  onShowNotice(err instanceof Error ? err.message : "无法在 File Explorer 中打开", true);
                });
              },
            });
            break;
          case "open-with": {
            if (cap && !cap.canOpenIn) break;
            const cacheKey = `${scopeKey}::${path}`;
            options.push({
              value: "openWith",
              label: act.label,
              icon: "externalLink",
              preloadSubmenu: true,
              submenuKey: cacheKey,
              submenuWidth: OPEN_IN_SUBMENU_WIDTH,
              submenuAutoWidth: false,
              peekSubmenu: () => {
                const cached = openInCacheRef.current.get(cacheKey);
                return cached ? mapOpenInTargetsToSubmenu(path, cached) : null;
              },
              loadSubmenu: async () => {
                const res = await reader.loadOpenInTargets(readerIdentity, path);
                openInCacheRef.current.set(cacheKey, res.targets);
                return mapOpenInTargetsToSubmenu(path, res.targets);
              },
            });
            break;
          }
          case "quote-file":
            options.push({
              value: "quoteFile",
              label: act.label,
              icon: "quote",
              action: () => onQuoteFileMention(quotePath, isDirectory),
            });
            break;
          case "copy-path":
            options.push({
              value: "copyPath",
              label: act.label,
              icon: "copy",
              separatorBefore,
              action: () => onCopyText(fullPath),
            });
            break;
          case "copy-relative-path":
            options.push({
              value: "copyRelativePath",
              label: act.label,
              icon: "copy",
              separatorBefore,
              action: () => onCopyText(relativePath),
            });
            break;
        }
      }
      return options;
    },
    [
      explorerIconFallback,
      isAndroidContainer,
      isDesktopClient,
      mapOpenInTargetsToSubmenu,
      onCopyText,
      onOpenFile,
      onOpenIndependentWindow,
      onQuoteFileMention,
      onShowNotice,
      openBrowser,
      readOnly,
      reader,
      readerIdentity,
      scopeKey,
      workspaceCwd,
      workspaceOpenIn,
    ],
  );

  return {
    getFileMenuOptions,
    prefetchFileContextMenu,
    openBrowser,
  };
}
