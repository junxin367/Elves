import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, PopoverContent, PopoverRoot, PopoverTrigger, Spinner, cn } from "@elves/ui";
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SubagentAvatarIcon } from "../conversation/SubagentAvatarIcon";
import {
  type SideSessionMenuSnapshot,
  computeLiveElapsedMs,
  formatSubagentStatusText,
  mergeSideSessionMenuSnapshot,
  resolveSideThreadStatusBadge,
  sortSubagentsByRecent,
} from "./changesModels";
import { READER_MOBILE_BREAKPOINT_PX, formatDurationCompact } from "./readerModels";
import type { ReaderBackgroundTaskItem, ReaderSideSessionData, ReaderSubagentItem } from "./readerTypes";
import {
  SIDE_MENU_EDGE_GAP_PX,
  type SideMenuBoundsResult,
  type SideMenuLayoutBounds,
  type SideMenuVirtualAnchor,
  computeSideMenuBounds,
  detectMobileMenuDismissMode,
  useMobileSideMenuDismiss,
  useSideMenuBoundsPosition,
} from "./sideSessionMenuHooks";

export { SIDE_MENU_EDGE_GAP_PX, type SideMenuBoundsResult, computeSideMenuBounds };

/*
 * 顶栏关联会话 / 子智能体 / 后台任务悬浮入口菜单（对齐 assets/harness/session-menu.js）：
 * - 基于 @elves/ui PopoverRoot + PopoverContent，菜单尺寸严格复用 --menu-* CSS 变量；
 * - 实时每秒递增运行中子智能体与后台任务耗时，离线或失败时自动冻结并显示快照降级提示；
 * - 一键在右侧工作区标签打开 side / subagent / subagents / task / files / changes / records；
 * - 侧边会话行支持右键「重命名」「关闭会话」。
 */

// 用户要求 Codex 仅使用服务模式：每秒检查一次，快照最多复用 2 秒，与正文补读同步覆盖状态变化。
export const CODEX_SERVICE_POLL_INTERVAL_MS = 1000;
export const CODEX_SERVICE_SNAPSHOT_TTL_MS = 2000;

// 用户要求编辑框发光描边及提示前缀与会话实时后台任务严格同步：
// 主视图直接复用菜单同源列表，covered 侧边视图读取当前可见会话。
export function resolveVisibleBackgroundTasks(
  primaryTasks: ReadonlyArray<ReaderBackgroundTaskItem>,
  coveredTasks: ReadonlyArray<ReaderBackgroundTaskItem> | null | undefined,
  covered: boolean,
): ReadonlyArray<ReaderBackgroundTaskItem> {
  if (covered && Array.isArray(coveredTasks)) {
    return coveredTasks.filter(item => item.status === "running");
  }
  return primaryTasks.filter(item => item.status === "running");
}

// 统一复用 --menu-* 菜单项变量（对齐 tokens.css 与 6072e9be6 features.css:894，避免硬编码 h-8/px-2/gap-2）
const SIDE_MENU_ITEM_CLASS =
  "elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45";

const SIDE_MENU_GROUP_HEADER_CLASS =
  "flex items-center justify-between gap-[var(--menu-item-gap,8px)] px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)]";

export interface SideSessionMenuProps {
  readonly snapshot?: SideSessionMenuSnapshot | null;
  readonly previousSnapshot?: SideSessionMenuSnapshot | null;
  readonly coveredBackgroundTasks?: ReadonlyArray<ReaderBackgroundTaskItem> | null;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  /** 是否存在已选中的会话（新建会话未选中时为 false） */
  readonly hasSelectedThread?: boolean;
  /** 是否被移动端关联整页覆盖（保留主会话身份且冻结位置跟踪） */
  readonly covered?: boolean;
  /** 所属会话工作区是否处于可见路由；切离会话页时立即关闭弹层防止锚点隐藏残留于左上角（UIP-0274） */
  readonly workspaceVisible?: boolean;
  /** 是否存在真实可见的全屏工具覆盖层（不含挂起垫底列表）；存在时外部点击不误关下层菜单 */
  readonly hasVisibleFullscreenTool?: boolean;
  /** 跨后端冷加载期间保活挂起态，禁止将旧子智能体列表清空覆写 */
  readonly keepPendingSubagents?: boolean;
  /** 授权纪元：变化时立即清理跨会话阅读位置缓存 */
  readonly authEpoch?: number;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly isMobileLayout?: boolean;
  readonly subagentsEnabled?: boolean;
  readonly sideThreadsEnabled?: boolean;
  readonly createSidePending?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onOpenFiles?: () => void;
  readonly onOpenChanges?: () => void;
  readonly onOpenBrowser?: () => void;
  readonly onOpenTaskRecords?: () => void;
  readonly onOpenTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onOpenSubagent?: (agent: ReaderSubagentItem) => void;
  readonly onOpenSubagentsList?: () => void;
  readonly onOpenSideThread?: (side: ReaderSideSessionData) => void;
  readonly onCreateSideThread?: () => void;
  readonly onRenameSideThread?: (side: ReaderSideSessionData) => void;
  readonly onCloseSideThread?: (side: ReaderSideSessionData) => void;
  readonly onBackgroundTasksSync?: (runningTasks: ReadonlyArray<ReaderBackgroundTaskItem>) => void;
  readonly triggerClassName?: string;
}

export function SideSessionMenu({
  snapshot,
  previousSnapshot,
  coveredBackgroundTasks,
  connected = true,
  readOnly = false,
  hasSelectedThread = true,
  covered = false,
  workspaceVisible = true,
  hasVisibleFullscreenTool = false,
  keepPendingSubagents = false,
  authEpoch = 1,
  isDesktopClient = false,
  isAndroidContainer = false,
  isMobileLayout,
  subagentsEnabled = true,
  sideThreadsEnabled = true,
  createSidePending = false,
  open: controlledOpen,
  onOpenChange,
  onOpenFiles,
  onOpenChanges,
  onOpenBrowser,
  onOpenTaskRecords,
  onOpenTask,
  onOpenSubagent,
  onOpenSubagentsList,
  onOpenSideThread,
  onCreateSideThread,
  onRenameSideThread,
  onCloseSideThread,
  onBackgroundTasksSync,
  triggerClassName,
}: SideSessionMenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  // 按 v0.1.3 基线还原（UIP-0274 / dialog.js:360）：切离会话视图首帧即拦截 Portal 渲染并同步复位开关态，杜绝 0ms 错位残留（桌面与手机共用）。
  const effectiveOpen = isOpen && workspaceVisible;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const [subagentsExpanded, setSubagentsExpanded] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [sideCtxMenu, setSideCtxMenu] = useState<{ open: boolean; item: ReaderSideSessionData | null; point: ContextMenuPoint | null }>({
    open: false,
    item: null,
    point: null,
  });
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const [menuBoundsState, setMenuBoundsState] = useState<SideMenuLayoutBounds | null>(null);
  const virtualAnchorRef = useRef<SideMenuVirtualAnchor>({
    getBoundingClientRect: () => {
      const triggerRect = triggerRef.current?.getBoundingClientRect();
      if (!triggerRect) return new DOMRect(0, 0, 0, 0);
      return new DOMRect(triggerRect.left, triggerRect.bottom, triggerRect.width, 0);
    },
  });
  // 用户要求进入关联页再返回仍保留菜单；按所属会话保存阅读位置，重绘和切回不能把原列表拉回顶部。
  const scrollTopByThreadRef = useRef<Map<string, number>>(new Map());
  // 用户要求关联整页叠在原菜单上；被覆盖时保留主会话身份，不能改成子页菜单，授权变化仍立即清理。
  const frozenSnapshotRef = useRef<SideSessionMenuSnapshot | null>(null);
  const lastAuthEpochRef = useRef(authEpoch);

  if (lastAuthEpochRef.current !== authEpoch) {
    lastAuthEpochRef.current = authEpoch;
    scrollTopByThreadRef.current.clear();
    frozenSnapshotRef.current = null;
  }

  // 更换授权时强制关闭常驻会话菜单，防止旧授权菜单跨身份残留。
  const prevAuthEpochEffectRef = useRef(authEpoch);
  useEffect(() => {
    if (prevAuthEpochEffectRef.current !== authEpoch) {
      prevAuthEpochEffectRef.current = authEpoch;
      restoreFocusOnCloseRef.current = false;
      setOpen(false);
    }
  }, [authEpoch, setOpen]);

  // 按 v0.1.3 基线还原（UIP-0274 / dialog.js:360）：离开会话视图进入设置页/远程会话页时自动关闭会话菜单与右键菜单。
  useEffect(() => {
    if (workspaceVisible) return;
    restoreFocusOnCloseRef.current = false;
    setSideCtxMenu(prev => (prev.open ? { open: false, item: null, point: null } : prev));
    if (isOpen) setOpen(false);
  }, [isOpen, setOpen, workspaceVisible]);

  const effectiveSnapshot = useMemo(() => {
    if (covered && frozenSnapshotRef.current) {
      return frozenSnapshotRef.current;
    }
    const base = !snapshot ? (previousSnapshot ?? null) : mergeSideSessionMenuSnapshot(previousSnapshot, snapshot);
    if (keepPendingSubagents && base && previousSnapshot && base.subagents.length === 0 && previousSnapshot.subagents.length > 0) {
      return {
        ...base,
        subagents: previousSnapshot.subagents,
        completedSubagents: previousSnapshot.completedSubagents,
        completedSubagentCount: previousSnapshot.completedSubagentCount,
      };
    }
    return base;
  }, [covered, keepPendingSubagents, previousSnapshot, snapshot]);

  if (!covered) {
    frozenSnapshotRef.current = effectiveSnapshot;
  }

  const mobileDismissMode = detectMobileMenuDismissMode(isDesktopClient, isAndroidContainer, isMobileLayout);
  const isNarrowViewport = isMobileLayout ?? (typeof window !== "undefined" ? window.innerWidth <= READER_MOBILE_BREAKPOINT_PX : false);
  // 按 v0.1.3 基线还原（UIP-0024 手机连带 / session-menu.js:101-102,602-606,717-722,831）：
  // Android 容器（含横屏/平板宽屏）无桌面标签栏，与 <=760px 窄屏统一走移动端菜单模式（保留浏览器/后台任务入口、不附加桌面快捷键提示）。
  const isMobileMenuMode = isAndroidContainer || isNarrowViewport;

  const runningTasks = useMemo(
    () => (effectiveSnapshot?.backgroundTasks ?? []).filter(item => item.status === "running"),
    [effectiveSnapshot?.backgroundTasks],
  );
  const syncedTasks = useMemo(
    () => resolveVisibleBackgroundTasks(runningTasks, coveredBackgroundTasks, covered),
    [covered, coveredBackgroundTasks, runningTasks],
  );
  useEffect(() => {
    onBackgroundTasksSync?.(syncedTasks);
  }, [onBackgroundTasksSync, syncedTasks]);

  // 用户要求（2026-12-17）：会话菜单内子智能体分组按最近执行时间倒序排列。
  const activeSubagents = useMemo(
    () => (subagentsEnabled ? sortSubagentsByRecent(effectiveSnapshot?.subagents ?? []) : []),
    [effectiveSnapshot?.subagents, subagentsEnabled],
  );
  const completedSubagents = useMemo(
    () => (subagentsEnabled ? sortSubagentsByRecent(effectiveSnapshot?.completedSubagents ?? []) : []),
    [effectiveSnapshot?.completedSubagents, subagentsEnabled],
  );
  const completedSubagentCount = subagentsEnabled ? (effectiveSnapshot?.completedSubagentCount ?? 0) : 0;
  const sideThreads = sideThreadsEnabled ? (effectiveSnapshot?.sideThreads ?? []) : [];
  const hasUnreadSideThread = useMemo(() => sideThreads.some(item => resolveSideThreadStatusBadge(item).state === "unread"), [sideThreads]);
  const hasLiveTimers = effectiveOpen && !covered && connected && (activeSubagents.length > 0 || runningTasks.length > 0);

  // 菜单展开且存在运行中子智能体或后台任务时，每秒更新实时耗时
  // 用户要求鼠标悬停会话菜单项时 hover 高亮保持稳定、不闪烁：
  // React 列表项绑定稳定业务 key，仅原位更新计时文本与禁用状态，绝不销毁重建按钮节点。
  useEffect(() => {
    if (!hasLiveTimers) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), CODEX_SERVICE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [hasLiveTimers]);

  // 恢复所属会话的菜单阅读滚动位置
  const snapshotThreadId = effectiveSnapshot?.threadId || "__default__";
  useEffect(() => {
    if (!effectiveOpen) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const saved = scrollTopByThreadRef.current.get(snapshotThreadId);
    if (typeof saved === "number" && saved > 0) {
      el.scrollTop = saved;
    }
  }, [effectiveOpen, snapshotThreadId]);

  useSideMenuBoundsPosition({
    isOpen: effectiveOpen,
    covered,
    isDesktopClient,
    isNarrowViewport: isMobileMenuMode,
    triggerRef,
    scrollContainerRef,
    virtualAnchorRef,
    onBoundsChange: setMenuBoundsState,
  });

  const handleMobileDismiss = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  useMobileSideMenuDismiss({
    isOpen: effectiveOpen,
    mobileDismissMode,
    covered,
    hasVisibleFullscreenTool,
    triggerRef,
    scrollContainerRef,
    restoreFocusOnCloseRef,
    onDismiss: handleMobileDismiss,
  });

  // 用户要求 PC 保持常驻展开；手机端从菜单进入子页面及返回同样保持展开，但点击、滑动或滚动主会话区域中菜单以外的位置应关闭。
  const handleMenuSubpageNavigate = (action?: () => void) => {
    action?.();
  };

  const activeBadgeCount = runningTasks.length + activeSubagents.length;
  const canCreateSide = Boolean(
    sideThreadsEnabled && connected && !readOnly && !createSidePending && effectiveSnapshot?.canCreateSideThread !== false && onCreateSideThread,
  );

  const sideContextItems = useMemo<ReadonlyArray<ContextMenuItem>>(() => {
    if (!sideCtxMenu.item || readOnly || !connected) return [];
    const target = sideCtxMenu.item;
    const list: ContextMenuItem[] = [];
    if (onRenameSideThread) {
      list.push({
        id: "rename-side",
        label: "重命名",
        icon: <Icon name="edit" size={14} />,
        onSelect: () => onRenameSideThread(target),
      });
    }
    if (onCloseSideThread) {
      list.push({
        id: "close-side",
        label: "关闭会话",
        icon: <Icon name="close" size={14} />,
        danger: true,
        separatorBefore: list.length > 0,
        onSelect: () => onCloseSideThread(target),
      });
    }
    return list;
  }, [connected, onCloseSideThread, onRenameSideThread, readOnly, sideCtxMenu.item]);

  const openSideContext = (event: MouseEvent<HTMLButtonElement>, item: ReaderSideSessionData) => {
    if (readOnly || !connected || (!onRenameSideThread && !onCloseSideThread)) return;
    event.preventDefault();
    event.stopPropagation();
    setSideCtxMenu({ open: true, item, point: { x: event.clientX, y: event.clientY } });
  };

  const loadedAtMs = effectiveSnapshot?.loadedAtMs ?? nowMs;
  const subagentDegradedMessage = !subagentsEnabled
    ? null
    : effectiveSnapshot?.subagentsError
      ? `子智能体读取失败${effectiveSnapshot.subagentsStale ? "，当前显示上次结果" : ""}：${effectiveSnapshot.subagentsError}`
      : effectiveSnapshot?.subagentsStale
        ? "当前显示上次子智能体记录，等待同步…"
        : effectiveSnapshot?.subagentsLoading
          ? "正在读取子智能体…"
          : effectiveSnapshot?.subagentsComplete === false
            ? "子智能体列表尚未完整，正在同步…"
            : null;

  const sideDegradedMessage =
    sideThreadsEnabled && effectiveSnapshot?.sideThreadsComplete === false
      ? effectiveSnapshot.sideThreadsError
        ? `持久侧边读取不完整，保留已知记录：${effectiveSnapshot.sideThreadsError}`
        : "持久侧边列表尚未完整，请重新读取。"
      : null;

  // 用户要求 PC 布局（宽于 760px）顶部只展示变更与文件（无浏览器与固定后台任务行，运行中后台任务独立成组）；
  // 手机窄屏（<=760px）与 Android 容器保留浏览器与后台任务入口（对齐 6072e9be6 session-menu.js:101-102,602-606,775-783）。
  const showMobileBrowserItem = Boolean(onOpenBrowser && !isDesktopClient && isMobileMenuMode);
  const showMobileTaskRecordsItem = Boolean(onOpenTaskRecords && isMobileMenuMode && hasSelectedThread);
  const isMacPlatform =
    typeof navigator !== "undefined" &&
    /Mac/i.test((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || "");
  const createSideTitle = !isMobileMenuMode ? `新建侧边会话（${isMacPlatform ? "⌘⌥S" : "Ctrl+Alt+S"}）` : "新建侧边会话";
  // 按 v0.1.3 基线还原（UIP-0321 / UIP-0024 手机连带，session-menu.js:101-102,717-722）：仅桌面宽屏声明 aria-keyshortcuts，手机窄屏与 Android 容器不附加键盘快捷键提示。
  const createSideKeyShortcuts = !isMobileMenuMode ? (isMacPlatform ? "Meta+Alt+S" : "Control+Alt+S") : undefined;

  return (
    <>
      <PopoverRoot
        open={effectiveOpen}
        modal={false}
        onOpenChange={(nextOpen, eventDetails) => {
          if (nextOpen) {
            restoreFocusOnCloseRef.current = false;
            setOpen(true);
            return;
          }
          // 用户要求（product-behavior.md#会话菜单的展开状态）并按 v0.1.3 基线还原（UIP-0323 / UIP-0025，D5 依定稿实现，session-menu.js:104,282-284,1060-1067）：
          // - PC 与手机均保持常驻展开：点击工具、正文、侧栏、右侧标签页、页面空白或按 Escape 均不自动收起主会话菜单（二级右键菜单由 ContextMenu 自身响应 Escape 关闭）；
          // - 手机端进入全屏子页及点击子页内容/返回按钮同样保持展开，仅在主会话未被覆盖时由上方外点/滑动监听关闭；
          // - Base UI 自动触发的 outside-press / focus-out / escape-key 一律拦截，仅放行再次点击四宫格图标（trigger-press）。
          const reason = eventDetails?.reason;
          if (reason === "trigger-press") {
            restoreFocusOnCloseRef.current = false;
            setOpen(false);
            return;
          }
          eventDetails?.cancel?.();
        }}
      >
        <PopoverTrigger
          render={
            <button
              ref={triggerRef}
              id="open-session-tools"
              type="button"
              data-action="open-session-tools"
              data-has-background-tasks={runningTasks.length > 0 ? "true" : "false"}
              data-has-unread-side-thread={hasUnreadSideThread ? "true" : "false"}
              aria-label={activeBadgeCount > 0 ? `会话菜单（${activeBadgeCount} 项进行中）` : "会话菜单"}
              aria-haspopup="menu"
              aria-expanded={effectiveOpen}
              title="会话菜单"
              className={cn(
                // 按 v0.1.3 基线还原（UIP-0009 / UIP-0025，baseline-src style.css:468,534,2909 & tokens.css:142）：#open-session-tools 常态使用主前景色 var(--text)（暗色 rgb(212,212,212)、浅色 rgb(26,28,31)），悬停保持透明无灰底（仅展开态 aria-expanded=true 有底色），并移除 transition-colors 沿用基线 0.15s ease 过渡避免多余 outline-color 动效（桌面与手机共用）。
                "session-tools-trigger elves-focus-ring relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent p-0 text-fg active:enabled:opacity-65 aria-[expanded=true]:bg-hover",
                hasUnreadSideThread && "has-unread-side-thread",
                runningTasks.length > 0 && "has-background-tasks",
                triggerClassName,
              )}
            >
              {/* 用户要求 #open-session-tools 固定使用旧基线四宫格 tools 图标（18px），未读侧边会话在左下角显示蓝点、活跃后台任务在右上角显示呼吸角标。 */}
              <Icon name="tools" className="size-[18px]" />
            </button>
          }
        />

        {/* 按 v0.1.3 基线还原（UIP-0023 / UIP-0025 / UIP-0318 / UIP-0319，baseline-src session-menu.js:88 & style.css:3427,3434,3738）：
            外层弹层声明 role="menu" 与 aria-label="会话菜单"，设置 data-direction="left" 对齐基线 transform-origin: right top（300px 0px）120ms 退场，
            统一使用控件表面 var(--control-bg, var(--side)) 并承载 max-height（默认 min(480px, 80dvh) / 动态 --side-menu-max-height）与 overflow-y: auto，桌面与手机共用。 */}
        <PopoverContent
          ref={scrollContainerRef}
          role="menu"
          aria-label="会话菜单"
          data-direction="left"
          positionerAnchor={virtualAnchorRef.current}
          side="bottom"
          align="end"
          sideOffset={SIDE_MENU_EDGE_GAP_PX}
          initialFocus={false}
          finalFocus={() => restoreFocusOnCloseRef.current}
          onScroll={event => {
            scrollTopByThreadRef.current.set(snapshotThreadId, event.currentTarget.scrollTop);
          }}
          data-side-session-menu-panel="true"
          style={menuBoundsState ? { width: `${menuBoundsState.width}px` } : undefined}
          className="session-related-menu w-[300px] max-w-[calc(100vw-16px)] max-h-[var(--side-menu-max-height,min(480px,80dvh))] overflow-auto overflow-x-hidden overflow-y-auto overscroll-contain rounded-[var(--radius-popup,12px)] border border-line p-[var(--menu-padding,4px)]"
        >
          <div className="flex flex-col" data-side-session-menu="true">
            {/* 1. 顶部快捷工具区（对齐 6072e9be6 session-menu.js:73,508,602-606,775-784：纯文字左对齐无左侧图标，桌面变更/文件与手机浏览器/后台任务统一声明 role="menuitem"（UIP-0023）） */}
            {onOpenChanges || onOpenFiles || showMobileBrowserItem || showMobileTaskRecordsItem ? (
              <div className="flex flex-col">
                {onOpenChanges ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-menu-key="changes"
                    onClick={() => handleMenuSubpageNavigate(onOpenChanges)}
                    className={SIDE_MENU_ITEM_CLASS}
                  >
                    <span className="min-w-0 flex-1 truncate">变更</span>
                  </button>
                ) : null}
                {onOpenFiles ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-menu-key="files"
                    onClick={() => handleMenuSubpageNavigate(onOpenFiles)}
                    className={SIDE_MENU_ITEM_CLASS}
                  >
                    <span className="min-w-0 flex-1 truncate">文件</span>
                  </button>
                ) : null}
                {showMobileBrowserItem ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-menu-key="browser"
                    onClick={() => handleMenuSubpageNavigate(onOpenBrowser)}
                    className={SIDE_MENU_ITEM_CLASS}
                  >
                    <span className="min-w-0 flex-1 truncate">浏览器</span>
                  </button>
                ) : null}
                {/* 用户要求窄屏会话菜单的原“任务记录”统一改名为“后台任务”，紧随“浏览器”并保留原有会话与能力条件（menuKey 保留兼容）。 */}
                {showMobileTaskRecordsItem ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-menu-key="records"
                    onClick={() => handleMenuSubpageNavigate(onOpenTaskRecords)}
                    className={SIDE_MENU_ITEM_CLASS}
                  >
                    <span className="min-w-0 flex-1 truncate">后台任务</span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* 2. 运行中后台任务分组（仅存在运行中后台任务时展示） */}
            {runningTasks.length > 0 ? (
              <section
                role="group"
                aria-label="后台任务"
                className="mt-[var(--menu-padding,4px)] flex flex-col border-t border-line pt-[var(--menu-padding,4px)]"
              >
                <div className={SIDE_MENU_GROUP_HEADER_CLASS}>
                  <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">后台任务</span>
                  <span className="font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">{runningTasks.length}</span>
                </div>
                {runningTasks.map(task => {
                  const elapsed = computeLiveElapsedMs(task, nowMs, loadedAtMs);
                  return (
                    <button
                      key={task.id}
                      type="button"
                      role="menuitem"
                      disabled={!onOpenTask}
                      onClick={() => handleMenuSubpageNavigate(() => onOpenTask?.(task))}
                      className={SIDE_MENU_ITEM_CLASS}
                    >
                      <span className="min-w-0 flex-1 truncate" title={task.name || task.command || "后台任务"}>
                        {task.name || task.command || "后台任务"}
                      </span>
                      <span className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
                        {formatDurationCompact(elapsed)}
                      </span>
                    </button>
                  );
                })}
              </section>
            ) : null}

            {/* 3. 子智能体分组 */}
            {/* 用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示。 */}
            <section
              role="group"
              aria-label="子智能体"
              aria-disabled={!subagentsEnabled ? "true" : undefined}
              className={cn("mt-[var(--menu-padding,4px)] flex flex-col border-t border-line pt-[var(--menu-padding,4px)]", !subagentsEnabled && "opacity-45")}
            >
              <div
                onClick={
                  subagentsEnabled
                    ? () => {
                        setSubagentsExpanded(v => !v);
                      }
                    : undefined
                }
                className={cn(SIDE_MENU_GROUP_HEADER_CLASS, subagentsEnabled && "cursor-pointer")}
              >
                <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">子智能体</span>
                {subagentsEnabled ? (
                  /* 按 v0.1.3 基线还原（UIP-0023 / UIP-0024 / UIP-0322，style.css:3444-3446 & session-menu.js:632-638）：分组头部操作按钮声明 role="menuitem" 并恢复 display: flex、line-height: 11px（leading-none）与 13.75×13.75px（100%）SVG，桌面与手机共用。 */
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={subagentsExpanded}
                    aria-label={subagentsExpanded ? "收起子智能体" : "展开子智能体"}
                    title={subagentsExpanded ? "收起子智能体" : "展开子智能体"}
                    onClick={event => {
                      event.stopPropagation();
                      setSubagentsExpanded(v => !v);
                    }}
                    className="elves-focus-ring flex size-[1.25em] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-[length:var(--menu-description-font-size,11px)] leading-none text-muted"
                  >
                    <Icon
                      name="chevronDown"
                      size="100%"
                      strokeWidth={1.8}
                      className={cn("h-full w-full transition-transform duration-120", !subagentsExpanded && "-rotate-90")}
                    />
                  </button>
                ) : null}
              </div>

              {subagentsEnabled && subagentsExpanded ? (
                <>
                  {activeSubagents.map(agent => {
                    const st = formatSubagentStatusText(agent, false, nowMs, loadedAtMs);
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        role="menuitem"
                        disabled={!onOpenSubagent}
                        onClick={() => handleMenuSubpageNavigate(() => onOpenSubagent?.(agent))}
                        className={SIDE_MENU_ITEM_CLASS}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-[var(--menu-item-gap,8px)]">
                          {/* 用户要求（6072e9be6 shell.js:808,957）：会话菜单运行中子智能体行前复用与正文卡片同源的 12 色几何图标，并带 6s 轻缓自旋。 */}
                          <SubagentAvatarIcon
                            name={agent.name || agent.title || agent.id}
                            running={st.pulsing || agent.status === "active"}
                            colorOverride={agent.colorToken}
                            className="h-4 w-4"
                          />
                          <span className="min-w-0 flex-1 truncate" title={agent.name || agent.title || "子智能体"}>
                            {agent.name || agent.title || "子智能体"}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">{st.label}</span>
                      </button>
                    );
                  })}

                  {/* 用户要求“xxx 完成”行不加右箭头图标，点击不再在会话菜单原地展开，改为打开子智能体列表标签页（手机为独立列表整页）。 */}
                  {/* 按 v0.1.3 基线还原（UIP-0023 / UIP-0320，style.css:3439,3476,3479 & session-menu.js:675-693）：声明 role="menuitem"，保持 space-between 图标居左、「N 完成」计数右对齐，桌面与手机共用。 */}
                  {completedSubagentCount > 0 ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!onOpenSubagentsList}
                      aria-label={`查看子智能体列表（${completedSubagentCount} 完成）`}
                      onClick={() => handleMenuSubpageNavigate(onOpenSubagentsList)}
                      className={cn(SIDE_MENU_ITEM_CLASS, "text-fg-secondary")}
                    >
                      {completedSubagents.length > 0 ? (
                        <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-0.5">
                          {completedSubagents.slice(0, 4).map(item => (
                            <SubagentAvatarIcon
                              key={item.id}
                              name={item.name || item.title || item.id}
                              colorOverride={item.colorToken}
                              className="h-3.5 w-3.5"
                            />
                          ))}
                        </span>
                      ) : null}
                      <span className="min-w-0 truncate tabular-nums">{completedSubagentCount} 完成</span>
                    </button>
                  ) : null}

                  {subagentDegradedMessage ? (
                    <p
                      role="status"
                      className="m-0 px-[var(--menu-item-padding-inline,10px)] py-1 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
                    >
                      {subagentDegradedMessage}
                    </p>
                  ) : null}
                </>
              ) : null}
            </section>

            {/* 4. 侧边会话分组 */}
            {/* 用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示。 */}
            <section
              role="group"
              aria-label="侧边会话"
              aria-disabled={!sideThreadsEnabled ? "true" : undefined}
              className={cn(
                "mt-[var(--menu-padding,4px)] flex flex-col border-t border-line pt-[var(--menu-padding,4px)]",
                !sideThreadsEnabled && "opacity-45",
              )}
            >
              <div className={SIDE_MENU_GROUP_HEADER_CLASS}>
                <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">侧边会话</span>
                {/* 按 v0.1.3 基线还原（UIP-0023 / UIP-0024 / UIP-0321 / UIP-0322，style.css:3444-3446 & session-menu.js:713-723）：保留 role="menuitem"、data-menu-key="create" 及桌面端 aria-keyshortcuts，恢复 display: flex、line-height: 11px（leading-none）与 13.75×13.75px（100%）SVG，桌面与手机共用。 */}
                <button
                  type="button"
                  role="menuitem"
                  data-menu-key="create"
                  disabled={!canCreateSide}
                  aria-label="新建侧边会话"
                  aria-keyshortcuts={createSideKeyShortcuts}
                  title={createSideTitle}
                  onClick={() => {
                    if (!canCreateSide) return;
                    handleMenuSubpageNavigate(onCreateSideThread);
                  }}
                  className="elves-focus-ring flex size-[1.25em] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-[length:var(--menu-description-font-size,11px)] leading-none text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Icon name="plus" size="100%" strokeWidth={1.8} className="h-full w-full" />
                </button>
              </div>

              {sideThreadsEnabled ? (
                <>
                  {sideThreads.map(item => {
                    const badge = resolveSideThreadStatusBadge(item);
                    const sideTitle = item.title || "新建侧边会话";
                    return (
                      <button
                        key={item.threadId}
                        type="button"
                        role="menuitem"
                        data-state={badge.state}
                        aria-label={badge.state !== "idle" ? `${sideTitle}，${badge.label}` : sideTitle}
                        title={badge.state !== "idle" ? `${sideTitle}，${badge.label}` : sideTitle}
                        onContextMenu={event => openSideContext(event, item)}
                        onClick={() => handleMenuSubpageNavigate(() => onOpenSideThread?.(item))}
                        className={SIDE_MENU_ITEM_CLASS}
                      >
                        <span className="min-w-0 flex-1 truncate">{sideTitle}</span>
                        {badge.state === "unread" ? (
                          <span
                            role="img"
                            aria-label={badge.label}
                            title={badge.label}
                            className="h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--accent-indicator)]"
                          />
                        ) : badge.state === "active" ? (
                          <Spinner size={12} aria-label={badge.label} className="shrink-0 text-[color:var(--session-status-active,var(--accent-indicator))]" />
                        ) : badge.state === "error" ? (
                          <Icon name="errorCircle" size={14} className="shrink-0 text-danger" />
                        ) : badge.state !== "idle" ? (
                          <span
                            role="img"
                            aria-label={badge.label}
                            title={badge.label}
                            className={cn(
                              "h-[6px] w-[6px] shrink-0 rounded-full",
                              badge.tone === "warning"
                                ? "bg-warning-text"
                                : badge.tone === "danger"
                                  ? "bg-danger"
                                  : badge.tone === "info"
                                    ? "bg-[var(--session-status-scheduled,var(--accent-indicator))]"
                                    : "bg-[var(--session-status-reply,var(--text-secondary))]",
                            )}
                          />
                        ) : null}
                      </button>
                    );
                  })}

                  {sideDegradedMessage ? (
                    <p
                      role="status"
                      className="m-0 px-[var(--menu-item-padding-inline,10px)] py-1 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
                    >
                      {sideDegradedMessage}
                    </p>
                  ) : null}
                </>
              ) : null}
            </section>

            {/* 5. 离线降级提示 */}
            {/* 用户要求新建会话时不显示选会话提示；已有会话仍保留授权异常说明。 */}
            {!connected && hasSelectedThread ? (
              <p
                role="status"
                className="m-0 rounded-[6px] bg-side px-[var(--menu-item-padding-inline,10px)] py-1.5 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
              >
                {effectiveSnapshot ? "当前离线，显示上次记录" : "当前离线，连接后读取相关会话"}
              </p>
            ) : null}
          </div>
        </PopoverContent>
      </PopoverRoot>

      <ContextMenu
        items={sideContextItems}
        open={sideCtxMenu.open && sideContextItems.length > 0}
        anchorPoint={sideCtxMenu.point}
        onOpenChange={nextOpen => {
          if (!nextOpen) setSideCtxMenu({ open: false, item: null, point: null });
        }}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        ariaLabel="侧边会话操作"
      />
    </>
  );
}
