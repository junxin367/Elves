import { type ContextMenuPoint, Icon, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
import { type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { SubagentAvatarIcon } from "../conversation/SubagentAvatarIcon";
import { resolveSideMenuPendingSubagents } from "../runtime/readerController";
import {
  type SideSessionMenuSnapshot,
  formatSubagentStatusText,
  mergeSideSessionMenuSnapshot,
  normalizeSideMenuBackgroundTasks,
  resolveOwnerScopedMenuSnapshots,
  resolveSideThreadStatusBadge,
  sortSubagentsByRecent,
} from "./changesModels";
import { SideSessionMenuBackgroundSection } from "./SideSessionMenuBackgroundSection";
import { SideSessionMenuQuickTools, SideSessionMenuSideContext, type SideSessionMenuProps, SideSessionStatusMark } from "./SideSessionMenuParts";
import { READER_MOBILE_BREAKPOINT_PX } from "./readerModels";
import type { ReaderBackgroundTaskItem, ReaderSideSessionData } from "./readerTypes";
import {
  SIDE_MENU_EDGE_GAP_PX,
  type SideMenuBoundsResult,
  type SideMenuLayoutBounds,
  type SideMenuVirtualAnchor,
  computeSideMenuBounds,
  createSideThreadLongPressController,
  detectMobileMenuDismissMode,
  formatBackgroundTaskElapsedDisplay,
  resolveBackgroundTaskIconName,
  resolveSideMenuFooterStatus,
  useMobileSideMenuDismiss,
  useSideMenuBoundsPosition,
} from "./sideSessionMenuHooks";

export {
  SIDE_MENU_EDGE_GAP_PX,
  type SideMenuBoundsResult,
  type SideSessionMenuProps,
  computeSideMenuBounds,
  formatBackgroundTaskElapsedDisplay,
  resolveBackgroundTaskIconName,
  resolveSideMenuFooterStatus,
};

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

export function SideSessionMenu({
  ownerThreadId,
  snapshot,
  previousSnapshot,
  coveredBackgroundTasks,
  backgroundScope,
  backgroundListError,
  clock,
  connected = true,
  canRead = true,
  readOnly = false,
  hasSelectedThread = true,
  sideThreadView = false,
  covered = false,
  workspaceVisible = true,
  hasVisibleFullscreenTool = false,
  keepPendingSubagents = false,
  keepPendingSideThreads = false,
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
  onSyncBackgroundTasks,
  onOpenSubagent,
  onOpenSubagentsList,
  onOpenSideThread,
  onCreateSideThread,
  onRenameSideThread,
  onPersistSideThread,
  onCloseSideThread,
  onBackgroundTasksSync,
  loadErrorMessage,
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

  // 按 6072e9be6 恢复（LP-0769）：旧位置 assets/harness/session-menu.js:828-845，按所属会话记忆子智能体折叠态并在收起时回焦切换钮。
  const [subagentsExpandedByThread, setSubagentsExpandedByThread] = useState<Readonly<Record<string, boolean>>>({});
  const subagentsContentId = useId();
  const subagentsToggleRef = useRef<HTMLButtonElement | null>(null);
  const subagentsContentRef = useRef<HTMLDivElement | null>(null);
  const readClock = clock ?? (() => Date.now());
  const clockRef = useRef(readClock);
  clockRef.current = readClock;
  const [nowMs, setNowMs] = useState(() => readClock());
  const bgSyncRef = useRef({
    retiredSources: new WeakSet<object>(),
    source: null as unknown,
    scope: "",
    summary: "",
    runningSig: "",
    connected: false,
    sampledAtMs: readClock(),
  });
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
  const preservedSubagentsRef = useRef<SideSessionMenuSnapshot | null>(null);
  const lastAuthEpochRef = useRef(authEpoch);

  if (lastAuthEpochRef.current !== authEpoch) {
    lastAuthEpochRef.current = authEpoch;
    scrollTopByThreadRef.current.clear();
    frozenSnapshotRef.current = null;
    preservedSubagentsRef.current = null;
  }
  if (!hasSelectedThread) frozenSnapshotRef.current = null;

  // 更换授权时强制关闭常驻会话菜单，防止旧授权菜单跨身份残留。
  const prevAuthEpochEffectRef = useRef(authEpoch);
  useEffect(() => {
    if (prevAuthEpochEffectRef.current !== authEpoch) {
      prevAuthEpochEffectRef.current = authEpoch;
      restoreFocusOnCloseRef.current = false;
      setSubagentsExpandedByThread({});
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

  // 用户要求（2026-12-20 & 基线 session-menu.js:1109-1110）：关联会话/工具整页覆盖下层菜单时关闭二级右键菜单并释放菜单内焦点，
  // 原主会话菜单留在 --layer-session-menu（18 层）被上层整页物理遮挡而不卸载，返回后原位露出。
  useEffect(() => {
    if (!covered) return;
    setSideCtxMenu(prev => (prev.open ? { open: false, item: null, point: null } : prev));
    if (typeof document !== "undefined" && scrollContainerRef.current?.contains(document.activeElement)) {
      (document.activeElement as HTMLElement | null)?.blur?.();
    }
  }, [covered]);

  const normalizedOwnerId = typeof ownerThreadId === "string" ? ownerThreadId.trim() : "";
  const resolvedMenu = useMemo(() => {
    const frozen = frozenSnapshotRef.current;
    if (covered && frozen && (!normalizedOwnerId || !frozen.threadId || frozen.threadId === normalizedOwnerId)) {
      return { snapshot: frozen, effectiveSubagentsEnabled: subagentsEnabled, nextPreserved: preservedSubagentsRef.current };
    }
    const { snapshot: scopedSnap, previousSnapshot: scopedPrev } = resolveOwnerScopedMenuSnapshots({
      ownerThreadId: normalizedOwnerId,
      snapshot,
      previousSnapshot,
      frozenSnapshot: frozen,
    });
    const base = !scopedSnap ? scopedPrev : mergeSideSessionMenuSnapshot(scopedPrev, scopedSnap);
    return resolveSideMenuPendingSubagents({
      base,
      previousSnapshot: scopedPrev,
      preservedSnapshot: preservedSubagentsRef.current,
      subagentsEnabled,
      keepPendingSubagents,
    });
  }, [covered, keepPendingSubagents, normalizedOwnerId, previousSnapshot, snapshot, subagentsEnabled]);
  const { snapshot: effectiveSnapshot, effectiveSubagentsEnabled } = resolvedMenu;
  if (
    !covered &&
    (effectiveSnapshot || !normalizedOwnerId || (frozenSnapshotRef.current?.threadId && frozenSnapshotRef.current.threadId !== normalizedOwnerId))
  ) {
    frozenSnapshotRef.current = effectiveSnapshot;
  }
  preservedSubagentsRef.current = resolvedMenu.nextPreserved;

  const mobileDismissMode = detectMobileMenuDismissMode(isDesktopClient, isAndroidContainer, isMobileLayout);
  const isNarrowViewport = isMobileLayout ?? (typeof window !== "undefined" ? window.innerWidth <= READER_MOBILE_BREAKPOINT_PX : false);
  // 按 v0.1.3 基线还原（UIP-0024 手机连带 / session-menu.js:101-102,602-606,717-722,831）：
  // Android 容器（含横屏/平板宽屏）无桌面标签栏，与 <=760px 窄屏统一走移动端菜单模式（保留浏览器/后台任务入口、不附加桌面快捷键提示）。
  const isMobileMenuMode = isAndroidContainer || isNarrowViewport;

  // 按 6072e9be6 恢复（LP-0021 / LP-0771）：旧位置 assets/harness/session-menu.js:508-544,576-635；
  // - 相同任务快照引用不重置 sampledAtMs 计时基准；
  // - 断线（connected=false）或切换 scope 时立即清空并把旧快照对象加入 retiredSources；
  // - 重新连上事件通道不等于已取得新快照；断线/会话切换前的同一份记录不得重新点亮运行提示。
  const currentBgScope = backgroundScope ?? effectiveSnapshot?.threadId ?? "";
  const bgLive = Boolean(currentBgScope) && connected;
  const rawBgTasks = bgLive ? (effectiveSnapshot?.backgroundTasks ?? null) : null;
  const rawBgSummary = bgLive ? (effectiveSnapshot?.backgroundTasksSummary ?? "") : "";
  const bgSource: unknown = bgLive ? (Array.isArray(rawBgTasks) ? rawBgTasks : rawBgSummary ? effectiveSnapshot : null) : null;
  const bgSync = bgSyncRef.current;
  const runningSig = Array.isArray(rawBgTasks)
    ? rawBgTasks
        .filter(item => item?.status === "running")
        .map(item => `${item.id}:${typeof item.elapsedMs === "number" ? item.elapsedMs : ""}:${typeof item.startedAtMs === "number" ? item.startedAtMs : ""}`)
        .join("|")
    : "";
  if ((!bgLive || bgSync.scope !== currentBgScope) && bgSync.source && typeof bgSync.source === "object") {
    bgSync.retiredSources.add(bgSync.source as object);
  }
  const bgBasisChanged = bgSync.scope !== currentBgScope || bgSync.summary !== rawBgSummary || bgSync.connected !== bgLive || bgSync.runningSig !== runningSig;
  if (bgSync.source !== bgSource || bgBasisChanged) {
    bgSync.source = bgSource;
    bgSync.scope = currentBgScope;
    bgSync.summary = rawBgSummary;
    bgSync.connected = bgLive;
    bgSync.runningSig = runningSig;
    // 按 6072e9be6 恢复（LP-0021）：轮询返回相同运行任务签名的新数组对象时不重置 sampledAtMs，保证耗时持续推进。
    if (bgBasisChanged) {
      bgSync.sampledAtMs = readClock();
    }
  }
  const bgFresh = !bgSource || typeof bgSource !== "object" || !bgSync.retiredSources.has(bgSource as object);
  const effectiveBgTasksInput = bgLive && bgFresh ? (rawBgTasks ?? undefined) : undefined;
  const effectiveBgSummaryInput = bgLive && bgFresh ? rawBgSummary : undefined;
  const bgSampledAtMs = bgSync.sampledAtMs;
  const currentNowMs = clock ? readClock() : nowMs;

  const backgroundModel = useMemo(
    () => normalizeSideMenuBackgroundTasks(effectiveBgTasksInput, effectiveBgSummaryInput),
    [effectiveBgSummaryInput, effectiveBgTasksInput],
  );
  const runningTasks = useMemo(
    () => (Array.isArray(effectiveBgTasksInput) ? effectiveBgTasksInput.filter(item => item.status === "running") : []),
    [effectiveBgTasksInput],
  );
  const runningTasksRef = useRef(runningTasks);
  runningTasksRef.current = runningTasks;
  const syncedTasks = useMemo(
    () => resolveVisibleBackgroundTasks(runningTasks, connected ? coveredBackgroundTasks : [], covered),
    [connected, covered, coveredBackgroundTasks, runningTasks],
  );
  useEffect(() => {
    onBackgroundTasksSync?.(syncedTasks);
  }, [onBackgroundTasksSync, syncedTasks]);

  // 用户要求（2026-12-17）：会话菜单内子智能体分组按最近执行时间倒序排列。
  const activeSubagents = useMemo(
    () => (effectiveSubagentsEnabled ? sortSubagentsByRecent(effectiveSnapshot?.subagents ?? []) : []),
    [effectiveSnapshot?.subagents, effectiveSubagentsEnabled],
  );
  const completedSubagents = useMemo(
    () => (effectiveSubagentsEnabled ? sortSubagentsByRecent(effectiveSnapshot?.completedSubagents ?? []) : []),
    [effectiveSnapshot?.completedSubagents, effectiveSubagentsEnabled],
  );
  const completedSubagentCount = effectiveSubagentsEnabled ? (effectiveSnapshot?.completedSubagentCount ?? 0) : 0;
  const effectiveSideThreadsEnabled = sideThreadsEnabled || Boolean(keepPendingSideThreads && (effectiveSnapshot?.sideThreads.length ?? 0) > 0);
  const sideThreads = effectiveSideThreadsEnabled ? (effectiveSnapshot?.sideThreads ?? []) : [];
  const hasUnreadSideThread = useMemo(() => sideThreads.some(item => resolveSideThreadStatusBadge(item).state === "unread"), [sideThreads]);
  const hasLiveTimers = effectiveOpen && !covered && connected && (activeSubagents.length > 0 || runningTasks.length > 0);

  // 菜单展开且存在运行中子智能体或后台任务时，每秒更新实时耗时
  // 用户要求鼠标悬停会话菜单项时 hover 高亮保持稳定、不闪烁：
  // React 列表项绑定稳定业务 key，仅原位更新计时文本与禁用状态，绝不销毁重建按钮节点。
  useEffect(() => {
    if (!hasLiveTimers) return;
    setNowMs(clockRef.current());
    const timer = setInterval(() => setNowMs(clockRef.current()), CODEX_SERVICE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [hasLiveTimers]);

  // 恢复所属会话的菜单阅读滚动位置
  const snapshotThreadId = normalizedOwnerId || effectiveSnapshot?.threadId || "__default__";
  const snapshotThreadIdRef = useRef(snapshotThreadId);
  snapshotThreadIdRef.current = snapshotThreadId;
  const subagentsExpanded = subagentsExpandedByThread[snapshotThreadId] !== false;
  const toggleSubagentsExpanded = useCallback(() => {
    setSubagentsExpandedByThread(prev => {
      const nextExpanded = prev[snapshotThreadId] === false;
      if (!nextExpanded && typeof document !== "undefined" && subagentsContentRef.current?.contains(document.activeElement)) {
        subagentsToggleRef.current?.focus();
      }
      return { ...prev, [snapshotThreadId]: nextExpanded };
    });
  }, [snapshotThreadId]);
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

  const hasBackgroundItems = backgroundModel.items.length > 0;
  // 按 6072e9be6 恢复（LP-0331）：旧位置 assets/harness/background-tasks.js:127-139（updateSessionMenuAria），
  // 独立组合后台任务计数、后台拉取错误与侧边未读提示，全部归零恢复「会话菜单」。
  const effectiveBgListError = connected && typeof backgroundListError === "string" ? backgroundListError.trim() : "";
  const triggerAriaLabel =
    "会话菜单" +
    (hasBackgroundItems
      ? Number.isSafeInteger(backgroundModel.count) && (backgroundModel.count as number) > 0
        ? `，${backgroundModel.count} 个后台任务正在执行`
        : "，有后台任务正在执行"
      : "") +
    (!hasBackgroundItems && effectiveBgListError ? "，后台任务列表暂不可获取" : "") +
    (hasUnreadSideThread ? "，有未读的侧边会话" : "");
  const triggerTitle = effectiveBgListError ? `${triggerAriaLabel}\n${effectiveBgListError}` : triggerAriaLabel;
  const canCreateSide = Boolean(
    sideThreadsEnabled && connected && !readOnly && !createSidePending && effectiveSnapshot?.canCreateSideThread !== false && onCreateSideThread,
  );

  const canMutateSideThreads = Boolean(!readOnly && connected && (onRenameSideThread || onPersistSideThread || onCloseSideThread));
  const canMutateSideThreadsRef = useRef(canMutateSideThreads);
  canMutateSideThreadsRef.current = canMutateSideThreads;
  const effectiveOpenRef = useRef(effectiveOpen);
  effectiveOpenRef.current = effectiveOpen;

  // 按 6072e9be6 恢复（LP-0770）：旧位置 assets/harness/session-menu.js:1140-1181,1445-1648。
  // 侧边会话行统一支持 500ms 长按、2000ms suppressedClick 防松手误开、右键及 ContextMenu / Shift+F10 键盘操作菜单。
  const sideLongPressRef = useRef<ReturnType<typeof createSideThreadLongPressController<ReaderSideSessionData>> | null>(null);
  if (!sideLongPressRef.current) {
    sideLongPressRef.current = createSideThreadLongPressController<ReaderSideSessionData>({
      canMutate: () => effectiveOpenRef.current && canMutateSideThreadsRef.current,
      onOpenContext: ({ item, point }) => {
        setSideCtxMenu({ open: true, item, point });
      },
    });
  }

  useEffect(() => {
    const ctrl = sideLongPressRef.current;
    if (!ctrl || typeof window === "undefined") return;
    if (!effectiveOpen || covered) {
      ctrl.cancelPress();
      return;
    }
    const onGlobalPointerDown = (event: PointerEvent) => ctrl.handleGlobalPointerDown(event);
    const onGlobalPointerMove = (event: PointerEvent) => ctrl.handlePointerMove(event);
    const onGlobalPointerEnd = (event: PointerEvent) => {
      const res = ctrl.handlePointerEnd(event);
      if (res.prevented) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const onGlobalScroll = () => ctrl.cancelPress({ suppress: true, blockContext: true });
    const onGlobalBlur = () => ctrl.cancelPress({ suppress: true, blockContext: true });
    window.addEventListener("pointerdown", onGlobalPointerDown, true);
    window.addEventListener("pointermove", onGlobalPointerMove, true);
    window.addEventListener("pointerup", onGlobalPointerEnd, true);
    window.addEventListener("pointercancel", onGlobalPointerEnd, true);
    window.addEventListener("scroll", onGlobalScroll, { capture: true, passive: true });
    window.addEventListener("blur", onGlobalBlur);
    return () => {
      ctrl.cancelPress();
      window.removeEventListener("pointerdown", onGlobalPointerDown, true);
      window.removeEventListener("pointermove", onGlobalPointerMove, true);
      window.removeEventListener("pointerup", onGlobalPointerEnd, true);
      window.removeEventListener("pointercancel", onGlobalPointerEnd, true);
      window.removeEventListener("scroll", onGlobalScroll, true);
      window.removeEventListener("blur", onGlobalBlur);
    };
  }, [covered, effectiveOpen]);

  useEffect(() => {
    return () => {
      sideLongPressRef.current?.dispose();
    };
  }, []);

  const handleSidePointerDown = (event: ReactPointerEvent<HTMLButtonElement>, item: ReaderSideSessionData) => {
    sideLongPressRef.current?.handlePointerDown(event, item);
  };

  const openSideContext = (event: MouseEvent<HTMLButtonElement>, item: ReaderSideSessionData) => {
    if (!canMutateSideThreads) return;
    event.preventDefault();
    event.stopPropagation();
    const nativeEvent = event.nativeEvent as globalThis.MouseEvent & { pointerType?: string; pointerId?: number };
    const rect = event.currentTarget.getBoundingClientRect();
    sideLongPressRef.current?.handleContextMenu(
      {
        clientX: event.clientX,
        clientY: event.clientY,
        button: event.button,
        pointerType: nativeEvent.pointerType,
        pointerId: nativeEvent.pointerId,
      },
      item,
      rect,
    );
  };

  const handleSideKeyDown = (event: KeyboardEvent<HTMLButtonElement>, item: ReaderSideSessionData) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    sideLongPressRef.current?.handleKeyDown(event, item, rect);
  };

  const handleSideClick = (event: MouseEvent<HTMLButtonElement>, item: ReaderSideSessionData) => {
    if (sideLongPressRef.current?.shouldSuppressClick(item.threadId)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    handleMenuSubpageNavigate(() => onOpenSideThread?.(item));
  };

  const loadedAtMs = effectiveSnapshot?.loadedAtMs ?? currentNowMs;
  const subagentDegradedMessage = !effectiveSubagentsEnabled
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
    effectiveSideThreadsEnabled && effectiveSnapshot?.sideThreadsComplete === false
      ? effectiveSnapshot.sideThreadsError
        ? `持久侧边读取不完整，保留已知记录：${effectiveSnapshot.sideThreadsError}`
        : "持久侧边列表尚未完整，请重新读取。"
      : null;

  // 用户要求 PC 布局（宽于 760px）不显示浏览器；手机保留，跨断点缩放时由现有 resize 重渲染同步。（LP-0769 按 6072e9be6 恢复）
  // 手机窄屏（<=760px）与 Android 容器保留浏览器与后台任务入口（对齐 6072e9be6 session-menu.js:101-102,602-606,775-783）。
  const showMobileBrowserItem = Boolean(onOpenBrowser && !isDesktopClient && isMobileMenuMode);
  const showMobileTaskRecordsItem = Boolean(onOpenTaskRecords && isMobileMenuMode && hasSelectedThread);
  // 按 6072e9be6 恢复（LP-0768）：旧位置 assets/harness/session-menu.js:958-966,1245，
  // 授权正常且在线时，无缓存关联会话刷新失败在菜单底部展示「相关会话读取失败，请重新打开菜单」。
  const hasRealSnapshot = Boolean(effectiveSnapshot && !effectiveSnapshot.loadErrorMessage);
  const baseFooterStatusMessage = resolveSideMenuFooterStatus({ canRead, connected, hasSelectedThread, hasSnapshot: hasRealSnapshot });
  const footerStatusMessage = baseFooterStatusMessage || loadErrorMessage || effectiveSnapshot?.loadErrorMessage || "";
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
              data-has-background-tasks={hasBackgroundItems ? "true" : "false"}
              data-background-task-count={hasBackgroundItems && backgroundModel.count != null ? String(backgroundModel.count) : undefined}
              data-background-list-error={effectiveBgListError || undefined}
              data-has-unread-side-thread={hasUnreadSideThread ? "true" : "false"}
              data-active-subagent-count={activeSubagents.length > 0 ? String(activeSubagents.length) : undefined}
              aria-label={triggerAriaLabel}
              aria-haspopup="menu"
              aria-expanded={effectiveOpen}
              title={triggerTitle}
              className={cn(
                // 按 v0.1.3 基线还原（UIP-0009 / UIP-0025，baseline-src style.css:468,534,2909 & tokens.css:142）：#open-session-tools 常态使用主前景色 var(--text)（暗色 rgb(212,212,212)、浅色 rgb(26,28,31)），悬停保持透明无灰底（仅展开态 aria-expanded=true 有底色），并移除 transition-colors 沿用基线 0.15s ease 过渡避免多余 outline-color 动效（桌面与手机共用）。
                "session-tools-trigger elves-focus-ring relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent p-0 text-fg active:enabled:opacity-65 aria-[expanded=true]:bg-hover",
                hasUnreadSideThread && "has-unread-side-thread",
                hasBackgroundItems && "has-background-tasks",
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
        {/* 用户要求（2026-12-20 & 基线 layout.css:71-73）：常驻会话菜单留在 --layer-session-menu（18 层），
            低于移动端侧栏抽屉（20 层）、关联会话整页（25 层）、设置覆盖层（30 层）与普通下拉菜单（200 层），
            确保手机/Android 进入侧边会话或只读子智能体整页时由 .workspace.related-session-view > .conversation 物理覆盖，
            不会浮在侧边会话上方，返回主会话后原位露出。 */}
        <PopoverContent
          ref={scrollContainerRef}
          role="menu"
          aria-label="会话菜单"
          data-direction="left"
          positionerAnchor={virtualAnchorRef.current}
          positionerClassName="session-related-menu-positioner z-[var(--layer-session-menu,18)]"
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
              <SideSessionMenuQuickTools
                itemClassName={SIDE_MENU_ITEM_CLASS}
                onOpenChanges={onOpenChanges}
                onOpenFiles={onOpenFiles}
                showMobileBrowserItem={showMobileBrowserItem}
                onOpenBrowser={onOpenBrowser}
                showMobileTaskRecordsItem={showMobileTaskRecordsItem}
                onOpenTaskRecords={onOpenTaskRecords}
                onNavigate={handleMenuSubpageNavigate}
              />
            ) : null}

            {/* 2. 运行中后台任务分组（仅存在运行中后台任务或纯摘要字符串时展示，LP-0771 按 6072e9be6 恢复） */}
            <SideSessionMenuBackgroundSection
              backgroundModel={backgroundModel}
              runningTasks={runningTasks}
              runningTasksRef={runningTasksRef}
              snapshotThreadId={snapshotThreadId}
              snapshotThreadIdRef={snapshotThreadIdRef}
              itemClassName={SIDE_MENU_ITEM_CLASS}
              groupHeaderClassName={SIDE_MENU_GROUP_HEADER_CLASS}
              getTaskIconName={task => resolveBackgroundTaskIconName(task.kind)}
              formatElapsed={task => formatBackgroundTaskElapsedDisplay(task, currentNowMs, bgSampledAtMs)}
              onSyncBackgroundTasks={onSyncBackgroundTasks}
              onOpenTask={onOpenTask}
              onNavigate={handleMenuSubpageNavigate}
            />

            {/* 3. 子智能体分组 */}
            {/* 用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示。 */}
            <section
              role="group"
              aria-label="子智能体"
              aria-disabled={!effectiveSubagentsEnabled ? "true" : undefined}
              className={cn(
                "mt-[var(--menu-padding,4px)] flex flex-col border-t border-line pt-[var(--menu-padding,4px)]",
                !effectiveSubagentsEnabled && "opacity-45",
              )}
            >
              <div
                onClick={effectiveSubagentsEnabled ? toggleSubagentsExpanded : undefined}
                className={cn(SIDE_MENU_GROUP_HEADER_CLASS, effectiveSubagentsEnabled && "cursor-pointer")}
              >
                <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">子智能体</span>
                {effectiveSubagentsEnabled ? (
                  /* 按 v0.1.3 基线还原（UIP-0023 / UIP-0024 / UIP-0322，style.css:3444-3446 & session-menu.js:632-638）：分组头部操作按钮声明 role="menuitem" 并恢复 display: flex、line-height: 11px（leading-none）与 13.75×13.75px（100%）SVG，桌面与手机共用。 */
                  <button
                    ref={subagentsToggleRef}
                    type="button"
                    role="menuitem"
                    aria-controls={subagentsContentId}
                    aria-expanded={subagentsExpanded}
                    aria-label={subagentsExpanded ? "收起子智能体" : "展开子智能体"}
                    title={subagentsExpanded ? "收起子智能体" : "展开子智能体"}
                    onClick={event => {
                      event.stopPropagation();
                      toggleSubagentsExpanded();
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

              {effectiveSubagentsEnabled ? (
                <div ref={subagentsContentRef} id={subagentsContentId} hidden={!subagentsExpanded} className="flex flex-col">
                  {activeSubagents.map(agent => {
                    const st = formatSubagentStatusText(agent, false, currentNowMs, loadedAtMs);
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        role="menuitem"
                        data-menu-key={`subagent:${agent.id}`}
                        disabled={!onOpenSubagent}
                        onClick={() => handleMenuSubpageNavigate(() => onOpenSubagent?.(agent))}
                        className={SIDE_MENU_ITEM_CLASS}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-[var(--menu-item-gap,8px)]">
                          {/* 用户要求在会话菜单运行中子智能体行前显示与正文同源的彩色图标。（LP-0769 按 6072e9be6 恢复） */}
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
                        <span title="执行时间" className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
                          {st.label}
                        </span>
                      </button>
                    );
                  })}

                  {/* 用户要求“xxx 完成”行不加右箭头图标，点击不再在会话菜单原地展开，改为打开子智能体列表标签页（手机为独立列表整页）。 */}
                  {/* 手机/Android 侧边会话整页中不嵌套打开子智能体列表，避免层级遮挡与会话身份错配。（LP-0769 按 6072e9be6 恢复） */}
                  {/* 按 v0.1.3 基线还原（UIP-0023 / UIP-0320，style.css:3439,3476,3479 & session-menu.js:675-693）：声明 role="menuitem"，保持 space-between 图标居左、「N 完成」计数右对齐，桌面与手机共用。 */}
                  {completedSubagentCount > 0 ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-menu-key="open-subagents-list"
                      disabled={!onOpenSubagentsList || sideThreadView}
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
                </div>
              ) : null}
            </section>

            {/* 4. 侧边会话分组 */}
            {/* 用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示。 */}
            <section
              role="group"
              aria-label="侧边会话"
              aria-disabled={!effectiveSideThreadsEnabled ? "true" : undefined}
              className={cn(
                "mt-[var(--menu-padding,4px)] flex flex-col border-t border-line pt-[var(--menu-padding,4px)]",
                !effectiveSideThreadsEnabled && "opacity-45",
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

              {effectiveSideThreadsEnabled ? (
                <>
                  {sideThreads.map(item => {
                    const badge = resolveSideThreadStatusBadge(item);
                    const sideTitle = item.title || "新建侧边会话";
                    return (
                      <button
                        key={item.threadId}
                        type="button"
                        role="menuitem"
                        data-menu-key={`side:${item.threadId}`}
                        aria-haspopup="menu"
                        aria-expanded={sideCtxMenu.open && sideCtxMenu.item?.threadId === item.threadId}
                        data-state={badge.state}
                        aria-label={badge.state !== "idle" ? `${sideTitle}，${badge.label}` : sideTitle}
                        title={badge.state !== "idle" ? `${sideTitle}，${badge.label}` : sideTitle}
                        onPointerDown={event => handleSidePointerDown(event, item)}
                        onContextMenu={event => openSideContext(event, item)}
                        onKeyDown={event => handleSideKeyDown(event, item)}
                        onClick={event => handleSideClick(event, item)}
                        className={cn(SIDE_MENU_ITEM_CLASS, "session-related-menu-thread")}
                      >
                        <span className="min-w-0 flex-1 truncate">{sideTitle}</span>
                        <SideSessionStatusMark badge={badge} />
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

            {/* 5. 授权不可用 / 离线降级提示 */}
            {/* 用户要求新建会话时不显示选会话提示；已有会话仍保留授权异常说明。（LP-0769 按 6072e9be6 恢复） */}
            {footerStatusMessage ? (
              <p
                role="status"
                className="m-0 rounded-[6px] bg-side px-[var(--menu-item-padding-inline,10px)] py-1.5 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
              >
                {footerStatusMessage}
              </p>
            ) : null}
          </div>
        </PopoverContent>
      </PopoverRoot>

      {sideCtxMenu.open && sideCtxMenu.item && !readOnly && connected ? (
        <SideSessionMenuSideContext
          item={sideCtxMenu.item}
          point={sideCtxMenu.point}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
          onRenameSideThread={onRenameSideThread}
          onPersistSideThread={onPersistSideThread}
          onCloseSideThread={onCloseSideThread}
          onClose={() => setSideCtxMenu({ open: false, item: null, point: null })}
        />
      ) : null}
    </>
  );
}
