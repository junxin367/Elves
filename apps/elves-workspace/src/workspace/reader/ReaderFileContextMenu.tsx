import {
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
  Icon,
  type IconName,
  copyText as copyClipboardText,
} from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildWorkspaceTargetMenuDescriptors } from "../../../../../assets/harness/core/object-capabilities.js";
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

// 用户要求仅 Elves 本机桌面客户端宽屏（>760px）显示“独立窗口打开”；远程 PC、手机、PWA 与 Android 均不展示此项。（LP-0608 按 6072e9be6 恢复）
function isWideDesktopViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 761px)").matches;
}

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
  onPeekOpenInApps,
  authEpoch,
}: {
  readonly enabled: boolean;
  readonly onLoadOpenInApps?: (
    target: ReaderFileContextTarget,
    signal: AbortSignal,
    opts?: { readonly force?: boolean },
  ) => Promise<ReadonlyArray<OpenInAppTarget>>;
  readonly onPeekOpenInApps?: (target: ReaderFileContextTarget) => ReadonlyArray<OpenInAppTarget> | null;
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
    (target: ReaderFileContextTarget, opts?: { readonly force?: boolean }) => {
      // 对齐 v0.1.3 基线 local-files.js:225-233 与后端 fs_policy.rs:182：目录不支持文件级 /api/workspace/open-in-targets，禁止对目录发起预热避免无意义 422。
      if (!enabled || !onLoadOpenInApps || target.kind === "directory") return;
      const key = buildOpenInTargetCacheKey(target);
      const existing = cacheRef.current[key];
      if (!opts?.force && existing && (existing.status === "ready" || existing.status === "loading")) return;
      if (inFlightRef.current.has(key)) {
        if (!opts?.force) return;
        inFlightRef.current.get(key)?.abort();
        inFlightRef.current.delete(key);
      }

      const controller = new AbortController();
      inFlightRef.current.set(key, controller);
      const peekedTargets = opts?.force ? null : onPeekOpenInApps?.(target);
      setCache(prev => ({
        ...prev,
        [key]: { status: "loading", targets: opts?.force ? [] : prev[key]?.targets?.length ? prev[key].targets : (peekedTargets ?? []) },
      }));

      void Promise.resolve(onLoadOpenInApps(target, controller.signal, opts))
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
    [enabled, onLoadOpenInApps, onPeekOpenInApps],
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
      const hit = cache[buildOpenInTargetCacheKey(target)];
      if (hit) return hit;
      const peeked = onPeekOpenInApps?.(target);
      if (peeked && peeked.length > 0) {
        return { status: "loading", targets: peeked };
      }
      return null;
    },
    [cache, onPeekOpenInApps],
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

// 按 6072e9be6 恢复（LP-0731 / LP-0167）：旧位置 assets/harness/features/sidebar/actions.js:540；
// 文件树与变更列表右键菜单无障碍标签按目标相对路径生成「<相对路径> 文件操作」。
export function buildReaderFileContextMenuAriaLabel(target: ReaderFileContextTarget | null | undefined): string {
  if (!target) return "工作区文件操作菜单";
  const normalizedRel = normalizeReaderPath(target.path);
  const displayRel = target.repository ? `${normalizeReaderPath(target.repository)}/${normalizedRel}` : normalizedRel;
  return displayRel ? `${displayRel} 文件操作` : "工作区文件操作菜单";
}

interface ReaderFileContextMenuSharedOptions {
  readonly target: ReaderFileContextTarget | null;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  /** 按 6072e9be6 恢复（LP-0167）：显式标明本机桌面原生窗口桥是否就绪；false 时隐藏独立窗口与宿主本地打开项。 */
  readonly hasNativePreviewBridge?: boolean;
  readonly allowHtmlPreview?: boolean;
  readonly readOnly?: boolean;
  readonly canOpenBrowser?: boolean;
  readonly targetSize?: number | null;
  readonly targetCapabilities?: Record<string, unknown> | null;
  readonly outsideWorkspace?: boolean;
  readonly supportsDelete?: boolean;
  /** 静态或动态预热的本机外部应用/IDE/终端列表 */
  readonly openInApps?: ReadonlyArray<OpenInAppTarget>;
  readonly openInAppsEntry?: OpenInAppsCacheEntry | null;
  readonly resolveAbsolutePath?: (target: ReaderFileContextTarget) => string | null;
  readonly onOpenInRightTab?: (target: ReaderFileContextTarget) => void;
  readonly onOpenChangeTarget?: (target: ReaderFileContextTarget) => void;
  readonly onOpenHtmlPreview?: (target: ReaderFileContextTarget) => void;
  readonly onOpenBrowser?: (target: ReaderFileContextTarget) => void;
  readonly onOpenIndependentWindow?: (target: ReaderFileContextTarget) => void;
  readonly onOpenInApp?: (target: ReaderFileContextTarget, app: OpenInAppTarget) => void;
  readonly onRetryOpenInApps?: (target: ReaderFileContextTarget) => void;
  readonly onRevealInFolder?: (target: ReaderFileContextTarget) => void;
  readonly onRevealInTree?: (target: ReaderFileContextTarget) => void;
  readonly onQuoteTarget?: (target: ReaderFileContextTarget) => void;
  readonly onDeleteTarget?: (target: ReaderFileContextTarget) => void;
}

export interface ReaderFileContextMenuProps extends ReaderFileContextMenuSharedOptions {
  readonly open: boolean;
  readonly anchorPoint: ContextMenuPoint | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCopyText?: (text: string) => void;
}

export interface BuildReaderFileContextMenuItemsParams extends ReaderFileContextMenuSharedOptions {
  readonly copyText: (value: string) => void;
}

function createDescriptorMenuItem(
  desc: { readonly label: string; readonly separatorBefore?: boolean; readonly action?: () => void },
  id: string,
  iconName: IconName,
  options?: { readonly danger?: boolean; readonly includeSeparator?: boolean },
): ContextMenuItem {
  return {
    id,
    label: desc.label,
    icon: <Icon name={iconName} size={14} />,
    ...(options?.danger ? { danger: true } : {}),
    ...(options?.includeSeparator && desc.separatorBefore === true ? { separatorBefore: true } : {}),
    onSelect: () => desc.action?.(),
  };
}

// 用户要求（UI-005）：不适用当前文件或场景的菜单项直接隐藏（不置灰占位），复制区上方无打开项时不渲染悬空分隔线。（LP-0186 / LP-0411 / LP-0414 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0411 / LP-0414）：旧位置 assets/harness/core/object-capabilities.js:649-1015；
// 文件树与变更列表右键菜单唯一委托 core/object-capabilities.js::buildWorkspaceTargetMenuDescriptors，直接消费 desc.label 标准文案与分隔线，
// 覆盖格式白名单、变更删除态（status="D"）、只读远程、工作区外、Android >4MiB、PDF >32MiB 与位图/Office >64MiB。
export function buildReaderFileContextMenuItems({
  target,
  isDesktopClient = false,
  isAndroidContainer = false,
  hasNativePreviewBridge,
  // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，默认关闭 HTML 隔离预览。
  allowHtmlPreview = false,
  readOnly = false,
  canOpenBrowser = true,
  targetSize = null,
  targetCapabilities = null,
  outsideWorkspace = false,
  supportsDelete = false,
  openInApps,
  openInAppsEntry,
  resolveAbsolutePath,
  onOpenInRightTab,
  onOpenChangeTarget,
  onOpenHtmlPreview,
  onOpenBrowser,
  onOpenIndependentWindow,
  onOpenInApp,
  onRetryOpenInApps,
  onRevealInFolder,
  onRevealInTree,
  onQuoteTarget,
  onDeleteTarget,
  copyText,
}: BuildReaderFileContextMenuItemsParams): ReadonlyArray<ContextMenuItem> {
  if (!target) return [];
  const normalizedRel = normalizeReaderPath(target.path);
  const displayRel = target.repository ? `${normalizeReaderPath(target.repository)}/${normalizedRel}` : normalizedRel;
  const absolutePath = (target.absolutePath ?? resolveAbsolutePath?.(target) ?? "").trim();
  const isDir = target.kind === "directory";
  // 按 6072e9be6 恢复（LP-0167）：旧位置 scripts/harness-ui-state/03-files-subagents-filters.case.mjs:1274-1375；
  // 仅本机桌面端且具备原生桥接（未显式声明 hasNativePreviewBridge=false）时开放独立窗口与本机宿主项。
  const allowDesktopHostActions = isDesktopClient && !isAndroidContainer && hasNativePreviewBridge !== false;
  const extTarget = target as ReaderFileContextTarget & {
    readonly size?: number | null;
    readonly capabilities?: Record<string, unknown> | null;
    readonly outsideWorkspace?: boolean;
  };
  const resolvedSize = typeof targetSize === "number" ? targetSize : typeof extTarget.size === "number" ? extTarget.size : null;
  const resolvedCaps = targetCapabilities ?? extTarget.capabilities ?? null;
  const resolvedOutsideWorkspace = outsideWorkspace || extTarget.outsideWorkspace === true;

  let openInSubmenuItems: ContextMenuItem[] | null = null;
  if (!isDir && allowDesktopHostActions && onOpenInApp) {
    // 按 6072e9be6 恢复（LP-0263）：loading 态命中同工作区通用编辑器共享缓存（排除 defaultApp）时直接零闪现展示通用编辑器，后台返回后再补齐完整目标。
    const resolvedTargets =
      openInAppsEntry?.status === "ready"
        ? openInAppsEntry.targets
        : openInAppsEntry?.status === "loading" && openInAppsEntry.targets.length > 0
          ? openInAppsEntry.targets
          : (openInApps ?? []);
    if (openInAppsEntry?.status === "loading" && resolvedTargets.length === 0) {
      openInSubmenuItems = [{ id: "open-in-loading", label: "正在检测本地应用…", disabled: true }];
    } else if (openInAppsEntry?.status === "error" && resolvedTargets.length === 0) {
      // 按 6072e9be6 恢复（LP-0821）：旧位置 assets/harness/ui/popup.js:876-891；
      // 文件已不存在时渲染禁用态「文件不存在或已删除」，其余错误渲染可点击「重新加载打开方式」（keepOpen: true）并重发请求。
      const errMsg = openInAppsEntry.errorMessage || "";
      if (/文件不存在或已(?:被)?删除/u.test(errMsg)) {
        openInSubmenuItems = [{ id: "open-in-missing", label: "文件不存在或已删除", disabled: true }];
      } else {
        openInSubmenuItems = [
          {
            id: "open-in-retry",
            label: "重新加载打开方式",
            description: errMsg || "读取失败，请重试",
            keepOpen: true,
            onSelect: () => onRetryOpenInApps?.(target),
          },
        ];
      }
    } else if (resolvedTargets.length === 0) {
      openInSubmenuItems = [{ id: "open-in-empty", label: "未检测到可用应用", disabled: true }];
    } else {
      openInSubmenuItems = resolvedTargets.map(app => ({
        id: `open-in-app-${app.target}`,
        label: app.label,
        icon: renderAppIcon(app),
        onSelect: () => onOpenInApp(target, app),
      }));
    }
  }

  const descriptors = buildWorkspaceTargetMenuDescriptors(
    {
      path: normalizedRel,
      fullPath: absolutePath,
      relativePath: displayRel && displayRel !== absolutePath ? displayRel : absolutePath ? "" : displayRel,
      kind: target.kind,
      status: target.status ?? target.changeEntry?.status ?? "",
      size: resolvedSize,
      outsideWorkspace: resolvedOutsideWorkspace,
      capabilities: (resolvedCaps ?? undefined) as Record<string, unknown> | undefined,
    },
    {
      valid: true,
      readOnly,
      android: isAndroidContainer,
      isDesktop: allowDesktopHostActions,
      isRemote: !isDesktopClient && !isAndroidContainer,
      canOpenFile: !isDir && Boolean(onOpenInRightTab),
      canOpenChange: target.kind === "change" && Boolean(onOpenChangeTarget || onOpenInRightTab),
      // 按 6072e9be6 恢复（LP-0608）：旧位置 assets/harness/features/local-files.js:173-177；窄屏（<=760px）不展示独立窗口入口。
      showIndependentWindow: !isDir && allowDesktopHostActions && isWideDesktopViewport() && Boolean(onOpenIndependentWindow),
      canOpenIndependentWindow: !isDir && allowDesktopHostActions && isWideDesktopViewport() && Boolean(onOpenIndependentWindow),
      canOpenBrowser: Boolean(onOpenBrowser) && canOpenBrowser,
      supportsOpenIn: Boolean(openInSubmenuItems),
      supportsRevealInExplorer: allowDesktopHostActions && Boolean(onRevealInFolder),
      supportsDelete: supportsDelete && Boolean(onDeleteTarget),
      canQuote: !readOnly && Boolean(onQuoteTarget),
    },
    {
      onOpenFile: !isDir && onOpenInRightTab && !(target.kind === "change" && onOpenChangeTarget) ? () => onOpenInRightTab(target) : undefined,
      onOpenChange: target.kind === "change" && onOpenChangeTarget ? () => onOpenChangeTarget(target) : undefined,
      onOpenIndependentWindow: !isDir && onOpenIndependentWindow ? () => onOpenIndependentWindow(target) : undefined,
      onOpenBrowser: onOpenBrowser ? () => onOpenBrowser(target) : undefined,
      onRevealInExplorer: onRevealInFolder ? () => onRevealInFolder(target) : undefined,
      onOpenInExternal: openInSubmenuItems ? () => {} : undefined,
      onQuote: onQuoteTarget ? () => onQuoteTarget(target) : undefined,
      onCopyPath: value => copyText(value),
      onCopyRelativePath: value => copyText(value),
      onDelete: onDeleteTarget ? () => onDeleteTarget(target) : undefined,
    },
  );

  const items: ContextMenuItem[] = [];

  for (const desc of descriptors) {
    switch (desc.value) {
      case "openFile":
      case "openChange":
        // 按 6072e9be6 恢复（LP-0304）：严格保持 object-capabilities.js 的 8 项顺序，不插入冗余「在安全沙盒预览」项（点击「打开文件」对 HTML 已自动按 allowHtmlPreview 进入隔离预览）。
        items.push(createDescriptorMenuItem(desc, "open-in-right-tab", target.kind === "change" ? "edit" : "file"));
        break;
      case "openPreviewWindow":
        items.push(createDescriptorMenuItem(desc, "open-independent-window", "externalLink"));
        break;
      case "openBrowser":
        items.push(createDescriptorMenuItem(desc, "open-browser", "globe"));
        break;
      case "revealFile":
        items.push(createDescriptorMenuItem(desc, "reveal-in-folder", "folder"));
        break;
      case "openIn":
        if (openInSubmenuItems) {
          items.push({
            id: "open-in-apps",
            label: desc.label,
            icon: <Icon name="laptop" size={14} />,
            submenuWidth: OPEN_IN_SUBMENU_WIDTH,
            submenuAutoWidth: false,
            submenu: openInSubmenuItems,
          });
        }
        break;
      case "quoteFile":
        items.push(createDescriptorMenuItem(desc, "quote-target", "link"));
        break;
      case "copyPath":
        items.push(createDescriptorMenuItem(desc, "copy-absolute-path", "copy", { includeSeparator: true }));
        break;
      case "copyRelativePath":
        items.push(createDescriptorMenuItem(desc, "copy-relative-path", "copy", { includeSeparator: true }));
        break;
      case "deleteTarget":
        items.push(createDescriptorMenuItem(desc, "delete-target", "trash", { danger: true, includeSeparator: true }));
        break;
    }
  }

  if (target.revealTabId && onRevealInTree && !resolvedOutsideWorkspace && normalizedRel) {
    const insertAt = items.findIndex(item => item.id === "quote-target" || item.id === "copy-absolute-path" || item.id === "copy-relative-path");
    const revealItem: ContextMenuItem = {
      id: "reveal-in-tree",
      label: "在文件树中定位",
      icon: <Icon name="folder" size={14} />,
      onSelect: () => onRevealInTree(target),
    };
    if (insertAt >= 0) items.splice(insertAt, 0, revealItem);
    else items.push(revealItem);
  }

  return items;
}

export function ReaderFileContextMenu(props: ReaderFileContextMenuProps) {
  const { open, anchorPoint, onOpenChange, onCopyText, ...menuOptions } = props;
  const { target, isDesktopClient = false, isAndroidContainer = false } = menuOptions;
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

  // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，默认关闭 HTML 隔离预览（默认值由 buildReaderFileContextMenuItems 兜底）。
  const items = useMemo<ReadonlyArray<ContextMenuItem>>(
    () =>
      buildReaderFileContextMenuItems({
        ...menuOptions,
        copyText,
      }),
    [
      copyText,
      menuOptions.allowHtmlPreview,
      menuOptions.canOpenBrowser,
      menuOptions.hasNativePreviewBridge,
      menuOptions.isAndroidContainer,
      menuOptions.isDesktopClient,
      menuOptions.onDeleteTarget,
      menuOptions.onOpenBrowser,
      menuOptions.onOpenChangeTarget,
      menuOptions.onOpenHtmlPreview,
      menuOptions.onOpenInApp,
      menuOptions.onRetryOpenInApps,
      menuOptions.onOpenInRightTab,
      menuOptions.onOpenIndependentWindow,
      menuOptions.onQuoteTarget,
      menuOptions.onRevealInFolder,
      menuOptions.openInApps,
      menuOptions.openInAppsEntry,
      menuOptions.outsideWorkspace,
      menuOptions.readOnly,
      menuOptions.resolveAbsolutePath,
      menuOptions.supportsDelete,
      menuOptions.target,
      menuOptions.targetCapabilities,
      menuOptions.targetSize,
    ],
  );

  return (
    <ContextMenu
      items={items}
      open={open && items.length > 0}
      anchorPoint={anchorPoint}
      minWidth={COMPACT_CONTEXT_MENU_MIN_WIDTH}
      onOpenChange={onOpenChange}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      ariaLabel={buildReaderFileContextMenuAriaLabel(target)}
    />
  );
}
