import { Button, cn } from "@elves/ui";
import { type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  USER_MSG_NAV_FLASH_MS,
  USER_MSG_NAV_HOVER_DELAY_MS as PROTOCOL_MIN_HOVER_DELAY_MS,
  USER_MSG_NAV_TICK_STEP_PX,
  computeProximityLevels,
  createBookmarkStore,
} from "../../protocol/conversation/user-message-nav";
import { formatNavJumpFailureMessage } from "../../protocol/conversation/user-message-nav-status";
import { useThemeStore } from "../../stores/themeStore";
import {
  type TranscriptItem,
  USER_MSG_NAV_GROUP_SIZE,
  type UserMessageNavEntry,
  extractUserMessageNavEntries,
  groupUserMessageNavEntries,
  shouldShowUserMessageNavRail,
} from "./conversationModel";
import {
  NavPreviewBubble,
  type NavArtifactChip,
  type NavRemoteEntry,
  type NavRemoteJumpResult,
  type ResolvedNavEntry,
  deriveItemArtifacts,
  isNavShortcutBlockedTarget,
  resolveNavScrollBehavior,
} from "./UserMessageNavPreview";

export { USER_MSG_NAV_FLASH_MS, USER_MSG_NAV_TICK_STEP_PX, resolveNavScrollBehavior };
export type { NavArtifactChip, NavRemoteEntry, NavRemoteJumpResult, ResolvedNavEntry };

export interface UserMessageNavRailProps {
  readonly items: readonly TranscriptItem[];
  readonly leftGutterPx: number;
  readonly isDesktopMain: boolean;
  readonly enabled?: boolean;
  readonly ownerScope?: string;
  readonly threadId?: string | null;
  readonly activeMessageId?: string | null;
  readonly hoverDelayMs?: number;
  readonly remoteEntries?: readonly NavRemoteEntry[];
  readonly syncErrorMessage?: string | null;
  readonly onRetrySync?: () => void;
  readonly onBeforeScrollNavigate?: () => void;
  readonly onJumpToMessage: (messageId: string, entry: UserMessageNavEntry) => void;
  readonly onJumpToRemoteTurn?: (entry: ResolvedNavEntry, options: { readonly signal: AbortSignal }) => Promise<NavRemoteJumpResult>;
  readonly onScrollToVirtualTurn?: (entry: ResolvedNavEntry) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly storage?: Storage;
  readonly className?: string;
}

const PROXIMITY_BAR_WIDTH_CLASS: Readonly<Record<number, string>> = {
  0: "w-[26px] bg-fg",
  1: "w-[20px] bg-fg/80",
  2: "w-[14px] bg-muted/75",
  3: "w-[10px] bg-muted/60",
};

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
  syncErrorMessage = null,
  onRetrySync,
  onBeforeScrollNavigate,
  onJumpToMessage,
  onJumpToRemoteTurn,
  onScrollToVirtualTurn,
  onNotice,
  storage,
  className,
}: UserMessageNavRailProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  // 强制最小 300ms 悬停延迟，即使外部错误传入更小值也钳位至 300ms
  const effectiveHoverDelayMs = Math.max(PROTOCOL_MIN_HOVER_DELAY_MS, Number.isFinite(hoverDelayMs) ? hoverDelayMs : PROTOCOL_MIN_HOVER_DELAY_MS);

  const localItemById = useMemo(() => {
    const map = new Map<string, TranscriptItem>();
    for (const item of items) map.set(item.id, item);
    return map;
  }, [items]);

  const entries = useMemo<readonly ResolvedNavEntry[]>(() => {
    const localEntries = extractUserMessageNavEntries(items).map<ResolvedNavEntry>(entry => ({
      ...entry,
      loaded: true,
      artifacts: deriveItemArtifacts(localItemById.get(entry.messageId)),
      bookmarkKey: entry.id || entry.messageId || null,
    }));
    if (!remoteEntries || remoteEntries.length === 0) return localEntries;

    const localByTurn = new Map<string, ResolvedNavEntry>();
    for (const entry of localEntries) {
      if (entry.turnId) localByTurn.set(entry.turnId, entry);
      if (entry.messageId) localByTurn.set(entry.messageId, entry);
    }

    const merged: ResolvedNavEntry[] = [];
    const consumedLocal = new Set<string>();
    for (const remote of remoteEntries) {
      const matched = (remote.turnId && localByTurn.get(remote.turnId)) || (remote.messageId && localByTurn.get(remote.messageId)) || null;
      if (matched) {
        consumedLocal.add(matched.id);
        merged.push({
          ...matched,
          ordinal: merged.length + 1,
          artifacts: matched.artifacts.length > 0 ? matched.artifacts : (remote.artifacts ?? []),
        });
      } else {
        const stableKey =
          remote.bookmarkKey !== undefined
            ? remote.bookmarkKey
            : remote.turnId || remote.messageId || (remote.turnSeq != null ? `seq:${remote.turnSeq}` : null);
        merged.push({
          id: remote.id,
          ordinal: merged.length + 1,
          messageId: remote.messageId || remote.id,
          turnId: remote.turnId ?? null,
          turnSeq: remote.turnSeq ?? null,
          userPreview: remote.userPreview,
          replyPreview: remote.replyPreview ?? "",
          loaded: remote.loaded === true,
          artifacts: remote.artifacts ?? [],
          bookmarkKey: stableKey,
        });
      }
    }
    for (const local of localEntries) {
      if (!consumedLocal.has(local.id)) {
        merged.push({ ...local, ordinal: merged.length + 1 });
      }
    }
    return merged;
  }, [items, localItemById, remoteEntries]);

  const visible = shouldShowUserMessageNavRail(entries.length, leftGutterPx, { isDesktopMain, enabled });
  const groups = useMemo(() => groupUserMessageNavEntries(entries, USER_MSG_NAV_GROUP_SIZE), [entries]);
  const [selectedGroupIdx, setSelectedGroupIdx] = useState(0);
  const safeGroupIdx = groups.length > 0 ? Math.min(selectedGroupIdx, groups.length - 1) : 0;
  const activeGroup = groups[safeGroupIdx] ?? null;
  const visibleEntries = (activeGroup?.entries ?? []) as readonly ResolvedNavEntry[];

  const bookmarkStore = useMemo(
    () =>
      createBookmarkStore({
        storage: storage ?? (typeof window !== "undefined" ? window.localStorage : null),
      }),
    [storage],
  );
  const [bookmarks, setBookmarks] = useState<Set<string>>(() => (threadId ? new Set<string>(bookmarkStore.list(ownerScope, threadId)) : new Set<string>()));
  const [hoveredIdx, setHoveredIdx] = useState<number>(-1);
  const [previewState, setPreviewState] = useState<{ entry: ResolvedNavEntry; topPx: number; index: number } | null>(null);
  const [loadingEntryId, setLoadingEntryId] = useState<string | null>(null);
  const [jumpErrorByEntry, setJumpErrorByEntry] = useState<Readonly<Record<string, string>>>({});
  const [scrubbing, setScrubbing] = useState(false);
  const suppressNextFocusPreviewRef = useRef(false);

  const asideRef = useRef<HTMLElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const tickRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const bookmarkBtnRef = useRef<HTMLButtonElement | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewOpenRef = useRef(false);
  const scrubbingMovedRef = useRef(false);
  const scrubbingEntryRef = useRef<ResolvedNavEntry | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const remoteAbortRef = useRef<AbortController | null>(null);

  previewOpenRef.current = previewState !== null;

  useEffect(() => {
    setBookmarks(threadId ? new Set<string>(bookmarkStore.list(ownerScope, threadId)) : new Set<string>());
    setPreviewState(null);
    setHoveredIdx(-1);
    setLoadingEntryId(null);
    setJumpErrorByEntry({});
    remoteAbortRef.current?.abort();
    remoteAbortRef.current = null;
  }, [bookmarkStore, ownerScope, threadId]);

  // 隐藏时立即中止在途远程加载请求
  useEffect(() => {
    if (!visible) {
      remoteAbortRef.current?.abort();
      remoteAbortRef.current = null;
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

  useEffect(
    () => () => {
      clearTimers();
      remoteAbortRef.current?.abort();
    },
    [clearTimers],
  );

  const toggleBookmark = useCallback(
    (bookmarkKey: string) => {
      if (!threadId || !bookmarkKey) return;
      bookmarkStore.toggle(ownerScope, threadId, bookmarkKey);
      setBookmarks(new Set<string>(bookmarkStore.list(ownerScope, threadId)));
    },
    [bookmarkStore, ownerScope, threadId],
  );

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

  const executeEntryJump = useCallback(
    async (entry: ResolvedNavEntry) => {
      onBeforeScrollNavigate?.();
      if (entry.loaded) {
        onJumpToMessage(entry.messageId, entry);
        return;
      }
      if (!onJumpToRemoteTurn) return;
      remoteAbortRef.current?.abort();
      const abortController = new AbortController();
      remoteAbortRef.current = abortController;
      setLoadingEntryId(entry.id);
      setJumpErrorByEntry(prev => {
        if (!prev[entry.id]) return prev;
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      try {
        const result = await onJumpToRemoteTurn(entry, { signal: abortController.signal });
        if (abortController.signal.aborted) return;
        if (!result?.ok) {
          const msg = formatNavJumpFailureMessage(result);
          setJumpErrorByEntry(prev => ({ ...prev, [entry.id]: msg }));
          onNotice?.(msg, true);
          return;
        }
        const resolvedMsgId = result.messageId || result.turnId || entry.messageId;
        onJumpToMessage(resolvedMsgId, { ...entry, messageId: resolvedMsgId, turnId: result.turnId ?? entry.turnId });
      } catch (error) {
        if (abortController.signal.aborted) return;
        const msg = formatNavJumpFailureMessage(error);
        setJumpErrorByEntry(prev => ({ ...prev, [entry.id]: msg }));
        onNotice?.(msg, true);
      } finally {
        if (remoteAbortRef.current === abortController) {
          remoteAbortRef.current = null;
          setLoadingEntryId(null);
        }
      }
    },
    [onBeforeScrollNavigate, onJumpToMessage, onJumpToRemoteTurn, onNotice],
  );

  // 全局 Alt+ArrowUp / Alt+ArrowDown 快捷键（避让 defaultPrevented / 输入区 / 模态框 / 右侧栏 / 隐藏容器）
  useEffect(() => {
    if (!visible || entries.length === 0 || typeof window === "undefined") return;
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (isNavShortcutBlockedTarget(event.target, asideRef.current)) return;
      event.preventDefault();
      const currentIdx = entries.findIndex(e => e.messageId === activeMessageId);
      const baseIdx = currentIdx >= 0 ? currentIdx : event.key === "ArrowUp" ? entries.length - 1 : 0;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIdx = Math.max(0, Math.min(entries.length - 1, baseIdx + delta));
      const target = entries[nextIdx];
      if (target) {
        void executeEntryJump(target);
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [activeMessageId, entries, executeEntryJump, visible]);

  const resolveEntryFromPointerY = useCallback(
    (clientY: number): { entry: ResolvedNavEntry; topPx: number; index: number } | null => {
      const track = trackRef.current;
      if (!track || visibleEntries.length === 0) return null;
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return null;
      const ratio = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
      const idx = Math.min(visibleEntries.length - 1, Math.floor(ratio * visibleEntries.length));
      const entry = visibleEntries[idx];
      if (!entry) return null;
      return { entry, topPx: Math.max(8, Math.min(rect.height - 8, clientY - rect.top)), index: idx };
    },
    [visibleEntries],
  );

  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const hit = resolveEntryFromPointerY(event.clientY);
      if (!hit) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setScrubbing(true);
      scrubbingMovedRef.current = false;
      scrubbingEntryRef.current = hit.entry;
      setHoveredIdx(hit.index);
      schedulePreviewShow(hit.entry, hit.topPx, hit.index, true);
    },
    [resolveEntryFromPointerY, schedulePreviewShow],
  );

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!scrubbing) return;
      const hit = resolveEntryFromPointerY(event.clientY);
      if (!hit) return;
      if (scrubbingEntryRef.current?.id !== hit.entry.id) {
        scrubbingMovedRef.current = true;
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
    [onBeforeScrollNavigate, onJumpToMessage, onScrollToVirtualTurn, resolveEntryFromPointerY, scrubbing],
  );

  const handleTrackPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!scrubbing) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      setScrubbing(false);
      const target = scrubbingEntryRef.current;
      const didScrubMove = scrubbingMovedRef.current;
      scrubbingEntryRef.current = null;
      scrubbingMovedRef.current = false;
      if (didScrubMove) {
        // 拖扫释放后抑制紧随的合成 click，防止对未加载项误触发远程补载或重复跳转
        suppressClickUntilRef.current = Date.now() + 260;
      } else if (target && target.loaded) {
        onBeforeScrollNavigate?.();
        onJumpToMessage(target.messageId, target);
      }
      schedulePreviewHide();
    },
    [onBeforeScrollNavigate, onJumpToMessage, schedulePreviewHide, scrubbing],
  );

  const cancelScrubbing = useCallback(() => {
    setScrubbing(false);
    scrubbingMovedRef.current = false;
    scrubbingEntryRef.current = null;
    setPreviewState(null);
    setHoveredIdx(-1);
  }, []);

  const proximityLevels = useMemo(
    () => (hoveredIdx >= 0 ? computeProximityLevels(hoveredIdx, visibleEntries.length) : null),
    [hoveredIdx, visibleEntries.length],
  );

  if (syncErrorMessage && isDesktopMain && enabled && leftGutterPx >= 48) {
    return (
      <aside
        ref={asideRef}
        data-role="user-message-nav-rail"
        data-sync-error="true"
        aria-label="用户消息导览同步提示"
        className={cn(
          "pointer-events-auto absolute top-4 left-2 z-20 flex max-w-[200px] flex-col gap-1 rounded-[8px] border border-line bg-surface p-2 text-[0.78571rem] text-warning-text shadow",
          className,
        )}
      >
        <span>{syncErrorMessage}</span>
        {onRetrySync ? (
          <Button variant="secondary" size="sm" compact onClick={onRetrySync}>
            重试加载目录
          </Button>
        ) : null}
      </aside>
    );
  }

  if (!visible || visibleEntries.length === 0) return null;

  return (
    <aside
      ref={asideRef}
      data-role="user-message-nav-rail"
      data-entry-count={entries.length}
      data-group-count={groups.length}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      aria-label="用户消息导览刻度栏"
      className={cn(
        "user-msg-nav pointer-events-none absolute top-4 bottom-4 left-2 z-20 flex w-7 flex-col items-start justify-center gap-1.5 select-none [-webkit-user-select:none]",
        className,
      )}
    >
      {groups.length > 1 ? (
        <div data-role="user-msg-nav-groups" className="pointer-events-auto flex flex-col gap-0.5 rounded-[6px] border border-line/70 bg-surface/90 p-0.5">
          {groups.map((group, idx) => (
            <button
              key={group.key}
              type="button"
              onClick={() => setSelectedGroupIdx(idx)}
              aria-label={`切换至第 ${group.label} 条用户消息`}
              className={cn(
                "elves-focus-ring cursor-pointer rounded-[4px] border-0 px-1 py-0.5 text-[length:var(--menu-description-font-size,10px)] tabular-nums",
                idx === safeGroupIdx ? "bg-accent-solid/15 font-medium text-accent-text" : "bg-transparent text-muted hover:bg-hover hover:text-fg",
              )}
            >
              {group.label}
            </button>
          ))}
        </div>
      ) : null}

      <div
        ref={trackRef}
        data-role="user-msg-nav-track"
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={handleTrackPointerUp}
        onPointerCancel={cancelScrubbing}
        onMouseLeave={schedulePreviewHide}
        className="pointer-events-auto relative flex max-h-[70%] w-7 flex-col items-start justify-center gap-0.5 py-1"
      >
        {visibleEntries.map((entry, idx) => {
          const isBookmarked = Boolean(entry.bookmarkKey && bookmarks.has(entry.bookmarkKey));
          const isCurrent = activeMessageId === entry.messageId;
          const proximity = proximityLevels ? proximityLevels.get(idx) : undefined;
          const proximityBarClass = proximity !== undefined ? PROXIMITY_BAR_WIDTH_CLASS[proximity] : undefined;

          return (
            <button
              key={entry.id}
              ref={node => {
                if (node) tickRefs.current.set(idx, node);
                else tickRefs.current.delete(idx);
              }}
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
                if (Date.now() < suppressClickUntilRef.current) {
                  event.preventDefault();
                  return;
                }
                void executeEntryJump(entry);
              }}
              onContextMenu={event => {
                event.preventDefault();
                event.stopPropagation();
                if (entry.bookmarkKey) toggleBookmark(entry.bookmarkKey);
              }}
              onFocus={event => {
                if (suppressNextFocusPreviewRef.current) {
                  suppressNextFocusPreviewRef.current = false;
                  return;
                }
                const trackTop = trackRef.current?.getBoundingClientRect().top ?? 0;
                const tickRect = event.currentTarget.getBoundingClientRect();
                setHoveredIdx(idx);
                schedulePreviewShow(entry, tickRect.top - trackTop + tickRect.height / 2, idx, true);
              }}
              onKeyDown={event => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  tickRefs.current.get(Math.min(visibleEntries.length - 1, idx + 1))?.focus();
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  tickRefs.current.get(Math.max(0, idx - 1))?.focus();
                } else if (event.key === "ArrowRight") {
                  event.preventDefault();
                  bookmarkBtnRef.current?.focus();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setPreviewState(null);
                  setHoveredIdx(-1);
                }
              }}
              onMouseEnter={event => {
                const trackTop = trackRef.current?.getBoundingClientRect().top ?? 0;
                const tickRect = event.currentTarget.getBoundingClientRect();
                setHoveredIdx(idx);
                schedulePreviewShow(entry, tickRect.top - trackTop + tickRect.height / 2, idx);
              }}
              className="user-msg-nav-tick elves-focus-ring group flex h-[12px] w-7 cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className={cn(
                  "block h-[3px] rounded-full transition-[width,background-color] duration-150 motion-reduce:transition-none",
                  proximityBarClass
                    ? proximityBarClass
                    : isBookmarked
                      ? "w-4 bg-accent-solid"
                      : isCurrent
                        ? "w-3.5 bg-fg"
                        : "w-[6px] bg-muted/45 group-hover:w-3.5 group-hover:bg-fg",
                )}
              />
            </button>
          );
        })}

        {previewState ? (
          <NavPreviewBubble
            entry={previewState.entry}
            bookmarked={Boolean(previewState.entry.bookmarkKey && bookmarks.has(previewState.entry.bookmarkKey))}
            topOffsetPx={previewState.topPx}
            loading={loadingEntryId === previewState.entry.id}
            errorText={jumpErrorByEntry[previewState.entry.id] ?? ""}
            bookmarkBtnRef={bookmarkBtnRef}
            onToggleBookmark={toggleBookmark}
            onJump={entry => {
              void executeEntryJump(entry);
            }}
            onRetryRemote={entry => {
              void executeEntryJump(entry);
            }}
            onKeyDown={event => {
              if (event.key === "Escape") {
                event.preventDefault();
                const restoreIdx = previewState.index;
                clearTimers();
                setPreviewState(null);
                setHoveredIdx(-1);
                suppressNextFocusPreviewRef.current = true;
                tickRefs.current.get(restoreIdx)?.focus();
              }
            }}
            onMouseEnter={clearTimers}
            onMouseLeave={schedulePreviewHide}
          />
        ) : null}
      </div>
    </aside>
  );
}
