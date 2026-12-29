import { cn } from "@elves/ui";
import { type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { VirtualizedTranscript } from "../../engines/virtual";
import { useSessionStore } from "../../stores/sessionStore";
import { isSlotHistoryReadyForNewStream } from "../../stores/streamPacerStore";
import { buildMessageRowProps } from "./ConversationMessageRow";
import type { CompactionEdgePadKind } from "./ConversationMessageRowParts";
import type { TranscriptItem } from "./conversationModel";
import type { ExtendedTranscriptItem } from "./UserMessageLayers";
import { parseReconnectingStatusItem } from "../workspaceViewProjectors";
import type { useTranscriptStageHistoryActions } from "./ConversationPaneActions";
import { ConversationDefaultEmptyState } from "./ConversationPaneHelpers";
import {
  type ConversationPaneProps,
  type ConversationTranscriptStageProps,
  type PaneMessageRowProps,
  TranscriptStageHeader,
  TranscriptTurnRowWrapper,
} from "./ConversationPaneParts";
import { resolveLiveTurnEditFlags } from "./conversationPaneModel";
import { estimateMainTranscriptItemHeight } from "./transcriptItemHeightEstimate";

export const MAX_MAIN_TRANSCRIPT_KEEPALIVE_SLOTS = 4;
export const OUT_OF_POOL_INITIAL_OVERSCAN = 1;

export interface MainKeepAliveSlotEntry {
  readonly slotKey: string;
  readonly threadId: string;
  readonly lastAccessSeq: number;
}

export interface MainKeepAlivePoolState {
  readonly ownerScope: string;
  readonly seq: number;
  readonly lastTargetToken: string | null;
  readonly activeSlotKey: string | null;
  readonly newlyMountedSlotKey: string | null;
  readonly evictedSlotKeys: readonly string[];
  readonly slots: readonly MainKeepAliveSlotEntry[];
}

export interface MainKeepAliveReconcileInput {
  readonly ownerScope: string;
  readonly paneKind: string;
  readonly paneId: string;
  readonly threadId: string | null | undefined;
  readonly creating?: boolean;
  readonly deleting?: boolean;
  readonly maxSlots?: number;
}

export function createInitialMainKeepAlivePoolState(): MainKeepAlivePoolState {
  return {
    ownerScope: "",
    seq: 0,
    lastTargetToken: null,
    activeSlotKey: null,
    newlyMountedSlotKey: null,
    evictedSlotKeys: [],
    slots: [],
  };
}

export interface CompactionRowSpacingMeta {
  readonly isTurnBoundary: boolean;
  readonly compactionAdjacentEdge: "above" | "below" | "both" | null;
  readonly compactionPadTop: CompactionEdgePadKind | null;
  readonly compactionPadBottom: CompactionEdgePadKind | null;
}

function isTranscriptEventSibling(item: TranscriptItem | undefined): boolean {
  if (!item) return false;
  if (item.role === "compaction") return true;
  return item.role === "system" && !(item as ExtendedTranscriptItem).turnEndNote;
}

function isTurnErrorNoticeItem(item: TranscriptItem | undefined): boolean {
  if (!item || item.role !== "error") return false;
  const ext = item as ExtendedTranscriptItem;
  return !(ext.reconnectingStatus ?? parseReconnectingStatusItem(ext.errorMessage ?? ext.text, ext.errorPayload?.additionalDetails));
}

function hasBottomActionBar(item: TranscriptItem | undefined, isEditing = false): boolean {
  if (!item || isEditing || (item.role !== "user" && item.role !== "assistant")) return false;
  const ext = item as ExtendedTranscriptItem;
  if (item.role === "assistant" && ext.isCommentary === true) return false;
  if (item.role === "user" && (ext.questionReplySource === "claude" || ext.questionReplySource === "antigravity")) return false;
  if (ext.editedFiles && ext.editedFiles.length > 0) return false;
  return true;
}

function resolveCompactionSidePad(
  neighbor: TranscriptItem | undefined,
  side: "top" | "bottom",
  opts: { readonly prevIsEditing?: boolean } = {},
): CompactionEdgePadKind {
  if (!neighbor) return "none";
  if (isTranscriptEventSibling(neighbor)) return "none";
  if (isTurnErrorNoticeItem(neighbor)) return "error";
  if (side === "top" && hasBottomActionBar(neighbor, opts.prevIsEditing === true)) return "action-bar";
  return "regular";
}

/**
 * 用户要求（2026-12-24 · 方案二；阶段 1-11 扩大到所有同款横线）：
 * 统一上下文压缩行、模型变更行、目标已完成行及同类系统事件横线在不同场景下的外围留白，且不改动会话内容、turnId 与非事件轮次间距：
 * - 跳过紧邻事件横线处（上一行末尾与事件横线自身末尾）的双倍 pb-6；存在断层加载按钮（showTurnGapButton / nextShowTurnGapButton）时保留上一行间距并改用 load-button(8px) 配合按钮 my-2(8px) 得 16px；
 * - 对非事件邻居仅在面向事件横线的一侧输出 data-compaction-edge（不依赖 :has() 以兼容旧版 Android WebView）；
 * - 事件横线自身按对手类型单源分配 padding-block（普通/卡片/已停止/活动组/行内编辑/内联 editedFiles 均为 16px，有底栏按 16 - (controlInlineSize - 16)/2 抵消为桌面 10px/手机 8px，加载按钮旁 8px，报错略放宽 20px，连续事件或无按钮首尾行 0px）。
 */
export function resolveCompactionRowSpacing(params: {
  readonly prevItem?: TranscriptItem;
  readonly item: TranscriptItem;
  readonly nextItem?: TranscriptItem;
  readonly showTurnGapButton?: boolean;
  readonly nextShowTurnGapButton?: boolean;
  readonly prevIsEditing?: boolean;
  readonly hasTopLoadButton?: boolean;
}): CompactionRowSpacingMeta {
  const { prevItem, item, nextItem, showTurnGapButton = false, nextShowTurnGapButton = false, prevIsEditing = false, hasTopLoadButton = false } = params;
  // 用户消息上方统一留 24px，不看回合编号：引导消息先算在当前回合里，结束后才拆成新回合，只按编号判断时气泡会在那一刻移动 24px（用户 12-27 要求间距统一）。
  const rawTurnBoundary = Boolean(item.turnId) && (!nextItem || nextItem.turnId !== item.turnId || nextItem.role === "user");
  if (isTranscriptEventSibling(item)) {
    const compactionPadTop: CompactionEdgePadKind = showTurnGapButton
      ? "load-button"
      : !prevItem
        ? hasTopLoadButton
          ? "load-button"
          : "none"
        : resolveCompactionSidePad(prevItem, "top", { prevIsEditing });
    const compactionPadBottom: CompactionEdgePadKind = !nextItem
      ? "none"
      : nextShowTurnGapButton
        ? "load-button"
        : resolveCompactionSidePad(nextItem, "bottom");
    return {
      isTurnBoundary: false,
      compactionAdjacentEdge: null,
      compactionPadTop,
      compactionPadBottom,
    };
  }
  const hasEventAbove = isTranscriptEventSibling(prevItem) && !showTurnGapButton;
  const hasEventBelow = isTranscriptEventSibling(nextItem) && !nextShowTurnGapButton;
  const compactionAdjacentEdge = hasEventAbove && hasEventBelow ? "both" : hasEventAbove ? "above" : hasEventBelow ? "below" : null;
  return {
    isTurnBoundary: rawTurnBoundary && !hasEventBelow,
    compactionAdjacentEdge,
    compactionPadTop: null,
    compactionPadBottom: null,
  };
}

export function buildMainKeepAliveSlotKey(paneId: string, threadId: string | null | undefined): string | null {
  if (!threadId) return null;
  const trimmed = threadId.trim();
  if (!trimmed || trimmed === "$new") return null;
  const safePaneId = paneId.trim() || "main";
  return `${safePaneId}:${trimmed}`;
}

/**
 * 主会话 K=4 LRU 几何保活池纯状态机：
 * - 按稳定 `${paneId}:${threadId}` 编址（剥离随每次点击递增的 `bindingEpoch`），确保切回最近 4 个已访问主会话时复用原虚拟列表实例、已测量行高与已解码图表；
 * - 命中池内槽位时仅更新 `lastAccessSeq` 而不重排 `slots` 数组顺序，避免兄弟 DOM 节点 `insertBefore` 触发额外重排；
 * - 切换账号/工作区作用域（`ownerScope`）时整体清空，线程删除（`deleting`）时定向摘除，超出 K=4 时淘汰最久未访问槽位。
 */
export function reconcileMainKeepAlivePool(prev: MainKeepAlivePoolState, input: MainKeepAliveReconcileInput): MainKeepAlivePoolState {
  const maxSlots = Math.max(1, Math.floor(input.maxSlots ?? MAX_MAIN_TRANSCRIPT_KEEPALIVE_SLOTS));
  if (input.paneKind !== "main") {
    if (prev.slots.length === 0 && prev.activeSlotKey === null) return prev;
    return createInitialMainKeepAlivePoolState();
  }

  const scopeChanged = Boolean(prev.ownerScope && prev.ownerScope !== input.ownerScope);
  const baseSlots = scopeChanged ? [] : prev.slots;
  const baseEvicted = scopeChanged ? prev.slots.map(entry => entry.slotKey) : [];
  const candidateSlotKey = buildMainKeepAliveSlotKey(input.paneId, input.threadId);

  if (input.deleting && candidateSlotKey) {
    const deletingToken = `${input.ownerScope}::$deleting:${candidateSlotKey}`;
    if (
      !scopeChanged &&
      prev.lastTargetToken === deletingToken &&
      prev.activeSlotKey === null &&
      !baseSlots.some(entry => entry.slotKey === candidateSlotKey)
    ) {
      return prev;
    }
    const remaining = baseSlots.filter(entry => entry.slotKey !== candidateSlotKey);
    const evicted = remaining.length < baseSlots.length ? [...baseEvicted, candidateSlotKey] : baseEvicted;
    return {
      ownerScope: input.ownerScope,
      seq: prev.seq + 1,
      lastTargetToken: deletingToken,
      activeSlotKey: null,
      newlyMountedSlotKey: null,
      evictedSlotKeys: evicted,
      slots: remaining,
    };
  }

  if (input.creating || !candidateSlotKey) {
    const idleToken = `${input.ownerScope}::$transient`;
    if (!scopeChanged && prev.lastTargetToken === idleToken && prev.activeSlotKey === null) {
      return prev;
    }
    return {
      ownerScope: input.ownerScope,
      seq: prev.seq,
      lastTargetToken: idleToken,
      activeSlotKey: null,
      newlyMountedSlotKey: null,
      evictedSlotKeys: baseEvicted,
      slots: baseSlots,
    };
  }

  const targetToken = `${input.ownerScope}::${candidateSlotKey}`;
  if (!scopeChanged && prev.lastTargetToken === targetToken && prev.activeSlotKey === candidateSlotKey) {
    return prev;
  }

  const nextSeq = prev.seq + 1;
  const existingIdx = baseSlots.findIndex(entry => entry.slotKey === candidateSlotKey);
  if (existingIdx >= 0) {
    const nextSlots = baseSlots.map((entry, idx) => (idx === existingIdx ? { ...entry, lastAccessSeq: nextSeq } : entry));
    return {
      ownerScope: input.ownerScope,
      seq: nextSeq,
      lastTargetToken: targetToken,
      activeSlotKey: candidateSlotKey,
      newlyMountedSlotKey: null,
      evictedSlotKeys: baseEvicted,
      slots: nextSlots,
    };
  }

  let workingSlots = baseSlots;
  const evicted = [...baseEvicted];
  while (workingSlots.length >= maxSlots) {
    let oldestIdx = 0;
    for (let i = 1; i < workingSlots.length; i += 1) {
      if (workingSlots[i]!.lastAccessSeq < workingSlots[oldestIdx]!.lastAccessSeq) {
        oldestIdx = i;
      }
    }
    evicted.push(workingSlots[oldestIdx]!.slotKey);
    workingSlots = workingSlots.filter((_, idx) => idx !== oldestIdx);
  }

  const createdEntry: MainKeepAliveSlotEntry = {
    slotKey: candidateSlotKey,
    threadId: input.threadId!.trim(),
    lastAccessSeq: nextSeq,
  };
  return {
    ownerScope: input.ownerScope,
    seq: nextSeq,
    lastTargetToken: targetToken,
    activeSlotKey: candidateSlotKey,
    newlyMountedSlotKey: candidateSlotKey,
    evictedSlotKeys: evicted,
    slots: [...workingSlots, createdEntry],
  };
}

export interface MainKeepAliveSlotSnapshot {
  readonly props: ConversationPaneProps;
  readonly state: ConversationTranscriptStageProps["state"];
  readonly refs: ConversationTranscriptStageProps["refs"];
  readonly handlers: ConversationTranscriptStageProps["handlers"];
  readonly history: ReturnType<typeof useTranscriptStageHistoryActions>;
  readonly effectiveInteractions: ConversationTranscriptStageProps["state"]["interactions"];
  readonly isRunning: boolean;
  readonly isCompacting: boolean;
  readonly isBlockedFromReengage: () => boolean;
  readonly handleBottomScrollWhileBlocked: () => void;
  readonly dockStageEl?: HTMLDivElement | null;
  readonly onSyncDockReserve?: (scrollEl: HTMLElement | null) => void;
  readonly renderMessageRow: (rowProps: PaneMessageRowProps) => ReactNode;
}

interface FrozenSlotGeometry {
  readonly width: number;
  readonly height: number;
}

interface KeepAliveTranscriptSlotViewProps {
  readonly slotKey: string;
  readonly sessionKey: string;
  readonly isMainPane: boolean;
  readonly isActive: boolean;
  readonly initialOverscan?: number;
  readonly getFrozenGeometry?: (slotKey: string) => FrozenSlotGeometry | null;
  readonly snapshot: MainKeepAliveSlotSnapshot;
}

function TranscriptSlotStage({ slotKey, sessionKey, isMainPane, isActive, initialOverscan, getFrozenGeometry, snapshot }: KeepAliveTranscriptSlotViewProps) {
  const rawProps = snapshot.props;
  const effectiveProps: ConversationPaneProps = isActive
    ? rawProps
    : {
        ...rawProps,
        isStreaming: false,
        confirmedRunning: false,
        editingMessageId: null,
      };
  const { pane, windowMode = "live_tail", creating = false } = effectiveProps;
  const isStreaming = isActive && effectiveProps.isStreaming === true;
  const confirmedRunning = isActive && effectiveProps.confirmedRunning === true;
  const isRunning = isActive && snapshot.isRunning;
  const { state, refs, handlers, history } = snapshot;

  // 阶段 1 返工（F2/F3/E16 + 建议 3）：
  // 1. 面板级单次订阅前台激活态与 O(1) 终态轮次表，替代每条历史消息各自的全局 Store 订阅与线性 .find()；
  // 2. 区分“会话面板挂载/切回前已存在的条目”与“前台就绪后新到达的流式回复”，并在绘制后 useEffect 登记已有条目，避免首次打开首帧多触发一次同步重渲。
  const isSelectedMain = useSessionStore(s => !isMainPane || !s.selectedThreadId || s.selectedThreadId === pane.threadId);
  const effectivePaneActive = isActive && isSelectedMain;
  const immediateFinishTurnIds = useMemo(() => {
    const turns = history.liveSlice?.turns;
    if (!turns || turns.length === 0) return null;
    let set: Set<string> | null = null;
    for (const turn of turns) {
      const rawStatus = turn?.status;
      const statusType =
        typeof rawStatus === "string"
          ? rawStatus.toLowerCase()
          : rawStatus && typeof rawStatus === "object" && typeof rawStatus.type === "string"
            ? rawStatus.type.toLowerCase()
            : "";
      if (statusType === "failed" || statusType === "interrupted" || statusType === "cancelled" || statusType === "canceled" || statusType === "error") {
        if (!set) set = new Set<string>();
        set.add(turn.id);
      }
    }
    return set;
  }, [history.liveSlice?.turns]);
  const slotHistoryReady = isSlotHistoryReadyForNewStream(effectiveProps.historyInitialized, effectiveProps.historyLoading);
  const [preexistingItemIds, setPreexistingItemIds] = useState<ReadonlySet<string>>(() => new Set(state.visibleItems.map(entry => entry.id)));
  const [liveReadyForNewStream, setLiveReadyForNewStream] = useState<boolean>(() => effectivePaneActive && slotHistoryReady);
  if ((!effectivePaneActive || !slotHistoryReady) && liveReadyForNewStream) {
    setLiveReadyForNewStream(false);
  }
  useEffect(() => {
    if (!effectivePaneActive || !slotHistoryReady) return;
    if (!liveReadyForNewStream) {
      setPreexistingItemIds(new Set(state.visibleItems.map(entry => entry.id)));
      setLiveReadyForNewStream(true);
      return;
    }
    if (state.visibleItems.length === 0) return;
    let hasNew = false;
    for (const entry of state.visibleItems) {
      if (!preexistingItemIds.has(entry.id)) {
        hasNew = true;
        break;
      }
    }
    if (!hasNew) return;
    setPreexistingItemIds(prev => {
      const next = new Set(prev);
      for (const entry of state.visibleItems) next.add(entry.id);
      return next;
    });
  }, [effectivePaneActive, liveReadyForNewStream, preexistingItemIds, slotHistoryReady, state.visibleItems]);

  const slotContainerRef = useRef<HTMLDivElement | null>(null);
  const appliedFrozenStyleRef = useRef<boolean>(false);
  useLayoutEffect(() => {
    const el = slotContainerRef.current;
    if (!el) return;
    const geom = !isActive ? getFrozenGeometry?.(slotKey) : null;
    if (geom && geom.width > 0 && geom.height > 0) {
      appliedFrozenStyleRef.current = true;
      el.style.width = `${geom.width}px`;
      el.style.height = `${geom.height}px`;
      el.style.right = "auto";
      el.style.bottom = "auto";
    } else if (appliedFrozenStyleRef.current) {
      appliedFrozenStyleRef.current = false;
      el.style.removeProperty("width");
      el.style.removeProperty("height");
      el.style.removeProperty("right");
      el.style.removeProperty("bottom");
    }
  }, [getFrozenGeometry, isActive, slotKey]);

  const scrollContainerClassName = isMainPane
    ? isActive
      ? "conversation-messages-scroller--main"
      : "conversation-messages-scroller--main-inactive"
    : "conversation-messages-scroller--side";

  return (
    <div
      ref={slotContainerRef}
      id={isMainPane && isActive ? "messages" : undefined}
      data-main-keepalive-slot={slotKey}
      data-keepalive-active={isActive ? "true" : "false"}
      hidden={!isActive}
      aria-hidden={!isActive ? "true" : undefined}
      inert={!isActive}
      // 后台保活槽使用 display: none（hidden）彻底退出排版，避免推栏动画期间隐藏会话参与每帧重排；切回激活时先恢复显示再由保活激活钩子同步恢复阅读位置
      className={cn("min-h-0 min-w-0 flex-1 flex-col", isActive ? "relative flex" : "pointer-events-none absolute inset-0 -z-10 hidden contain-layout")}
    >
      <VirtualizedTranscript
        active={isActive}
        initialOverscan={initialOverscan}
        items={state.visibleItems}
        estimateSize={estimateMainTranscriptItemHeight}
        sessionKey={sessionKey}
        isStreaming={isStreaming}
        isRunning={confirmedRunning}
        hasOlderItems={effectiveProps.hasOlderItems === true}
        isLoadingOlder={isActive ? history.effectiveLoadingOlder : false}
        historyLoadingTurnId={isActive ? history.loadingTurnId : null}
        pinnedItemIds={isActive ? history.pinnedItemIds : undefined}
        settledItemIds={history.settledItemIds}
        // 后台保活槽须保留 onAtTopLoadOlder 以维持顶部「加载更早的消息」按钮占高一致，消除前后台切换 46px 跳变与二次重排；请求阻断由 VirtualizedTranscript active 守卫保障。
        onAtTopLoadOlder={effectiveProps.onAtTopLoadOlder ? history.handleAtTopLoadOlder : undefined}
        nonAbsorbingResizeToken={state.nonAbsorbingResizeToken}
        preserveScrollResizeToken={state.preserveScrollResizeToken}
        userSendSignal={state.userSendSignal}
        isBlockedFromReengage={snapshot.isBlockedFromReengage}
        onBottomScrollWhileBlocked={snapshot.handleBottomScrollWhileBlocked}
        onRegisterScrollToItem={refs.handleRegisterScrollToItem}
        onVirtualScrollTargetMounted={state.interactions.handleVirtualScrollTargetMounted}
        onUserScrollDelta={handlers.onUserScrollDelta}
        onSyncDockReserve={snapshot.onSyncDockReserve}
        floatingButtonPortalTarget={isActive ? (snapshot.dockStageEl ?? null) : null}
        onUserScroll={handlers.onUserScroll}
        onBeforeJumpToBottom={handlers.onBeforeJumpToBottom}
        isDetached={windowMode === "detached"}
        onReturnToLatest={effectiveProps.onReturnToLatest}
        onReachedBottomRead={handlers.onReachedBottomRead}
        scrollAnchorRef={refs.handleScrollAnchorRef}
        onAutoFollowChange={effectiveProps.onAutoFollowChange}
        scrollContainerClassName={scrollContainerClassName}
        header={
          <TranscriptStageHeader
            pane={pane}
            forkedFrom={effectiveProps.forkedFrom}
            historyError={effectiveProps.historyError}
            historyErrorCode={effectiveProps.historyErrorCode}
            visibleItemsLength={state.visibleItems.length}
            onRetryHistory={effectiveProps.onRetryHistory}
            onSelectForkSource={effectiveProps.onSelectForkSource}
            anyHistoryLoading={isActive ? history.anyHistoryLoading : false}
            isLoadingOlder={isActive ? history.effectiveLoadingOlder : false}
            loadingTurnId={isActive ? history.loadingTurnId : ""}
            onRetryTopHistory={history.handleRetryTopHistory}
          />
        }
        emptyState={
          effectiveProps.emptyState ?? (
            <ConversationDefaultEmptyState
              pane={pane}
              creating={creating}
              historyLoading={effectiveProps.historyLoading}
              historyInitialized={effectiveProps.historyInitialized}
              historyError={effectiveProps.historyError}
              historyErrorCode={effectiveProps.historyErrorCode}
              onRetryHistory={effectiveProps.onRetryHistory}
              missingThreadError={effectiveProps.missingThreadError}
              missingThreadChecking={effectiveProps.missingThreadChecking}
              onRecheckMissingThread={effectiveProps.onRecheckMissingThread}
            />
          )
        }
        renderItem={(item, idx) => {
          const prevItem = idx > 0 ? state.visibleItems[idx - 1] : undefined;
          const nextItem = state.visibleItems[idx + 1];
          const showTurnGapButton = Boolean(item.turnId) && history.firstGapItemIdByTurn.get(item.turnId!) === item.id;
          const nextShowTurnGapButton = Boolean(nextItem?.turnId) && history.firstGapItemIdByTurn.get(nextItem!.turnId!) === nextItem!.id;
          const hasTopLoadButton = Boolean(effectiveProps.hasOlderItems && state.visibleItems.length > 0 && effectiveProps.onAtTopLoadOlder);
          const prevIsEditing = Boolean(prevItem && effectiveProps.editingMessageId === prevItem.id);
          const spacingMeta = resolveCompactionRowSpacing({
            prevItem,
            item,
            nextItem,
            showTurnGapButton,
            nextShowTurnGapButton,
            prevIsEditing,
            hasTopLoadButton,
          });
          const liveFlags = resolveLiveTurnEditFlags(history.liveSlice, item);
          const allowInitialStreamFade =
            effectivePaneActive && liveReadyForNewStream && item.role === "assistant" && item.streaming === true && !preexistingItemIds.has(item.id);
          const isImmediateFinish = Boolean(item.role !== "user" && item.streaming !== true && item.turnId && immediateFinishTurnIds?.has(item.turnId));
          const renderedRow = snapshot.renderMessageRow({
            ...buildMessageRowProps({
              props: effectiveProps,
              item,
              isLastItem: idx === state.visibleItems.length - 1,
              isLastUserMessage: item.role === "user" && item.id === history.lastUserMessageId,
              isLastVisibleTurn: Boolean(item.turnId && item.turnId === history.lastVisibleTurnId),
              isRunning,
              hasActiveDock: state.hasActiveDock,
              collapsedRetryCount: state.retryChainSummary.latestErrorItemId === item.id ? state.retryChainSummary.collapsedCount : 0,
              interactions: snapshot.effectiveInteractions,
              onToggleActivity: handlers.onToggleActivity,
              onToggleActivityDetail: handlers.onToggleActivityDetail,
              onLoadOlderTurnItems: history.handleLoadTurnOlderItems,
            }),
            allowInitialStreamFade,
            paneActive: effectivePaneActive,
            isImmediateFinish,
            anyHistoryLoading: isActive ? history.anyHistoryLoading : false,
            isLoadingOlder: isActive ? history.effectiveLoadingOlder : false,
            loadingTurnId: isActive ? history.loadingTurnId : "",
            connected: effectiveProps.connected !== false,
            compacting: isActive && snapshot.isCompacting,
            compactionPadTop: spacingMeta.compactionPadTop,
            compactionPadBottom: spacingMeta.compactionPadBottom,
            messageEditReady: liveFlags.messageEditReady,
            editableMessage: liveFlags.editableMessage,
            itemEditable: liveFlags.itemEditable,
            threadRequestsCount: liveFlags.threadRequestsCount,
          });
          // 阶段 1-11：将方案二单源间距规则扩大到除 compaction 外的所有同款横线（模型变更、目标已完成等 system 事件行）
          const isNonCompactionEventLine = isTranscriptEventSibling(item) && item.role !== "compaction";
          return (
            <TranscriptTurnRowWrapper
              showTurnGapButton={showTurnGapButton}
              turnId={item.turnId ?? undefined}
              anyHistoryLoading={isActive ? history.anyHistoryLoading : false}
              isLoadingOlder={isActive ? history.effectiveLoadingOlder : false}
              loadingTurnId={isActive ? history.loadingTurnId : ""}
              onLoadTurnOlderItems={history.handleLoadTurnOlderItems}
              isTurnBoundary={spacingMeta.isTurnBoundary}
              compactionAdjacentEdge={spacingMeta.compactionAdjacentEdge}
            >
              {isNonCompactionEventLine ? (
                <div
                  data-role="transcript-event-row"
                  data-compaction-pad-top={spacingMeta.compactionPadTop ?? "regular"}
                  data-compaction-pad-bottom={spacingMeta.compactionPadBottom ?? "regular"}
                  className="w-full"
                >
                  {renderedRow}
                </div>
              ) : (
                renderedRow
              )}
            </TranscriptTurnRowWrapper>
          );
        }}
      />
    </div>
  );
}

const KeepAliveTranscriptSlot = memo(TranscriptSlotStage, (prev, next) => {
  if (!prev.isActive && !next.isActive && prev.slotKey === next.slotKey) {
    return true;
  }
  return false;
});

// 按保活池实例令牌隔离后台槽位最近一次提交快照：流式吐字期间在 useLayoutEffect 写入（0 次 setState 重试），切走槽位当帧按 slotKey 读取。
const FROZEN_SLOT_SNAPSHOTS_BY_POOL = new WeakMap<object, Map<string, MainKeepAliveSlotSnapshot>>();

function getOrCreateFrozenSnapshotMap(poolToken: object): Map<string, MainKeepAliveSlotSnapshot> {
  let map = FROZEN_SLOT_SNAPSHOTS_BY_POOL.get(poolToken);
  if (!map) {
    map = new Map();
    FROZEN_SLOT_SNAPSHOTS_BY_POOL.set(poolToken, map);
  }
  return map;
}

function readFrozenSlotSnapshot(
  poolToken: object,
  slotKey: string,
  _activeSlotKey: string | null,
  fallback: MainKeepAliveSlotSnapshot,
): MainKeepAliveSlotSnapshot {
  return FROZEN_SLOT_SNAPSHOTS_BY_POOL.get(poolToken)?.get(slotKey) ?? fallback;
}

export function MainTranscriptKeepAlivePool({ activeSnapshot }: { readonly activeSnapshot: MainKeepAliveSlotSnapshot }) {
  const { props, state, refs } = activeSnapshot;
  const { pane, creating = false, deleting = false } = props;
  const isMainPane = pane.paneKind === "main";
  const ownerScope = props.navOwnerScope || pane.paneId;

  const reconcileInput: MainKeepAliveReconcileInput = {
    ownerScope,
    paneKind: pane.paneKind,
    paneId: pane.paneId,
    threadId: pane.threadId,
    creating,
    deleting,
    maxSlots: MAX_MAIN_TRANSCRIPT_KEEPALIVE_SLOTS,
  };
  const [poolToken] = useState<object>(() => ({}));
  const [pool, setPool] = useState<MainKeepAlivePoolState>(() => reconcileMainKeepAlivePool(createInitialMainKeepAlivePoolState(), reconcileInput));
  const nextPool = reconcileMainKeepAlivePool(pool, reconcileInput);
  if (nextPool !== pool) {
    setPool(nextPool);
  }

  const geometryBySlotKeyRef = useRef<Map<string, FrozenSlotGeometry>>(new Map());
  const getFrozenGeometry = useCallback((slotKey: string) => geometryBySlotKeyRef.current.get(slotKey) ?? null, []);

  // 绘制前记录活跃槽最新提交快照并同步清理已淘汰槽位，流式输出期间零额外 setState
  useLayoutEffect(() => {
    const snapMap = getOrCreateFrozenSnapshotMap(poolToken);
    const geomMap = geometryBySlotKeyRef.current;
    if (nextPool.slots.length === 0) {
      if (snapMap.size > 0) snapMap.clear();
      if (geomMap.size > 0) geomMap.clear();
      return;
    }
    const liveKeys = new Set(nextPool.slots.map(slot => slot.slotKey));
    for (const key of snapMap.keys()) {
      if (!liveKeys.has(key)) snapMap.delete(key);
    }
    for (const key of geomMap.keys()) {
      if (!liveKeys.has(key)) geomMap.delete(key);
    }
    if (nextPool.activeSlotKey) {
      snapMap.set(nextPool.activeSlotKey, activeSnapshot);
    }
  }, [activeSnapshot, nextPool.activeSlotKey, nextPool.slots, poolToken]);

  // 仅通过 ResizeObserver 在绘制后异步记录活跃槽尺寸供后续切后台冻结使用，不占用首帧 useLayoutEffect 同步路径
  useEffect(() => {
    const activeKey = nextPool.activeSlotKey;
    const hostEl = refs.transcriptHostRef.current;
    if (!activeKey || !hostEl) return;
    if (typeof ResizeObserver === "undefined") {
      const width = hostEl.clientWidth;
      const height = hostEl.clientHeight;
      if (width > 0 && height > 0) {
        geometryBySlotKeyRef.current.set(activeKey, { width, height });
      }
      return;
    }
    const observer = new ResizeObserver(entries => {
      const box = entries[entries.length - 1]?.contentRect;
      if (!box) return;
      const width = Math.round(box.width);
      const height = Math.round(box.height);
      if (width > 0 && height > 0) {
        geometryBySlotKeyRef.current.set(activeKey, { width, height });
      }
    });
    observer.observe(hostEl);
    return () => observer.disconnect();
  }, [nextPool.activeSlotKey, refs.transcriptHostRef]);

  if (!isMainPane) {
    // 侧边、子智能体会话切到别的标签后和主会话的后台会话一样停下来：不逐字、不渐显、不重排，切回第一帧就是全文。
    return (
      <KeepAliveTranscriptSlot
        slotKey={state.sessionKey}
        sessionKey={state.sessionKey}
        isMainPane={false}
        isActive={props.contentVisible !== false}
        snapshot={activeSnapshot}
      />
    );
  }

  return (
    <>
      {nextPool.slots.map(slot => {
        const isSlotActive = slot.slotKey === nextPool.activeSlotKey;
        const slotSnapshot = isSlotActive ? activeSnapshot : readFrozenSlotSnapshot(poolToken, slot.slotKey, nextPool.activeSlotKey, activeSnapshot);
        const initialOverscan = isSlotActive && nextPool.newlyMountedSlotKey === slot.slotKey ? OUT_OF_POOL_INITIAL_OVERSCAN : undefined;
        return (
          <KeepAliveTranscriptSlot
            key={slot.slotKey}
            slotKey={slot.slotKey}
            sessionKey={slot.slotKey}
            isMainPane={true}
            isActive={isSlotActive}
            initialOverscan={initialOverscan}
            getFrozenGeometry={getFrozenGeometry}
            snapshot={slotSnapshot}
          />
        );
      })}
      {nextPool.activeSlotKey === null ? (
        <TranscriptSlotStage
          key={state.sessionKey}
          slotKey={state.sessionKey}
          sessionKey={state.sessionKey}
          isMainPane={true}
          isActive={true}
          snapshot={activeSnapshot}
        />
      ) : null}
    </>
  );
}
