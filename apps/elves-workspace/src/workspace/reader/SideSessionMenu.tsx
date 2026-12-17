import { Badge, Button, ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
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

/** 与主会话区域及标题栏底部统一保持的 12px 间距常量 */
export const SIDE_MENU_EDGE_GAP_PX = 12;

export interface SideMenuBoundsResult {
  readonly top: number;
  readonly right: number;
  readonly maxHeight: number;
}

// 用户要求菜单在主会话区域内，与标题栏底部、会话右边缘统一各距 12px；
// 侧边标签开关只改变会话实际边界，不能改用整个窗口或按钮右边缘定位。
export function computeSideMenuBounds(
  mainRect: { readonly right: number; readonly bottom: number },
  headerRect: { readonly bottom: number },
  viewportWidth: number,
  viewportHeight: number,
): SideMenuBoundsResult {
  const top = Math.max(SIDE_MENU_EDGE_GAP_PX, Math.round(headerRect.bottom + SIDE_MENU_EDGE_GAP_PX));
  const right = Math.max(SIDE_MENU_EDGE_GAP_PX, Math.round(viewportWidth - mainRect.right + SIDE_MENU_EDGE_GAP_PX));
  const bottomLimit = Math.min(viewportHeight, mainRect.bottom);
  const maxHeight = Math.max(120, Math.round(bottomLimit - top - SIDE_MENU_EDGE_GAP_PX));
  return { top, right, maxHeight };
}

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

// 统一复用 --menu-* 菜单项变量（对齐 tokens.css，避免硬编码 h-8/px-2/gap-2）
const SIDE_MENU_ITEM_CLASS =
  "elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full items-center gap-[var(--menu-item-gap,8px)] rounded-[6px] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] text-fg cursor-pointer hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50";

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

function detectMobileMenuDismissMode(isDesktopClient: boolean, isAndroidContainer: boolean, explicitMobile?: boolean): boolean {
  // 用户要求（2026-12-09）：手机端打开会话菜单后，点击、滑动或滚动主会话区域中菜单以外的位置均关闭会话菜单，
  // 且不得影响从会话菜单进入子页面后返回时的原有行为，也不得因流式自动滚动、长按、双指缩放或菜单内滚动误关；
  // PC（含缩窄的 Windows 独立客户端）保持原固定展开行为。
  // 手机端判定与主导航一致：非独立客户端，且为 <=760px 窄屏、粗指针无悬停（兼顾手机横屏）或 Android 容器。
  if (isDesktopClient) return false;
  if (isAndroidContainer) return true;
  if (typeof explicitMobile === "boolean") return explicitMobile;
  if (typeof window === "undefined") return false;
  const narrow = window.innerWidth <= READER_MOBILE_BREAKPOINT_PX;
  const coarseNoHover = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse) and (hover: none)").matches;
  return narrow || coarseNoHover;
}

export function SideSessionMenu({
  snapshot,
  previousSnapshot,
  coveredBackgroundTasks,
  connected = true,
  readOnly = false,
  hasSelectedThread = true,
  covered = false,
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
  const completedSubagentCount = subagentsEnabled ? (effectiveSnapshot?.completedSubagentCount ?? 0) : 0;
  const sideThreads = sideThreadsEnabled ? (effectiveSnapshot?.sideThreads ?? []) : [];
  const hasLiveTimers = isOpen && !covered && connected && (activeSubagents.length > 0 || runningTasks.length > 0);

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
    if (!isOpen) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    const saved = scrollTopByThreadRef.current.get(snapshotThreadId);
    if (typeof saved === "number" && saved > 0) {
      el.scrollTop = saved;
    }
  }, [isOpen, snapshotThreadId]);

  // 用户要求主会话区域变化后仍保持 12px 间距；分栏、标题换行及动画不一定产生窗口 resize，
  // 因此可见时同时跟踪按钮、主会话和标题栏边界；静止不写样式，关闭、挂起及后台时取消跟踪。
  useEffect(() => {
    if (!isOpen || covered || typeof window === "undefined") return;
    let rafId: number | null = null;
    let lastKey = "";
    const syncPosition = () => {
      rafId = null;
      const panel = scrollContainerRef.current?.closest?.("[data-side-session-menu-panel]") as HTMLElement | null;
      const mainEl = triggerRef.current?.closest?.(".conversation, main") as HTMLElement | null;
      const headerEl = triggerRef.current?.closest?.("header, .chat-header") as HTMLElement | null;
      if (!panel || !mainEl || !headerEl) return;
      const bounds = computeSideMenuBounds(mainEl.getBoundingClientRect(), headerEl.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      const nextKey = `${bounds.top}:${bounds.right}:${bounds.maxHeight}`;
      if (nextKey === lastKey) return;
      lastKey = nextKey;
      panel.style.setProperty("--side-menu-max-height", `${bounds.maxHeight}px`);
    };
    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncPosition);
    };
    schedule();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    const mainEl = triggerRef.current?.closest?.(".conversation, main");
    const headerEl = triggerRef.current?.closest?.("header, .chat-header");
    if (observer && mainEl) observer.observe(mainEl);
    if (observer && headerEl) observer.observe(headerEl);
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [covered, isOpen]);

  // 手机端：点击、滑动或滚动主会话区域中菜单以外的位置关闭会话菜单，不因流式自动滚动、长按、双指缩放、菜单内滚动或覆盖工具页误关
  useEffect(() => {
    if (!isOpen || !mobileDismissMode || covered || hasVisibleFullscreenTool || typeof document === "undefined") return;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartAt = 0;
    let multiTouch = false;

    const isInsideMenuOrTrigger = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      if (scrollContainerRef.current?.contains(target)) return true;
      if (triggerRef.current?.contains(target)) return true;
      return false;
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (hasVisibleFullscreenTool) return;
      if (isInsideMenuOrTrigger(event.target)) return;
      touchStartX = event.clientX;
      touchStartY = event.clientY;
      touchStartAt = Date.now();
      multiTouch = false;
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (hasVisibleFullscreenTool || multiTouch) return;
      if (isInsideMenuOrTrigger(event.target)) return;
      const elapsed = Date.now() - touchStartAt;
      const moved = Math.hypot(event.clientX - touchStartX, event.clientY - touchStartY);
      // 忽略长按（>=450ms 且未明显滑动）
      if (elapsed >= 450 && moved < 10) return;
      setOpen(false);
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length > 1) multiTouch = true;
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || hasVisibleFullscreenTool) return;
      if (isInsideMenuOrTrigger(event.target)) return;
      setOpen(false);
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("pointerup", handlePointerUp, true);
    document.addEventListener("touchstart", handleTouchStart, { capture: true, passive: true });
    document.addEventListener("wheel", handleWheel, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("pointerup", handlePointerUp, true);
      document.removeEventListener("touchstart", handleTouchStart, true);
      document.removeEventListener("wheel", handleWheel, true);
    };
  }, [covered, hasVisibleFullscreenTool, isOpen, mobileDismissMode, setOpen]);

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

  // 用户要求 PC 布局（宽于 760px）不显示浏览器；手机保留，跨断点缩放时由现有 resize 重渲染同步。
  const showMobileBrowserItem = Boolean(onOpenBrowser && !isDesktopClient && isNarrowViewport);

  return (
    <>
      <PopoverRoot
        open={isOpen}
        onOpenChange={nextOpen => {
          // PC 保持常驻展开（仅允许由触发按钮显式切换或受控外部同步关闭）；手机端由主区域外点监听与触发按钮控制
          if (!nextOpen && !mobileDismissMode && controlledOpen === undefined) {
            setUncontrolledOpen(false);
            onOpenChange?.(false);
            return;
          }
          setOpen(nextOpen);
        }}
      >
        <PopoverTrigger
          render={
            <Button
              ref={triggerRef}
              variant="ghost"
              size="sm"
              compact
              aria-label={activeBadgeCount > 0 ? `会话菜单（${activeBadgeCount} 项进行中）` : "会话菜单"}
              title="关联会话、子智能体与后台任务"
              className={cn("relative h-7 min-h-7 min-w-7 px-1.5", triggerClassName)}
            >
              <Icon name="menu" size={18} />
              {activeBadgeCount > 0 ? (
                <Badge variant="accent" size="sm" className="ml-0.5 h-4 px-1 text-[0.71429rem]">
                  {activeBadgeCount}
                </Badge>
              ) : null}
            </Button>
          }
        />

        <PopoverContent
          side="bottom"
          align="end"
          sideOffset={SIDE_MENU_EDGE_GAP_PX}
          data-side-session-menu-panel="true"
          className="w-[300px] p-[var(--menu-padding,4px)]"
        >
          <div
            ref={scrollContainerRef}
            onScroll={event => {
              scrollTopByThreadRef.current.set(snapshotThreadId, event.currentTarget.scrollTop);
            }}
            className="flex max-h-[var(--side-menu-max-height,min(480px,78dvh))] flex-col gap-1 overflow-y-auto overscroll-contain"
            data-side-session-menu="true"
          >
            {/* 1. 顶部快捷工具区 */}
            {onOpenChanges || onOpenFiles || showMobileBrowserItem || onOpenTaskRecords ? (
              <div className="flex flex-col gap-0.5 border-b border-line pb-1">
                {onOpenChanges ? (
                  <button type="button" data-menu-key="changes" onClick={() => handleMenuSubpageNavigate(onOpenChanges)} className={SIDE_MENU_ITEM_CLASS}>
                    <Icon name="gitBranch" size="1em" className="text-muted" />
                    <span className="flex-1 truncate">变更</span>
                  </button>
                ) : null}
                {onOpenFiles ? (
                  <button type="button" data-menu-key="files" onClick={() => handleMenuSubpageNavigate(onOpenFiles)} className={SIDE_MENU_ITEM_CLASS}>
                    <Icon name="folder" size="1em" className="text-muted" />
                    <span className="flex-1 truncate">文件</span>
                  </button>
                ) : null}
                {showMobileBrowserItem ? (
                  <button type="button" data-menu-key="browser" onClick={() => handleMenuSubpageNavigate(onOpenBrowser)} className={SIDE_MENU_ITEM_CLASS}>
                    <Icon name="globe" size="1em" className="text-muted" />
                    <span className="flex-1 truncate">浏览器</span>
                  </button>
                ) : null}
                {/* 用户要求窄屏会话菜单的原“任务记录”统一改名为“后台任务”，紧随“浏览器”并保留原有会话与能力条件（menuKey 保留兼容）。 */}
                {onOpenTaskRecords ? (
                  <button type="button" data-menu-key="records" onClick={() => handleMenuSubpageNavigate(onOpenTaskRecords)} className={SIDE_MENU_ITEM_CLASS}>
                    <Icon name="clock" size="1em" className="text-muted" />
                    <span className="flex-1 truncate">后台任务</span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {/* 2. 运行中后台任务分组 */}
            {runningTasks.length > 0 ? (
              <section aria-label="后台任务" className="flex flex-col gap-0.5 border-b border-line pb-1">
                <div className="flex items-center justify-between px-[var(--menu-item-padding-inline,10px)] py-0.5">
                  <span className="text-[length:var(--menu-description-font-size,11px)] font-semibold text-muted">后台任务</span>
                  <Badge variant="info" size="sm">
                    {runningTasks.length}
                  </Badge>
                </div>
                {runningTasks.map(task => {
                  const elapsed = computeLiveElapsedMs(task, nowMs, loadedAtMs);
                  return (
                    <button
                      key={task.id}
                      type="button"
                      disabled={!onOpenTask}
                      onClick={() => handleMenuSubpageNavigate(() => onOpenTask?.(task))}
                      className={SIDE_MENU_ITEM_CLASS}
                    >
                      <Icon name="terminal" size="1em" className="text-info" />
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
              aria-label="子智能体"
              aria-disabled={!subagentsEnabled ? "true" : undefined}
              className={cn("flex flex-col gap-0.5 border-b border-line pb-1", !subagentsEnabled && "opacity-50")}
            >
              <div className="flex items-center justify-between px-[var(--menu-item-padding-inline,10px)] py-0.5">
                <span className="text-[length:var(--menu-description-font-size,11px)] font-semibold text-muted">子智能体</span>
                {subagentsEnabled ? (
                  <button
                    type="button"
                    aria-expanded={subagentsExpanded}
                    aria-label={subagentsExpanded ? "收起子智能体" : "展开子智能体"}
                    onClick={() => setSubagentsExpanded(v => !v)}
                    className="elves-focus-ring inline-grid h-5 w-5 place-items-center rounded-[4px] border-0 bg-transparent text-muted cursor-pointer hover:bg-hover hover:text-fg"
                  >
                    <Icon name={subagentsExpanded ? "chevronDown" : "chevronRight"} size="1em" />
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
                        disabled={!onOpenSubagent}
                        onClick={() => handleMenuSubpageNavigate(() => onOpenSubagent?.(agent))}
                        className={SIDE_MENU_ITEM_CLASS}
                      >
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
                        <span className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">{st.label}</span>
                      </button>
                    );
                  })}

                  {/* 用户要求“xxx 完成”行不加右箭头图标，点击不再在会话菜单原地展开，改为打开子智能体列表标签页（手机为独立列表整页）。 */}
                  {completedSubagentCount > 0 ? (
                    <button
                      type="button"
                      disabled={!onOpenSubagentsList}
                      aria-label={`查看子智能体列表（${completedSubagentCount} 完成）`}
                      onClick={() => handleMenuSubpageNavigate(onOpenSubagentsList)}
                      className={cn(SIDE_MENU_ITEM_CLASS, "text-fg-secondary")}
                    >
                      <Icon name="check" size="1em" className="text-success-text" />
                      <span className="flex-1 truncate">{completedSubagentCount} 完成</span>
                    </button>
                  ) : null}

                  {subagentDegradedMessage ? (
                    <p
                      role="status"
                      className="m-0 px-[var(--menu-item-padding-inline,10px)] py-1 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
                    >
                      {subagentDegradedMessage}
                    </p>
                  ) : activeSubagents.length === 0 && completedSubagentCount === 0 && hasSelectedThread ? (
                    <p className="m-0 px-[var(--menu-item-padding-inline,10px)] py-1 text-[length:var(--menu-description-font-size,11px)] text-muted">
                      暂无子智能体
                    </p>
                  ) : null}
                </>
              ) : null}
            </section>

            {/* 4. 侧边会话分组 */}
            {/* 用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示。 */}
            <section
              aria-label="侧边会话"
              aria-disabled={!sideThreadsEnabled ? "true" : undefined}
              className={cn("flex flex-col gap-0.5", !sideThreadsEnabled && "opacity-50")}
            >
              <div className="flex items-center justify-between px-[var(--menu-item-padding-inline,10px)] py-0.5">
                <span className="text-[length:var(--menu-description-font-size,11px)] font-semibold text-muted">侧边会话</span>
                <button
                  type="button"
                  disabled={!canCreateSide}
                  aria-label="新建侧边会话"
                  title="新建侧边会话（Ctrl+Alt+S）"
                  onClick={() => {
                    if (!canCreateSide) return;
                    handleMenuSubpageNavigate(onCreateSideThread);
                  }}
                  className="elves-focus-ring inline-grid h-6 w-6 place-items-center rounded-[5px] border-0 bg-transparent text-muted cursor-pointer hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Icon name="plus" size="1em" />
                </button>
              </div>

              {sideThreadsEnabled ? (
                <>
                  {sideThreads.map(item => {
                    const badge = resolveSideThreadStatusBadge(item);
                    return (
                      <button
                        key={item.threadId}
                        type="button"
                        data-state={badge.state}
                        onContextMenu={event => openSideContext(event, item)}
                        onClick={() => handleMenuSubpageNavigate(() => onOpenSideThread?.(item))}
                        className={SIDE_MENU_ITEM_CLASS}
                      >
                        <Icon name="sidebar" size="1em" className="text-muted" />
                        <span className="min-w-0 flex-1 truncate" title={item.title || "侧边会话"}>
                          {item.title || "侧边会话"}
                        </span>
                        {badge.state !== "idle" ? (
                          <Badge variant={badge.tone} size="sm" dot={badge.state === "active" || badge.state === "unread"}>
                            {badge.label}
                          </Badge>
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
                  ) : sideThreads.length === 0 && hasSelectedThread ? (
                    <p className="m-0 px-[var(--menu-item-padding-inline,10px)] py-1 text-[length:var(--menu-description-font-size,11px)] text-muted">
                      暂无侧边会话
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
