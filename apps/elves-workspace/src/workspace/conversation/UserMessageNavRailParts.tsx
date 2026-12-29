import { cn } from "@elves/ui";
import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { USER_MSG_NAV_MIN_GUTTER_PX, USER_MSG_NAV_TICK_STEP_PX, createBookmarkStore } from "../../protocol/conversation/user-message-nav";
import { isTurnIdEvictedByEdit } from "../../protocol/messages/message-edit";
import { type TranscriptItem, type UserMessageNavEntry, extractUserMessageNavEntries, shouldShowUserMessageNavRail } from "./conversationModel";
import {
  type NavRemoteEntry,
  type NavRemoteJumpResult,
  type ResolvedNavEntry,
  deriveItemArtifacts,
  deriveItemMediaThumbs,
  isNavShortcutBlockedTarget,
} from "./UserMessageNavPreview";
import {
  type NavTurnIndexResponseLike,
  type StableNavEntryGroup,
  computeStableNavGroups,
  createNavRailTurnIndexDriver,
  mergeLocalAndRemoteNavEntries,
  resolveGlobalNavShortcutTarget,
  resolveNavEntryIndexFromTrackY,
  resolveTrackPointerEndAction,
  runRemoteNavEntryJump,
  scheduleNavIdleTask,
} from "./userMessageNavRailModel";

// 用户要求（OPT-035，对齐效果稿 .tick.bookmarked）：
// 将悬停邻近阶梯宽度与非书签背景色彻底解耦——已加书签刻度在静止及 proximity 0/1/2/3 全状态始终保持主题蓝 bg-accent-solid，
// 且宽度不低于静止态 16px（w-4：静止/p3/p2，w-[20px]：p1，w-[26px]：p0）；未加书签刻度维持原有灰度波浪阶梯。
const PROXIMITY_WIDTH_CLASS: Readonly<Record<number, string>> = {
  0: "w-[26px]",
  1: "w-[20px]",
  2: "w-[14px]",
  3: "w-[10px]",
};

const PROXIMITY_BOOKMARKED_WIDTH_CLASS: Readonly<Record<number, string>> = {
  0: "w-[26px]",
  1: "w-[20px]",
  2: "w-[16px]",
  3: "w-[16px]",
};

const PROXIMITY_UNBOOKMARKED_BG_CLASS: Readonly<Record<number, string>> = {
  0: "bg-fg",
  1: "bg-fg/80",
  2: "bg-muted/75",
  3: "bg-muted/60",
};

export function resolveNavTickBarClassName({
  isBookmarked,
  isCurrent,
  proximity,
}: {
  readonly isBookmarked: boolean;
  readonly isCurrent: boolean;
  readonly proximity: number | undefined;
}): string {
  if (isBookmarked) {
    const widthClass = proximity !== undefined ? (PROXIMITY_BOOKMARKED_WIDTH_CLASS[proximity] ?? "w-[16px]") : "w-[16px]";
    return cn(widthClass, "bg-accent-solid");
  }
  if (proximity !== undefined) {
    const widthClass = PROXIMITY_WIDTH_CLASS[proximity];
    const bgClass = PROXIMITY_UNBOOKMARKED_BG_CLASS[proximity];
    if (widthClass && bgClass) return cn(widthClass, bgClass);
  }
  if (isCurrent) return "w-3.5 bg-fg";
  return "w-[6px] bg-muted/45 group-hover:w-3.5 group-hover:bg-fg";
}

export interface NavPreviewState {
  readonly entry: ResolvedNavEntry;
  readonly topPx: number;
  readonly index: number;
}

export interface NavTickGroupProps {
  readonly group: StableNavEntryGroup<ResolvedNavEntry>;
  readonly bookmarks: ReadonlySet<string>;
  readonly activeMessageId: string | null;
  readonly proximityLevels: ReadonlyMap<number, number> | null;
  readonly registerTickRef: (index: number, node: HTMLButtonElement | null) => void;
  readonly onTickClick: (entry: ResolvedNavEntry) => void;
  readonly onToggleBookmark: (bookmarkKey: string) => void;
  readonly onTickFocus: (entry: ResolvedNavEntry, index: number, buttonEl: HTMLButtonElement) => void;
  readonly onTickKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => void;
  readonly onTickHover: (entry: ResolvedNavEntry, index: number, buttonEl: HTMLButtonElement) => void;
}

export const NavTickGroup = memo(function NavTickGroup({
  group,
  bookmarks,
  activeMessageId,
  proximityLevels,
  registerTickRef,
  onTickClick,
  onToggleBookmark,
  onTickFocus,
  onTickKeyDown,
  onTickHover,
}: NavTickGroupProps) {
  const heightPx = group.count * USER_MSG_NAV_TICK_STEP_PX;
  return (
    <div
      data-role="user-msg-nav-group"
      data-group-key={group.key}
      data-group-index={group.groupIndex}
      data-range={group.label}
      style={{ height: `${heightPx}px`, containIntrinsicHeight: `${heightPx}px` }}
      className="user-msg-nav-group relative flex w-full shrink-0 flex-col [contain:strict] [content-visibility:auto]"
    >
      {group.entries.map((entry, localIdx) => {
        const idx = group.startIndex + localIdx;
        const isBookmarked = Boolean(entry.bookmarkKey && bookmarks.has(entry.bookmarkKey));
        const isCurrent = activeMessageId === entry.messageId;
        const proximity = proximityLevels ? proximityLevels.get(idx) : undefined;

        return (
          <button
            key={entry.id}
            ref={node => registerTickRef(idx, node)}
            type="button"
            data-role="user-msg-nav-tick"
            data-message-id={entry.messageId}
            data-loaded={entry.loaded ? "true" : "false"}
            data-bookmarked={isBookmarked ? "true" : "false"}
            data-proximity={proximity !== undefined ? String(proximity) : undefined}
            aria-current={isCurrent ? "location" : undefined}
            aria-label={`第 ${entry.ordinal} 条用户消息：${entry.userPreview}`}
            onClick={event => {
              event.stopPropagation();
              onTickClick(entry);
            }}
            onContextMenu={event => {
              event.preventDefault();
              event.stopPropagation();
              if (entry.bookmarkKey) onToggleBookmark(entry.bookmarkKey);
            }}
            onFocus={event => onTickFocus(entry, idx, event.currentTarget)}
            onKeyDown={event => onTickKeyDown(event, idx)}
            onMouseEnter={event => onTickHover(entry, idx, event.currentTarget)}
            className="user-msg-nav-tick elves-focus-ring group flex h-[12px] w-7 shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
          >
            <span
              className={cn(
                "block h-[3px] rounded-full transition-[width,background-color] duration-150 motion-reduce:transition-none",
                resolveNavTickBarClassName({ isBookmarked, isCurrent, proximity }),
              )}
            />
          </button>
        );
      })}
    </div>
  );
});

export function useNavRailTurnIndexEntries({
  items,
  leftGutterPx,
  isDesktopMain,
  enabled,
  ownerScope,
  threadId,
  remoteEntries,
  readTurnIndex,
  onNavGutterEligibleChange,
}: {
  readonly items: readonly TranscriptItem[];
  readonly leftGutterPx: number;
  readonly isDesktopMain: boolean;
  readonly enabled: boolean;
  readonly ownerScope: string;
  readonly threadId: string | null;
  readonly remoteEntries?: readonly NavRemoteEntry[];
  readonly readTurnIndex?: (threadId: string, signal: AbortSignal) => Promise<NavTurnIndexResponseLike>;
  readonly onNavGutterEligibleChange?: (eligible: boolean) => void;
}) {
  // 按 6072e9be6 恢复（LP-0083）：旧位置 assets/harness/features/conversation/user-message-nav.js:1875-1889,2241-2285
  // 浏览器挂载及切换会话的首帧保持隐藏且不计算条目与分组，经 requestIdleCallback 空闲帧后再计算渲染（SSR 无 window 时保留静态渲染）。
  const [idleReady, setIdleReady] = useState(() => typeof window === "undefined");
  useEffect(() => {
    setIdleReady(false);
    return scheduleNavIdleTask(() => {
      setIdleReady(true);
    });
  }, [threadId, ownerScope]);

  const localItemById = useMemo(() => {
    const map = new Map<string, TranscriptItem>();
    if (!idleReady) return map;
    for (const item of items) map.set(item.id, item);
    return map;
  }, [idleReady, items]);

  const [internalRemoteEntries, setInternalRemoteEntries] = useState<readonly NavRemoteEntry[] | undefined>(undefined);
  const gutterEligible = isDesktopMain && enabled && Number.isFinite(leftGutterPx) && leftGutterPx >= USER_MSG_NAV_MIN_GUTTER_PX;

  useEffect(() => {
    onNavGutterEligibleChange?.(gutterEligible);
  }, [gutterEligible, onNavGutterEligibleChange]);

  const readTurnIndexRef = useRef(readTurnIndex);
  readTurnIndexRef.current = readTurnIndex;
  const turnIndexDriverRef = useRef<ReturnType<typeof createNavRailTurnIndexDriver> | null>(null);
  useEffect(() => {
    if (!readTurnIndex || remoteEntries !== undefined) {
      turnIndexDriverRef.current?.dispose();
      turnIndexDriverRef.current = null;
      setInternalRemoteEntries(undefined);
      return;
    }
    const driver = createNavRailTurnIndexDriver({
      readTurnIndex: (tid, signal) => readTurnIndexRef.current!(tid, signal),
      onStateChange: next => setInternalRemoteEntries(next.entries),
    });
    turnIndexDriverRef.current = driver;
    return () => {
      driver.dispose();
      if (turnIndexDriverRef.current === driver) {
        turnIndexDriverRef.current = null;
      }
    };
  }, [readTurnIndex, remoteEntries !== undefined]);

  useEffect(() => {
    turnIndexDriverRef.current?.sync({
      isDesktopMain,
      enabled,
      leftGutterPx,
      ownerScope,
      threadId: threadId ?? null,
    });
  }, [enabled, isDesktopMain, leftGutterPx, ownerScope, threadId]);

  const effectiveRemoteEntries = remoteEntries !== undefined ? remoteEntries : internalRemoteEntries;

  const entries = useMemo<readonly ResolvedNavEntry[]>(() => {
    if (!idleReady) return [];
    const localEntries = extractUserMessageNavEntries(items).map<ResolvedNavEntry>(entry => {
      const sourceItem = localItemById.get(entry.messageId);
      return {
        ...entry,
        loaded: true,
        mediaThumbs: deriveItemMediaThumbs(sourceItem),
        artifacts: deriveItemArtifacts(sourceItem),
        bookmarkKey: entry.id || entry.messageId || null,
      };
    });
    const prunedRemoteEntries =
      threadId && effectiveRemoteEntries
        ? effectiveRemoteEntries.filter(entry => !(entry.turnId && isTurnIdEvictedByEdit(threadId, entry.turnId)))
        : effectiveRemoteEntries;
    return mergeLocalAndRemoteNavEntries(localEntries, prunedRemoteEntries);
  }, [effectiveRemoteEntries, idleReady, items, localItemById, threadId]);

  const visible = idleReady && shouldShowUserMessageNavRail(entries.length, leftGutterPx, { isDesktopMain, enabled });
  const prevGroupsRef = useRef<readonly StableNavEntryGroup<ResolvedNavEntry>[]>([]);
  // 按 6072e9be6 恢复（LP-0306）：按 64 项稳定分组复用未变更组引用，连续定高挂载于独立可滚轨道
  const groups = useMemo(() => {
    const next = computeStableNavGroups(entries, prevGroupsRef.current);
    prevGroupsRef.current = next;
    return next;
  }, [entries]);

  return { entries, groups, visible };
}

export function useNavRailRemoteJump({
  entries,
  visible,
  ownerScope,
  threadId,
  activeMessageId,
  storage,
  asideRef,
  onBeforeScrollNavigate,
  onJumpToMessage,
  onJumpToRemoteTurn,
  verifyRemoteTarget,
}: {
  readonly entries: readonly ResolvedNavEntry[];
  readonly visible: boolean;
  readonly ownerScope: string;
  readonly threadId: string | null;
  readonly activeMessageId: string | null;
  readonly storage?: Storage;
  readonly asideRef: MutableRefObject<HTMLElement | null>;
  readonly onBeforeScrollNavigate?: () => void;
  readonly onJumpToMessage: (messageId: string, entry: UserMessageNavEntry) => boolean | void;
  readonly onJumpToRemoteTurn?: (entry: ResolvedNavEntry, options: { readonly signal: AbortSignal }) => Promise<NavRemoteJumpResult>;
  readonly verifyRemoteTarget?: (target: {
    readonly messageId: string;
    readonly turnId: string | null;
    readonly entry: ResolvedNavEntry;
    readonly result: NavRemoteJumpResult;
  }) => boolean;
}) {
  const bookmarkStore = useMemo(() => {
    let resolvedStorage: Storage | null = storage ?? null;
    if (!resolvedStorage && typeof window !== "undefined") {
      try {
        resolvedStorage = window.localStorage ?? null;
      } catch {
        resolvedStorage = null;
      }
    }
    return createBookmarkStore({ storage: resolvedStorage });
  }, [storage]);
  const [bookmarks, setBookmarks] = useState<Set<string>>(() => (threadId ? new Set<string>(bookmarkStore.list(ownerScope, threadId)) : new Set<string>()));
  const [loadingEntryId, setLoadingEntryId] = useState<string | null>(null);
  const remoteAbortRef = useRef<AbortController | null>(null);
  const lastNavigatedEntryIdRef = useRef<string | null>(null);

  useEffect(() => {
    setBookmarks(threadId ? new Set<string>(bookmarkStore.list(ownerScope, threadId)) : new Set<string>());
    setLoadingEntryId(null);
    lastNavigatedEntryIdRef.current = null;
    remoteAbortRef.current?.abort();
    remoteAbortRef.current = null;
  }, [bookmarkStore, ownerScope, threadId]);

  // 隐藏时立即中止在途远程加载请求
  useEffect(() => {
    if (!visible) {
      remoteAbortRef.current?.abort();
      remoteAbortRef.current = null;
    }
  }, [visible]);

  useEffect(
    () => () => {
      remoteAbortRef.current?.abort();
    },
    [],
  );

  const toggleBookmark = useCallback(
    (bookmarkKey: string) => {
      if (!threadId || !bookmarkKey) return;
      bookmarkStore.toggle(ownerScope, threadId, bookmarkKey);
      setBookmarks(new Set<string>(bookmarkStore.list(ownerScope, threadId)));
    },
    [bookmarkStore, ownerScope, threadId],
  );

  const executeEntryJump = useCallback(
    async (entry: ResolvedNavEntry) => {
      lastNavigatedEntryIdRef.current = entry.id;
      onBeforeScrollNavigate?.();
      if (entry.loaded) {
        onJumpToMessage(entry.messageId, entry);
        return;
      }
      remoteAbortRef.current?.abort();
      const abortController = new AbortController();
      remoteAbortRef.current = abortController;
      setLoadingEntryId(entry.id);
      try {
        const outcome = await runRemoteNavEntryJump({
          entry,
          signal: abortController.signal,
          onJumpToRemoteTurn,
          verifyTarget: verifyRemoteTarget,
        });
        if (outcome.ok) {
          // 远端 turnsAround 返回后直接交由 ConversationPane 定位（若新窗口尚未 commit 到 visibleItems，则由其 pendingRemoteJump 监听下一轮 commit 自动执行，
          // 替代旧固定 32ms 盲等）；目标不存在或已被删除时静默中止，绝不误跳相邻消息且不弹报错 Toast（OPT-035）。
          onJumpToMessage(outcome.messageId, { ...entry, loaded: false, messageId: outcome.messageId, turnId: outcome.turnId } as Parameters<
            typeof onJumpToMessage
          >[1]);
        }
      } finally {
        if (remoteAbortRef.current === abortController) {
          remoteAbortRef.current = null;
          setLoadingEntryId(null);
        }
      }
    },
    [onBeforeScrollNavigate, onJumpToMessage, onJumpToRemoteTurn, verifyRemoteTarget],
  );

  // 全局 Alt+ArrowUp / Alt+ArrowDown 快捷键（避让 defaultPrevented / 输入区 / 模态框 / 右侧栏 / 隐藏容器，支持跨远端条目）
  useEffect(() => {
    if (!visible || entries.length === 0 || typeof window === "undefined") return;
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (isNavShortcutBlockedTarget(event.target, asideRef.current)) return;
      event.preventDefault();
      const target = resolveGlobalNavShortcutTarget({
        entries,
        activeMessageId,
        fallbackEntryId: lastNavigatedEntryIdRef.current,
        key: event.key,
      });
      if (target) {
        void executeEntryJump(target);
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [activeMessageId, asideRef, entries, executeEntryJump, visible]);

  return {
    bookmarkStore,
    bookmarks,
    loadingEntryId,
    toggleBookmark,
    executeEntryJump,
  };
}

export function useNavRailTrackScrub({
  entries,
  trackRef,
  scrubbing,
  setScrubbing,
  setHoveredIdx,
  setPreviewState,
  schedulePreviewShow,
  schedulePreviewHide,
  suppressClickUntilRef,
  onBeforeScrollNavigate,
  onJumpToMessage,
  onExecuteEntryJump,
  onScrollToVirtualTurn,
}: {
  readonly entries: readonly ResolvedNavEntry[];
  readonly trackRef: MutableRefObject<HTMLDivElement | null>;
  readonly scrubbing: boolean;
  readonly setScrubbing: Dispatch<SetStateAction<boolean>>;
  readonly setHoveredIdx: Dispatch<SetStateAction<number>>;
  readonly setPreviewState: Dispatch<SetStateAction<NavPreviewState | null>>;
  readonly schedulePreviewShow: (entry: ResolvedNavEntry, topPx: number, index: number, immediate?: boolean) => void;
  readonly schedulePreviewHide: () => void;
  readonly suppressClickUntilRef: MutableRefObject<number>;
  readonly onBeforeScrollNavigate?: () => void;
  readonly onJumpToMessage: (messageId: string, entry: UserMessageNavEntry) => boolean | void;
  readonly onExecuteEntryJump: (entry: ResolvedNavEntry) => void | Promise<void>;
  readonly onScrollToVirtualTurn?: (entry: ResolvedNavEntry) => void;
}) {
  const pointerDownActiveRef = useRef(false);
  const scrubbingMovedRef = useRef(false);
  const scrubbingEntryRef = useRef<ResolvedNavEntry | null>(null);
  const scrubPointerIdRef = useRef<number | null>(null);

  const resolveEntryFromPointerY = useCallback(
    (clientY: number): NavPreviewState | null => {
      const track = trackRef.current;
      if (!track || entries.length === 0) return null;
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return null;
      const idx = resolveNavEntryIndexFromTrackY(clientY, rect.top, track.scrollTop, entries.length);
      const entry = entries[idx];
      if (!entry) return null;
      return { entry, topPx: Math.max(8, Math.min(rect.height - 8, clientY - rect.top)), index: idx };
    },
    [entries, trackRef],
  );

  // 用户要求（OPT-035 缺陷 1 修复）：
  // 不在 pointerdown 瞬间调用 setPointerCapture，避免吞掉内部刻度 <button> 的原生点击事件；
  // 仅在 pointermove 实际跨入不同刻度后再捕获指针进入拖扫模式，无拖动点按统一收敛至 onExecuteEntryJump 并防重点击。
  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const hit = resolveEntryFromPointerY(event.clientY);
      if (!hit) return;
      pointerDownActiveRef.current = true;
      scrubPointerIdRef.current = event.pointerId;
      scrubbingMovedRef.current = false;
      scrubbingEntryRef.current = hit.entry;
      setHoveredIdx(hit.index);
      schedulePreviewShow(hit.entry, hit.topPx, hit.index, true);
    },
    [resolveEntryFromPointerY, schedulePreviewShow, setHoveredIdx],
  );

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!pointerDownActiveRef.current && !scrubbing) return;
      if (scrubPointerIdRef.current !== null && event.pointerId !== scrubPointerIdRef.current) return;
      const hit = resolveEntryFromPointerY(event.clientY);
      if (!hit) return;
      if (!scrubbingMovedRef.current) {
        if (scrubbingEntryRef.current?.id === hit.entry.id) return;
        scrubbingMovedRef.current = true;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setScrubbing(true);
      }
      scrubbingEntryRef.current = hit.entry;
      setHoveredIdx(hit.index);
      setPreviewState(hit);
      // 拖扫期间仅即时定位已加载项，扫过未加载项绝不触发远程补载
      if (hit.entry.loaded) {
        onBeforeScrollNavigate?.();
        if (onScrollToVirtualTurn) onScrollToVirtualTurn(hit.entry);
        else onJumpToMessage(hit.entry.messageId, hit.entry);
      }
    },
    [onBeforeScrollNavigate, onJumpToMessage, onScrollToVirtualTurn, resolveEntryFromPointerY, scrubbing, setHoveredIdx, setPreviewState, setScrubbing],
  );

  const handleTrackPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const isActive = pointerDownActiveRef.current || scrubbing;
      const decision = resolveTrackPointerEndAction({
        activePointerId: scrubPointerIdRef.current,
        eventPointerId: event.pointerId,
        scrubbing: isActive,
        didScrubMove: scrubbingMovedRef.current,
      });
      if (!decision.shouldEnd) return;
      if (scrubbing) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
      pointerDownActiveRef.current = false;
      scrubPointerIdRef.current = null;
      setScrubbing(false);
      const target = scrubbingEntryRef.current;
      scrubbingEntryRef.current = null;
      scrubbingMovedRef.current = false;
      // 无论拖扫还是无拖动点按，均设置防重窗口抑制后续合成 click 双重触发；无拖动点按统一走 onExecuteEntryJump（覆盖已加载与未加载项）。
      suppressClickUntilRef.current = Date.now() + 260;
      if (!decision.suppressNextClick && target) {
        void onExecuteEntryJump(target);
      }
      schedulePreviewHide();
    },
    [onExecuteEntryJump, schedulePreviewHide, scrubbing, setScrubbing, suppressClickUntilRef],
  );

  // 按 6072e9be6 恢复（LP-0588）：pointercancel 与 lostpointercapture 均清理 scrubbing 防止失焦卡死
  const handleTrackPointerCancelOrLost = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const isActive = pointerDownActiveRef.current || scrubbing;
      const decision = resolveTrackPointerEndAction({
        activePointerId: scrubPointerIdRef.current,
        eventPointerId: event.pointerId,
        scrubbing: isActive,
        didScrubMove: scrubbingMovedRef.current,
        isCancelOrLost: true,
      });
      if (!decision.shouldEnd) return;
      pointerDownActiveRef.current = false;
      scrubPointerIdRef.current = null;
      setScrubbing(false);
      scrubbingMovedRef.current = false;
      scrubbingEntryRef.current = null;
      if (decision.suppressNextClick) {
        suppressClickUntilRef.current = Date.now() + 260;
      }
      setPreviewState(null);
      setHoveredIdx(-1);
    },
    [scrubbing, setHoveredIdx, setPreviewState, setScrubbing, suppressClickUntilRef],
  );

  return {
    handleTrackPointerDown,
    handleTrackPointerMove,
    handleTrackPointerUp,
    handleTrackPointerCancelOrLost,
  };
}
