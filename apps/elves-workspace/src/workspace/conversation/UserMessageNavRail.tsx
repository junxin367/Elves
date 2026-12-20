import { cn } from "@elves/ui";
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  USER_MSG_NAV_FLASH_MS,
  USER_MSG_NAV_HOVER_DELAY_MS as PROTOCOL_MIN_HOVER_DELAY_MS,
  USER_MSG_NAV_TICK_STEP_PX,
  computeProximityLevels,
} from "../../protocol/conversation/user-message-nav";
import { notice as protocolNotice } from "../../protocol/ui/host-hooks";
import { useThemeStore } from "../../stores/themeStore";
import {
  NavPreviewBubble,
  type NavArtifactChip,
  type NavRemoteEntry,
  type NavRemoteJumpResult,
  type ResolvedNavEntry,
  resolveNavScrollBehavior,
} from "./UserMessageNavPreview";
import {
  type NavPreviewState,
  NavSyncErrorNotice,
  NavTickGroup,
  useNavRailRemoteJump,
  useNavRailTrackScrub,
  useNavRailTurnIndexEntries,
} from "./UserMessageNavRailParts";
import {
  type NavRailKeyAction,
  type NavRailTurnIndexDriverOptions,
  type NavRailTurnIndexDriverState,
  type NavRailTurnIndexTarget,
  type NavTurnIndexResponseLike,
  type RemoteNavJumpOutcome,
  type StableNavEntryGroup,
  type UserMessageNavRailProps,
  computeStableNavGroups,
  createNavRailTurnIndexDriver,
  evaluateNavRailKeyAction,
  mergeLocalAndRemoteNavEntries,
  resolveGlobalNavShortcutTarget,
  resolveLiveNavPreviewEntry,
  resolveNavEntryIndexFromTrackY,
  resolveTrackPointerEndAction,
  runRemoteNavEntryJump,
  scheduleNavIdleTask,
  shouldCloseNavPreviewOnBlur,
} from "./userMessageNavRailModel";

export { USER_MSG_NAV_FLASH_MS, USER_MSG_NAV_TICK_STEP_PX, resolveNavScrollBehavior };
export type { NavArtifactChip, NavRemoteEntry, NavRemoteJumpResult, ResolvedNavEntry };
export {
  type NavRailKeyAction,
  type NavRailTurnIndexDriverOptions,
  type NavRailTurnIndexDriverState,
  type NavRailTurnIndexTarget,
  type NavTurnIndexResponseLike,
  type RemoteNavJumpOutcome,
  type StableNavEntryGroup,
  type UserMessageNavRailProps,
  computeStableNavGroups,
  createNavRailTurnIndexDriver,
  evaluateNavRailKeyAction,
  mergeLocalAndRemoteNavEntries,
  resolveGlobalNavShortcutTarget,
  resolveLiveNavPreviewEntry,
  resolveNavEntryIndexFromTrackY,
  resolveTrackPointerEndAction,
  runRemoteNavEntryJump,
  scheduleNavIdleTask,
  shouldCloseNavPreviewOnBlur,
};

function useNavRailPreviewAndKeyboard({
  entries,
  visible,
  ownerScope,
  threadId,
  resetScopeToken,
  effectiveHoverDelayMs,
  scrubbing,
  asideRef,
  trackRef,
}: {
  readonly entries: readonly ResolvedNavEntry[];
  readonly visible: boolean;
  readonly ownerScope: string;
  readonly threadId: string | null;
  readonly resetScopeToken: unknown;
  readonly effectiveHoverDelayMs: number;
  readonly scrubbing: boolean;
  readonly asideRef: MutableRefObject<HTMLElement | null>;
  readonly trackRef: MutableRefObject<HTMLDivElement | null>;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number>(-1);
  const [previewState, setPreviewState] = useState<NavPreviewState | null>(null);

  const tickRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const bookmarkBtnRef = useRef<HTMLButtonElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewOpenRef = useRef(false);
  const previewStateRef = useRef<NavPreviewState | null>(null);
  const suppressNextFocusPreviewRef = useRef(false);
  const pointerInsideRailRef = useRef(false);
  const pointerInsidePreviewRef = useRef(false);
  const pendingFocusBookmarkRef = useRef(false);

  previewOpenRef.current = previewState !== null;
  previewStateRef.current = previewState;

  // 按 6072e9be6 恢复（LP-0589）：原生 DOM keydown 监听挂在 aside 容器上，在事件冒泡出 <aside> 到达 #messages 之前
  // 截断 Escape（preventDefault + stopPropagation），隐藏预览、抑制 focusin 自动重开并回焦原刻度按钮。
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside || !visible) return;
    const onNativeKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !previewStateRef.current) return;
      const targetIndex = previewStateRef.current.index;
      event.preventDefault();
      event.stopPropagation();
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      previewOpenRef.current = false;
      previewStateRef.current = null;
      setPreviewState(null);
      setHoveredIdx(-1);
      suppressNextFocusPreviewRef.current = true;
      tickRefs.current.get(targetIndex)?.focus();
    };
    aside.addEventListener("keydown", onNativeKeyDown);
    return () => {
      aside.removeEventListener("keydown", onNativeKeyDown);
    };
  }, [asideRef, visible]);

  // 按 6072e9be6 恢复（LP-0589）：刻度按 ArrowRight 刚打开预览时，待书签按钮挂载后自动聚焦
  useLayoutEffect(() => {
    if (!pendingFocusBookmarkRef.current || !previewState) return;
    pendingFocusBookmarkRef.current = false;
    const btn = bookmarkBtnRef.current;
    if (btn && !btn.disabled) btn.focus();
  }, [previewState]);

  useEffect(() => {
    setPreviewState(null);
    setHoveredIdx(-1);
  }, [resetScopeToken, ownerScope, threadId]);

  useEffect(() => {
    if (!visible) {
      setPreviewState(null);
      setHoveredIdx(-1);
    }
  }, [visible]);

  const clearTimers = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  const schedulePreviewShow = useCallback(
    (entry: ResolvedNavEntry, topPx: number, index: number, immediate = false) => {
      clearTimers();
      // 已开预览状态或显式 immediate（键盘聚焦 / 拖扫）下 0ms 连续切项，否则强制等待 >= 300ms
      if (immediate || previewOpenRef.current) {
        setPreviewState({ entry, topPx, index });
        return;
      }
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null;
        setPreviewState({ entry, topPx, index });
      }, effectiveHoverDelayMs);
    },
    [clearTimers, effectiveHoverDelayMs],
  );

  const schedulePreviewHide = useCallback(() => {
    if (scrubbing) return;
    clearTimers();
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      setPreviewState(null);
      setHoveredIdx(-1);
    }, 180);
  }, [clearTimers, scrubbing]);

  // 按 6072e9be6 恢复（LP-0588）：焦点移出整个导航根节点时关闭预览卡
  const handleRootBlur = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      if (
        shouldCloseNavPreviewOnBlur({
          relatedTarget: event.relatedTarget,
          rootEl: asideRef.current,
          pointerInsideRail: pointerInsideRailRef.current,
          pointerInsidePreview: pointerInsidePreviewRef.current,
        })
      ) {
        clearTimers();
        setPreviewState(null);
        setHoveredIdx(-1);
      }
    },
    [asideRef, clearTimers],
  );

  const registerTickRef = useCallback((index: number, node: HTMLButtonElement | null) => {
    if (node) tickRefs.current.set(index, node);
    else tickRefs.current.delete(index);
  }, []);

  const handleTickFocus = useCallback(
    (entry: ResolvedNavEntry, idx: number, buttonEl: HTMLButtonElement) => {
      if (suppressNextFocusPreviewRef.current) {
        suppressNextFocusPreviewRef.current = false;
        return;
      }
      const trackTop = trackRef.current?.getBoundingClientRect().top ?? 0;
      const tickRect = buttonEl.getBoundingClientRect();
      setHoveredIdx(idx);
      schedulePreviewShow(entry, tickRect.top - trackTop + tickRect.height / 2, idx, true);
    },
    [schedulePreviewShow, trackRef],
  );

  const handleTickHover = useCallback(
    (entry: ResolvedNavEntry, idx: number, buttonEl: HTMLButtonElement) => {
      const trackTop = trackRef.current?.getBoundingClientRect().top ?? 0;
      const tickRect = buttonEl.getBoundingClientRect();
      setHoveredIdx(idx);
      schedulePreviewShow(entry, tickRect.top - trackTop + tickRect.height / 2, idx);
    },
    [schedulePreviewShow, trackRef],
  );

  // 按 6072e9be6 恢复（LP-0589）：键盘刻度漫游避让 Alt+Arrow、ArrowRight 先开预览并检查书签禁态、Esc 阻断冒泡
  const handleTickKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
      const entry = entries[idx];
      const canBookmark = Boolean(entry?.bookmarkKey && threadId);
      const action = evaluateNavRailKeyAction({
        key: event.key,
        altKey: event.altKey,
        source: "tick",
        index: idx,
        totalEntries: entries.length,
        previewOpen: previewOpenRef.current,
        canBookmark,
      });
      if (action.kind === "noop") return;
      if (action.preventDefault) event.preventDefault();
      if (action.stopPropagation) event.stopPropagation();
      if (action.kind === "focus-tick") {
        tickRefs.current.get(action.targetIndex)?.focus();
      } else if (action.kind === "open-and-focus-bookmark") {
        if (action.openPreview && entry) {
          const trackTop = trackRef.current?.getBoundingClientRect().top ?? 0;
          const tickRect = event.currentTarget.getBoundingClientRect();
          setHoveredIdx(idx);
          schedulePreviewShow(entry, tickRect.top - trackTop + tickRect.height / 2, idx, true);
        }
        if (action.focusBookmark) {
          const btn = bookmarkBtnRef.current;
          if (btn && !btn.disabled) btn.focus();
          else pendingFocusBookmarkRef.current = true;
        }
      } else if (action.kind === "close-preview") {
        clearTimers();
        setPreviewState(null);
        setHoveredIdx(-1);
        suppressNextFocusPreviewRef.current = true;
        tickRefs.current.get(action.targetIndex)?.focus();
      }
    },
    [clearTimers, entries, schedulePreviewShow, threadId, trackRef],
  );

  const handlePreviewKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!previewState) return;
      const isBookmarkTarget = event.target === bookmarkBtnRef.current;
      const action = evaluateNavRailKeyAction({
        key: event.key,
        altKey: event.altKey,
        source: isBookmarkTarget ? "bookmark" : "preview",
        index: previewState.index,
        totalEntries: entries.length,
        previewOpen: true,
        canBookmark: Boolean(previewState.entry.bookmarkKey && threadId),
      });
      if (action.kind === "noop") return;
      if (action.preventDefault) event.preventDefault();
      if (action.stopPropagation) event.stopPropagation();
      if (action.kind === "focus-tick") {
        tickRefs.current.get(action.targetIndex)?.focus();
      } else if (action.kind === "close-preview") {
        clearTimers();
        setPreviewState(null);
        setHoveredIdx(-1);
        suppressNextFocusPreviewRef.current = true;
        tickRefs.current.get(action.targetIndex)?.focus();
      }
    },
    [clearTimers, entries.length, previewState, threadId],
  );

  return {
    hoveredIdx,
    setHoveredIdx,
    previewState,
    setPreviewState,
    bookmarkBtnRef,
    hideTimerRef,
    pointerInsideRailRef,
    pointerInsidePreviewRef,
    clearTimers,
    schedulePreviewShow,
    schedulePreviewHide,
    handleRootBlur,
    registerTickRef,
    handleTickFocus,
    handleTickHover,
    handleTickKeyDown,
    handlePreviewKeyDown,
  };
}

/**
 * OPT-012 左侧用户消息导览刻度栏（UserMessageNavRail）：
 * - 严格在桌面主会话、已确认用户消息 >= 4 条且左侧留白 >= 48px 时显示；
 * - 强制最小 300ms 悬停延迟（移出取消、已开预览 0ms 连续切项、移入预览卡保活）、邻项 data-proximity 0/1/2/3 波浪梯度；
 * - 64 项分组、书签按 scope+threadId 隔离持久化（复用 protocol/user-message-nav.ts::createBookmarkStore）、点击书签不冒泡不跳转；
 * - 按住拖扫仅即时定位已加载项（扫过未加载项不触发远端补载，松手抑制合成 click）；
 * - 键盘 ArrowUp/Down 漫游、ArrowRight 进书签、Esc 回焦、全局 Alt+ArrowUp/Down 避让输入/模态/右侧栏/隐藏容器。
 */
export function UserMessageNavRail({
  items,
  leftGutterPx,
  isDesktopMain,
  enabled = true,
  ownerScope = "default",
  threadId = null,
  activeMessageId = null,
  hoverDelayMs = PROTOCOL_MIN_HOVER_DELAY_MS,
  remoteEntries,
  readTurnIndex,
  onNavGutterEligibleChange,
  syncErrorMessage = null,
  syncLoading = false,
  onRetrySync,
  onBeforeScrollNavigate,
  onJumpToMessage,
  onJumpToRemoteTurn,
  verifyRemoteTarget,
  onScrollToVirtualTurn,
  // 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/conversation/user-message-nav.js:786；未传回调时默认回落全局 protocolNotice。
  onNotice = protocolNotice,
  storage,
  className,
}: UserMessageNavRailProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  // 强制最小 300ms 悬停延迟，即使外部错误传入更小值也钳位至 300ms
  const effectiveHoverDelayMs = Math.max(PROTOCOL_MIN_HOVER_DELAY_MS, Number.isFinite(hoverDelayMs) ? hoverDelayMs : PROTOCOL_MIN_HOVER_DELAY_MS);

  const { entries, groups, visible } = useNavRailTurnIndexEntries({
    items,
    leftGutterPx,
    isDesktopMain,
    enabled,
    ownerScope,
    threadId,
    remoteEntries,
    readTurnIndex,
    onNavGutterEligibleChange,
  });

  const [scrubbing, setScrubbing] = useState(false);
  const asideRef = useRef<HTMLElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const suppressClickUntilRef = useRef<number>(0);

  const { bookmarkStore, bookmarks, loadingEntryId, jumpErrorByEntry, toggleBookmark, executeEntryJump } = useNavRailRemoteJump({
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
    onNotice,
  });

  const {
    hoveredIdx,
    setHoveredIdx,
    previewState,
    setPreviewState,
    bookmarkBtnRef,
    hideTimerRef,
    pointerInsideRailRef,
    pointerInsidePreviewRef,
    clearTimers,
    schedulePreviewShow,
    schedulePreviewHide,
    handleRootBlur,
    registerTickRef,
    handleTickFocus,
    handleTickHover,
    handleTickKeyDown,
    handlePreviewKeyDown,
  } = useNavRailPreviewAndKeyboard({
    entries,
    visible,
    ownerScope,
    threadId,
    resetScopeToken: bookmarkStore,
    effectiveHoverDelayMs,
    scrubbing,
    asideRef,
    trackRef,
  });

  const { handleTrackPointerDown, handleTrackPointerMove, handleTrackPointerUp, handleTrackPointerCancelOrLost } = useNavRailTrackScrub({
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
    onScrollToVirtualTurn,
  });

  const proximityLevels = useMemo(() => (hoveredIdx >= 0 ? computeProximityLevels(hoveredIdx, entries.length) : null), [hoveredIdx, entries.length]);

  const handleTickClick = useCallback(
    (entry: ResolvedNavEntry) => {
      if (Date.now() < suppressClickUntilRef.current) return;
      void executeEntryJump(entry);
    },
    [executeEntryJump],
  );

  const livePreviewEntry = useMemo(() => (previewState ? resolveLiveNavPreviewEntry(entries, previewState.entry) : null), [entries, previewState]);
  const showSyncNotice = Boolean(syncErrorMessage && isDesktopMain && enabled && leftGutterPx >= 48);
  const showTicks = visible && entries.length > 0;
  if (!showTicks && !showSyncNotice) return null;

  return (
    <aside
      ref={asideRef}
      data-role="user-message-nav-rail"
      data-entry-count={entries.length}
      data-group-count={groups.length}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-sync-error={showSyncNotice ? "true" : undefined}
      // 按 6072e9be6 恢复（LP-0587）：旧位置 assets/harness/features/conversation/user-message-nav.js:2209
      aria-label="用户消息导航"
      onBlur={handleRootBlur}
      className={cn(
        "user-msg-nav pointer-events-none absolute top-4 bottom-4 left-2 z-20 flex w-7 flex-col items-start justify-center select-none [-webkit-user-select:none]",
        className,
      )}
    >
      {/* 按 6072e9be6 恢复（LP-0584）：旧位置 assets/harness/features/conversation/user-message-nav-status.js:75-87；同步失败时保留本地刻度列表且将重试提示置于 DOM 首位（刻度区用 order-first 维持原视觉顺序）。 */}
      {showSyncNotice ? <NavSyncErrorNotice syncErrorMessage={syncErrorMessage} syncLoading={syncLoading} onRetrySync={onRetrySync} /> : null}

      {showTicks ? (
        <div
          className="relative order-first flex max-h-[70%] w-7 flex-col"
          onMouseEnter={() => {
            pointerInsideRailRef.current = true;
            if (hideTimerRef.current) {
              clearTimeout(hideTimerRef.current);
              hideTimerRef.current = null;
            }
          }}
          onMouseLeave={() => {
            pointerInsideRailRef.current = false;
            schedulePreviewHide();
          }}
        >
          <div
            ref={trackRef}
            role="navigation"
            // 按 6072e9be6 恢复（LP-0587）：旧位置 assets/harness/features/conversation/user-message-nav.js:2212
            aria-label="用户消息刻度列表"
            data-role="user-msg-nav-track"
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onPointerCancel={handleTrackPointerCancelOrLost}
            onLostPointerCapture={handleTrackPointerCancelOrLost}
            className="pointer-events-auto relative flex max-h-full w-7 flex-col items-start overflow-x-hidden overflow-y-auto [scrollbar-width:none]"
          >
            {groups.map(group => (
              <NavTickGroup
                key={group.key}
                group={group}
                bookmarks={bookmarks}
                activeMessageId={activeMessageId}
                proximityLevels={proximityLevels}
                registerTickRef={registerTickRef}
                onTickClick={handleTickClick}
                onToggleBookmark={toggleBookmark}
                onTickFocus={handleTickFocus}
                onTickKeyDown={handleTickKeyDown}
                onTickHover={handleTickHover}
              />
            ))}
          </div>

          {previewState && livePreviewEntry ? (
            <NavPreviewBubble
              entry={livePreviewEntry}
              bookmarked={Boolean(livePreviewEntry.bookmarkKey && bookmarks.has(livePreviewEntry.bookmarkKey))}
              canBookmark={Boolean(livePreviewEntry.bookmarkKey && threadId)}
              topOffsetPx={previewState.topPx}
              loading={loadingEntryId === livePreviewEntry.id || loadingEntryId === previewState.entry.id}
              errorText={jumpErrorByEntry[livePreviewEntry.id] ?? jumpErrorByEntry[previewState.entry.id] ?? ""}
              bookmarkBtnRef={bookmarkBtnRef}
              onToggleBookmark={toggleBookmark}
              onJump={entry => {
                void executeEntryJump(entry);
              }}
              onRetryRemote={entry => {
                void executeEntryJump(entry);
              }}
              onKeyDown={handlePreviewKeyDown}
              onMouseEnter={() => {
                pointerInsidePreviewRef.current = true;
                clearTimers();
              }}
              onMouseLeave={() => {
                pointerInsidePreviewRef.current = false;
                schedulePreviewHide();
              }}
            />
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
