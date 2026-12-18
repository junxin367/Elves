import { COMPACT_CONTEXT_MENU_MIN_WIDTH, ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, copyText as copyClipboardText } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OPEN_IN_SUBMENU_WIDTH } from "../shell/openInModel";
import { renderOpenInTargetIcon } from "../shell/WorkspaceHeaderControls";
import { isHtmlFilePath, normalizeReaderPath } from "./readerModels";
import type { OpenInAppTarget, ReaderFileContextTarget } from "./readerTypes";

/*
 * 工作区文件树与变更列表右键菜单（对齐 features/local-files.js 与 object-capabilities.js）：
 * - 用户要求“文件”与“变更”右键/手机长按复用会话同款右键菜单，PC 和安卓独立窗口入口由底层按文件类型与平台自动控制；
 * - 基于 @elves/ui ContextMenu：PC 端自绘紧凑菜单（0ms 开 / 120ms 退场），手机/Android 透传平台标志保留原生体验；
 * - 跨端裁剪：远程 PC / 手机 / PWA / Android 自动隐藏「独立窗口打开」「定位所在文件夹」「打开方式」，不置灰占位；
 * - 支持 openInApps 60ms 悬停防抖异步预热与打开菜单时按需补拉，防止右键弹窗卡顿。
 */

const HOVER_PREFETCH_DELAY_MS = 60;

export interface OpenInAppsCacheEntry {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly targets: ReadonlyArray<OpenInAppTarget>;
  readonly errorMessage?: string;
}

export function buildOpenInTargetCacheKey(target: ReaderFileContextTarget): string {
  return JSON.stringify([
    target.kind,
    normalizeReaderPath(target.path),
    normalizeReaderPath(target.repository),
    target.sourceThreadId ?? "",
    target.sourceProjectId ?? "",
  ]);
}

/**
 * 管理文件右键「打开方式（IDE/终端/默认应用）」列表的异步预热与按目标缓存：
 * - 鼠标悬停行项 60ms 防抖预热，划走立即取消；
 * - 右键打开时若尚未命中缓存则立即补拉并自动刷新二级子菜单。
 */
export function useOpenInAppsPrefetch({
  enabled,
  onLoadOpenInApps,
  authEpoch,
}: {
  readonly enabled: boolean;
  readonly onLoadOpenInApps?: (target: ReaderFileContextTarget, signal: AbortSignal) => Promise<ReadonlyArray<OpenInAppTarget>>;
  readonly authEpoch?: number;
}) {
  const [cache, setCache] = useState<Readonly<Record<string, OpenInAppsCacheEntry>>>({});
  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Map<string, AbortController>>(new Map());

  const cancelAllInFlight = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    for (const controller of inFlightRef.current.values()) {
      controller.abort();
    }
    inFlightRef.current.clear();
  }, []);

  // 更换授权纪元时立即清缓存并中止所有预热请求；按 v0.1.3 基线还原（UIP-0003 / UIP-0237 / UIP-0299 / UIP-0305），
  // 跳过首次挂载无意义重置且空缓存不写入新对象引用，避免在 pagehide / 重载链路中放大重渲染并触发 React #185。
  const prevAuthEpochRef = useRef(authEpoch);
  useEffect(() => {
    if (prevAuthEpochRef.current === authEpoch) return;
    prevAuthEpochRef.current = authEpoch;
    cancelAllInFlight();
    setCache(prev => (Object.keys(prev).length === 0 ? prev : {}));
  }, [authEpoch, cancelAllInFlight]);

  useEffect(() => () => cancelAllInFlight(), [cancelAllInFlight]);

  const loadNow = useCallback(
    (target: ReaderFileContextTarget) => {
      // 对齐 v0.1.3 基线 local-files.js:225-233 与后端 fs_policy.rs:182：目录不支持文件级 /api/workspace/open-in-targets，禁止对目录发起预热避免无意义 422。
      if (!enabled || !onLoadOpenInApps || target.kind === "directory") return;
      const key = buildOpenInTargetCacheKey(target);
      const existing = cacheRef.current[key];
      if (existing && (existing.status === "ready" || existing.status === "loading")) return;
      if (inFlightRef.current.has(key)) return;

      const controller = new AbortController();
      inFlightRef.current.set(key, controller);
      setCache(prev => ({
        ...prev,
        [key]: { status: "loading", targets: prev[key]?.targets ?? [] },
      }));

      void Promise.resolve(onLoadOpenInApps(target, controller.signal))
        .then(targets => {
          if (controller.signal.aborted) return;
          const valid = (Array.isArray(targets) ? targets : []).filter(
            item => item && typeof item.target === "string" && typeof item.label === "string" && item.available !== false,
          );
          setCache(prev => ({
            ...prev,
            [key]: { status: "ready", targets: valid },
          }));
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : String(error || "读取可用应用失败");
          setCache(prev => ({
            ...prev,
            [key]: { status: "error", targets: [], errorMessage: message },
          }));
        })
        .finally(() => {
          if (inFlightRef.current.get(key) === controller) {
            inFlightRef.current.delete(key);
          }
        });
    },
    [enabled, onLoadOpenInApps],
  );

  const scheduleHoverPrefetch = useCallback(
    (target: ReaderFileContextTarget) => {
      if (!enabled || !onLoadOpenInApps || target.kind === "directory") return;
      if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null;
        loadNow(target);
      }, HOVER_PREFETCH_DELAY_MS);
    },
    [enabled, loadNow, onLoadOpenInApps],
  );

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const getEntry = useCallback(
    (target: ReaderFileContextTarget | null): OpenInAppsCacheEntry | null => {
      if (!target) return null;
      return cache[buildOpenInTargetCacheKey(target)] ?? null;
    },
    [cache],
  );

  return {
    loadNow,
    scheduleHoverPrefetch,
    cancelHoverPrefetch,
    getEntry,
  };
}

function renderAppIcon(app: OpenInAppTarget) {
  return renderOpenInTargetIcon(app, "size-[1em]");
}

export interface ReaderFileContextMenuProps {
  readonly open: boolean;
  readonly anchorPoint: ContextMenuPoint | null;
  readonly target: ReaderFileContextTarget | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly allowHtmlPreview?: boolean;
  /** 静态或动态预热的本机外部应用/IDE/终端列表 */
  readonly openInApps?: ReadonlyArray<OpenInAppTarget>;
  readonly openInAppsEntry?: OpenInAppsCacheEntry | null;
  readonly resolveAbsolutePath?: (target: ReaderFileContextTarget) => string | null;
  readonly onOpenInRightTab?: (target: ReaderFileContextTarget) => void;
  readonly onOpenHtmlPreview?: (target: ReaderFileContextTarget) => void;
  readonly onOpenIndependentWindow?: (target: ReaderFileContextTarget) => void;
  readonly onOpenInApp?: (target: ReaderFileContextTarget, app: OpenInAppTarget) => void;
  readonly onRevealInFolder?: (target: ReaderFileContextTarget) => void;
  readonly onQuoteTarget?: (target: ReaderFileContextTarget) => void;
  readonly onCopyText?: (text: string) => void;
}

export function ReaderFileContextMenu({
  open,
  anchorPoint,
  target,
  onOpenChange,
  isDesktopClient = false,
  isAndroidContainer = false,
  allowHtmlPreview = true,
  openInApps,
  openInAppsEntry,
  resolveAbsolutePath,
  onOpenInRightTab,
  onOpenHtmlPreview,
  onOpenIndependentWindow,
  onOpenInApp,
  onRevealInFolder,
  onQuoteTarget,
  onCopyText,
}: ReaderFileContextMenuProps) {
  const copyText = useCallback(
    (value: string) => {
      if (!value) return;
      if (onCopyText) {
        onCopyText(value);
        return;
      }
      void copyClipboardText(value);
    },
    [onCopyText],
  );

  const items = useMemo<ReadonlyArray<ContextMenuItem>>(() => {
    if (!target) return [];
    const normalizedRel = normalizeReaderPath(target.path);
    const displayRel = target.repository ? `${normalizeReaderPath(target.repository)}/${normalizedRel}` : normalizedRel;
    const absolutePath = (target.absolutePath ?? resolveAbsolutePath?.(target) ?? "").trim();
    const isDir = target.kind === "directory";
    const allowDesktopHostActions = isDesktopClient && !isAndroidContainer;

    const openItems: ContextMenuItem[] = [];

    if (!isDir && onOpenInRightTab) {
      openItems.push({
        id: "open-in-right-tab",
        label: target.kind === "change" ? "在右侧标签查看差异" : "在右侧新标签打开",
        icon: <Icon name={target.kind === "change" ? "edit" : "file"} size={14} />,
        onSelect: () => onOpenInRightTab(target),
      });
    }

    if (target.kind === "file" && allowHtmlPreview && isHtmlFilePath(normalizedRel) && onOpenHtmlPreview) {
      openItems.push({
        id: "open-html-preview",
        label: "在安全沙盒预览",
        icon: <Icon name="globe" size={14} />,
        onSelect: () => onOpenHtmlPreview(target),
      });
    }

    if (!isDir && allowDesktopHostActions && onOpenIndependentWindow) {
      openItems.push({
        id: "open-independent-window",
        label: "在独立窗口打开",
        icon: <Icon name="externalLink" size={14} />,
        onSelect: () => onOpenIndependentWindow(target),
      });
    }

    if (allowDesktopHostActions && onRevealInFolder) {
      openItems.push({
        id: "reveal-in-folder",
        label: "定位所在文件夹",
        icon: <Icon name="folder" size={14} />,
        onSelect: () => onRevealInFolder(target),
      });
    }

    if (!isDir && allowDesktopHostActions && onOpenInApp) {
      const resolvedTargets = openInAppsEntry?.status === "ready" ? openInAppsEntry.targets : (openInApps ?? []);
      let submenuItems: ContextMenuItem[];
      if (openInAppsEntry?.status === "loading" && resolvedTargets.length === 0) {
        submenuItems = [{ id: "open-in-loading", label: "正在检测本地应用…", disabled: true }];
      } else if (openInAppsEntry?.status === "error" && resolvedTargets.length === 0) {
        submenuItems = [{ id: "open-in-error", label: openInAppsEntry.errorMessage || "应用列表加载失败", disabled: true }];
      } else if (resolvedTargets.length === 0) {
        submenuItems = [{ id: "open-in-empty", label: "未检测到可用应用", disabled: true }];
      } else {
        submenuItems = resolvedTargets.map(app => ({
          id: `open-in-app-${app.target}`,
          label: app.label,
          icon: renderAppIcon(app),
          onSelect: () => onOpenInApp(target, app),
        }));
      }

      openItems.push({
        id: "open-in-apps",
        label: "在本地应用/IDE/终端打开",
        icon: <Icon name="laptop" size={14} />,
        submenuWidth: OPEN_IN_SUBMENU_WIDTH,
        submenuAutoWidth: false,
        submenu: submenuItems,
      });
    }

    if (onQuoteTarget) {
      openItems.push({
        id: "quote-target",
        label: isDir ? "引用此目录到输入框" : "引用此文件到输入框",
        icon: <Icon name="link" size={14} />,
        separatorBefore: openItems.length > 0,
        onSelect: () => onQuoteTarget(target),
      });
    }

    const copyItems: ContextMenuItem[] = [];
    if (displayRel) {
      copyItems.push({
        id: "copy-relative-path",
        label: "复制相对路径",
        icon: <Icon name="copy" size={14} />,
        separatorBefore: openItems.length > 0,
        onSelect: () => copyText(displayRel),
      });
    }
    if (absolutePath && absolutePath !== displayRel) {
      copyItems.push({
        id: "copy-absolute-path",
        label: "复制绝对路径",
        icon: <Icon name="copy" size={14} />,
        separatorBefore: openItems.length > 0 && copyItems.length === 0,
        onSelect: () => copyText(absolutePath),
      });
    }

    return [...openItems, ...copyItems];
  }, [
    allowHtmlPreview,
    copyText,
    isAndroidContainer,
    isDesktopClient,
    onOpenHtmlPreview,
    onOpenInApp,
    onOpenInRightTab,
    onOpenIndependentWindow,
    onQuoteTarget,
    onRevealInFolder,
    openInApps,
    openInAppsEntry,
    resolveAbsolutePath,
    target,
  ]);

  return (
    <ContextMenu
      items={items}
      open={open && items.length > 0}
      anchorPoint={anchorPoint}
      minWidth={COMPACT_CONTEXT_MENU_MIN_WIDTH}
      onOpenChange={onOpenChange}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      ariaLabel="工作区文件操作菜单"
    />
  );
}
