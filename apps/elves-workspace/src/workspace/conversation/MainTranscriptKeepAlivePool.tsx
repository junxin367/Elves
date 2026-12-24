import { cn } from "@elves/ui";
import { type CSSProperties, type ReactNode, memo, useLayoutEffect, useRef } from "react";
import { VirtualizedTranscript } from "../../engines/virtual";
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
 * 用户要求（2026-12-24 · 方案二）：统一上下文压缩行在不同场景下的外围留白，且不改动会话内容、turnId 与非压缩轮次间距：
 * - 跳过紧邻压缩行处（上一行末尾与压缩行自身末尾）的双倍 pb-6；存在断层加载按钮（showTurnGapButton / nextShowTurnGapButton）时保留上一行间距并改用 load-button(8px) 配合按钮 my-2(8px) 得 16px；
 * - 对非压缩邻居仅在面向压缩行的一侧输出 data-compaction-edge（不依赖 :has() 以兼容旧版 Android WebView）；
 * - 压缩行自身按对手类型单源分配 padding-block（普通/卡片/已停止/活动组/行内编辑/内联 editedFiles 均为 16px，有底栏抵消为桌面 12px/手机 8px，加载按钮旁 8px，报错略放宽 20px，连续事件或无按钮首尾行 0px）。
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
  const rawTurnBoundary = Boolean(item.turnId) && (!nextItem || nextItem.turnId !== item.turnId);
  if (item.role === "compaction") {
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
  const hasCompactionAbove = prevItem?.role === "compaction" && !showTurnGapButton;
  const hasCompactionBelow = nextItem?.role === "compaction" && !nextShowTurnGapButton;
  const compactionAdjacentEdge = hasCompactionAbove && hasCompactionBelow ? "both" : hasCompactionAbove ? "above" : hasCompactionBelow ? "below" : null;
  return {
    isTurnBoundary: rawTurnBoundary && !hasCompactionBelow,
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
    const remaining = baseSlots.filter(entry => entry.slotKey !== candidateSlotKey);
    const evicted = remaining.length < baseSlots.length ? [...baseEvicted, candidateSlotKey] : baseEvicted;
    return {
      ownerScope: input.ownerScope,
      seq: prev.seq + 1,
      lastTargetToken: `${input.ownerScope}::$deleting:${candidateSlotKey}`,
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
  readonly frozenGeometry?: FrozenSlotGeometry | null;
  readonly snapshot: MainKeepAliveSlotSnapshot;
}

function TranscriptSlotStage({ slotKey, sessionKey, isMainPane, isActive, initialOverscan, frozenGeometry, snapshot }: KeepAliveTranscriptSlotViewProps) {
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

  const frozenStyle: CSSProperties | undefined =
    !isActive && frozenGeometry && frozenGeometry.width > 0 && frozenGeometry.height > 0
      ? {
          width: `${frozenGeometry.width}px`,
          height: `${frozenGeometry.height}px`,
          right: "auto",
          bottom: "auto",
        }
      : undefined;

  const scrollContainerClassName = isMainPane
    ? isActive
      ? "conversation-messages-scroller--main"
      : "conversation-messages-scroller--main-inactive"
    : "px-3 py-5";

  return (
    <div
      id={isMainPane && isActive ? "messages" : undefined}
      data-main-keepalive-slot={slotKey}
      data-keepalive-active={isActive ? "true" : "false"}
      hidden={!isActive}
      aria-hidden={!isActive ? "true" : undefined}
      inert={!isActive}
      style={frozenStyle}
      className={cn("min-h-0 min-w-0 flex-1 flex-col", isActive ? "relative flex" : "pointer-events-none invisible absolute inset-0 -z-10 flex contain-layout")}
    >
      <VirtualizedTranscript
        active={isActive}
        initialOverscan={initialOverscan}
        items={state.visibleItems}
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
              {snapshot.renderMessageRow({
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
              })}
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

export function MainTranscriptKeepAlivePool({ activeSnapshot }: { readonly activeSnapshot: MainKeepAliveSlotSnapshot }) {
  const { props, state, refs } = activeSnapshot;
  const { pane, creating = false, deleting = false } = props;
  const isMainPane = pane.paneKind === "main";
  const ownerScope = props.navOwnerScope || pane.paneId;

  const poolRef = useRef<MainKeepAlivePoolState>(createInitialMainKeepAlivePoolState());
  const snapshotsBySlotKeyRef = useRef<Map<string, MainKeepAliveSlotSnapshot>>(new Map());
  const geometryBySlotKeyRef = useRef<Map<string, FrozenSlotGeometry>>(new Map());

  const nextPool = reconcileMainKeepAlivePool(poolRef.current, {
    ownerScope,
    paneKind: pane.paneKind,
    paneId: pane.paneId,
    threadId: pane.threadId,
    creating,
    deleting,
    maxSlots: MAX_MAIN_TRANSCRIPT_KEEPALIVE_SLOTS,
  });
  poolRef.current = nextPool;

  if (nextPool.evictedSlotKeys.length > 0) {
    for (const evictedKey of nextPool.evictedSlotKeys) {
      snapshotsBySlotKeyRef.current.delete(evictedKey);
      geometryBySlotKeyRef.current.delete(evictedKey);
    }
  }
  if (nextPool.slots.length === 0 && snapshotsBySlotKeyRef.current.size > 0) {
    snapshotsBySlotKeyRef.current.clear();
    geometryBySlotKeyRef.current.clear();
  }
  if (nextPool.activeSlotKey) {
    snapshotsBySlotKeyRef.current.set(nextPool.activeSlotKey, activeSnapshot);
  }

  useLayoutEffect(() => {
    const activeKey = nextPool.activeSlotKey;
    const hostEl = refs.transcriptHostRef.current;
    if (!activeKey || !hostEl) return;
    const width = hostEl.clientWidth;
    const height = hostEl.clientHeight;
    if (width > 0 && height > 0) {
      geometryBySlotKeyRef.current.set(activeKey, { width, height });
    }
  });

  if (!isMainPane) {
    return <TranscriptSlotStage slotKey={state.sessionKey} sessionKey={state.sessionKey} isMainPane={false} isActive={true} snapshot={activeSnapshot} />;
  }

  return (
    <>
      {nextPool.slots.map(slot => {
        const isSlotActive = slot.slotKey === nextPool.activeSlotKey;
        const slotSnapshot = isSlotActive ? activeSnapshot : (snapshotsBySlotKeyRef.current.get(slot.slotKey) ?? activeSnapshot);
        const initialOverscan = isSlotActive && nextPool.newlyMountedSlotKey === slot.slotKey ? OUT_OF_POOL_INITIAL_OVERSCAN : undefined;
        return (
          <KeepAliveTranscriptSlot
            key={slot.slotKey}
            slotKey={slot.slotKey}
            sessionKey={slot.slotKey}
            isMainPane={true}
            isActive={isSlotActive}
            initialOverscan={initialOverscan}
            frozenGeometry={isSlotActive ? null : (geometryBySlotKeyRef.current.get(slot.slotKey) ?? null)}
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
