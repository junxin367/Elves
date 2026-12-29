import { ContextMenu, type ContextMenuItem, Icon, cn } from "@elves/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MarkdownView, RemoteImageAssetLike, RemoteVideoAssetLike } from "../../engines/markdown";
import type { ScrollAnchorController } from "../../engines/virtual";
import { resolveHistoryLoadButtonState } from "../../engines/virtual/VirtualizedTranscript";
import { session as protocolSession } from "../../protocol/core/state";
import { SESSION_STORE_SYNCING_ERROR_CODE } from "../../protocol/core/store";
import { goalEditDraftFor, goalEditPendingFor, goalEditReceiptRequestFor } from "../../protocol/goal/state";
import {
  type GoalEditPendingRecord,
  confirmUnlockGoalEditPending,
  deleteCompactGoal,
  evaluateCompactGoalState,
  maybeResumePendingGoalEditReceipt,
  resolveGoalEditReceipt,
  subscribeGoalStatusChanged,
} from "../../protocol/goal/status";
import { notice as protocolNotice } from "../../protocol/ui/host-hooks";
import { useThreadSkillInstanceId } from "../../stores/threadStructure";
import { MessageRowContentLayers, type MessageRowProps, hasVisibleUserMessageBody } from "./ConversationMessageRow";
import type { useConversationPaneInteractions } from "./ConversationPaneHelpers";
import { findTranscriptMessageNode } from "./ConversationPaneScrollHelpers";
import { GoalBannerCard } from "./GoalBannerCard";
import type {
  ConversationPaneIdentity,
  TopQuoteCard,
  TranscriptItem,
  TranscriptMediaAsset,
  UserMessageNavEntry,
  collapseTranscriptRetryErrorItems,
  transitionApprovalDockMode,
} from "./conversationModel";
import {
  detachAutoFollowBeforeScrollNavigate,
  observeConversationPaneSendTimingMessages,
  observeConversationPaneSendTimingQueue,
} from "./conversationPaneModel";
import type { ConversationPaneProps as BaseConversationPaneProps } from "./conversationPaneTypes";
import {
  type LocateQuoteDomElement,
  beginPaneProgrammaticNavigationToMessage,
  locateQuoteFromConversationPane,
  useControlledMessageContextMenu,
  useMessageBubbleInteractiveHandlers,
} from "./StaticUserQuotesBar";
import {
  type ConversationMessageActionCapabilities,
  type ExtendedTranscriptItem,
  MessageActionCapabilitiesContext,
  collectUserFileCapsules,
} from "./UserMessageLayers";
import type { NavTurnIndexResponseLike } from "./UserMessageNavRail";

// 按 6072e9be6 恢复（LP-0280）：透传导轨留白可用性变更与内置远端 turnIndex 读取器，留白 <48px 隐藏时可立即中止在途 turnIndex 请求。
export interface ConversationPaneProps extends BaseConversationPaneProps {
  readonly onNavGutterEligibleChange?: (eligible: boolean) => void;
  readonly onReadTurnIndex?: (threadId: string, signal: AbortSignal) => Promise<NavTurnIndexResponseLike>;
}

export interface PaneMessageRowProps extends MessageRowProps {
  readonly connected?: boolean;
  readonly compacting?: boolean;
  readonly messageEditReady?: boolean | null;
  readonly editableMessage?: { readonly turnId?: string | null; readonly messageId?: string | null } | null;
  readonly itemEditable?: boolean | null;
  readonly threadRequestsCount?: number;
}

export interface ConversationTranscriptStageProps {
  readonly props: ConversationPaneProps;
  readonly refs: {
    readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
    readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
    readonly handleScrollAnchorRef: (controller: ScrollAnchorController | null) => void;
    readonly handleRegisterScrollToItem: (fn: ((itemId: string) => boolean) | null) => void;
  };
  readonly state: {
    readonly visibleItems: readonly TranscriptItem[];
    readonly retryChainSummary: ReturnType<typeof collapseTranscriptRetryErrorItems>;
    readonly sessionKey: string;
    readonly nonAbsorbingResizeToken: number;
    readonly preserveScrollResizeToken: number;
    readonly userSendSignal: number;
    readonly hasActiveDock: boolean;
    readonly dispatchDockEvent: (event: Parameters<typeof transitionApprovalDockMode>[1]) => void;
    readonly interactions: ReturnType<typeof useConversationPaneInteractions>;
  };
  readonly handlers: {
    readonly onJumpToMessageWithLock: (messageId: string, entry?: UserMessageNavEntry) => boolean;
    readonly onJumpToQuoteSource: (quote: TopQuoteCard) => void;
    readonly onToggleActivity: () => void;
    readonly onToggleActivityDetail: () => void;
    readonly onTranscriptAreaClick: (event: React.MouseEvent<HTMLDivElement>) => void;
    readonly onUserScrollDelta: (
      deltaY: number,
      meta: {
        readonly scrollTop: number;
        readonly scrollHeight: number;
        readonly clientHeight: number;
        readonly source: "scroll" | "wheel" | "touch" | "taskPlan";
      },
    ) => { readonly expandedNow?: boolean } | void;
    readonly onUserScroll?: () => void;
    readonly onBeforeJumpToBottom: () => void;
    readonly onReachedBottomRead: () => void;
    readonly isComposerScrollCollapsed: () => boolean;
    readonly onExpandComposerForQuote: () => void;
  };
}

export function buildRetryMarkdownMediaAsset(
  source: string,
  alt: string,
  remoteImages?: readonly RemoteImageAssetLike[],
): TranscriptMediaAsset & { readonly source?: string } {
  const matchedRemote = remoteImages?.find(entry => entry.url === source || entry.source === source);
  return {
    id: matchedRemote?.source || source,
    kind: "image",
    url: matchedRemote?.url || source,
    alt: alt || "图片附件",
    ...(matchedRemote?.source ? { source: matchedRemote.source } : {}),
  };
}

export function useMessageBubbleBindings(rowProps: MessageRowProps, isUser: boolean) {
  const { item } = rowProps;
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const threadInstanceId = useThreadSkillInstanceId(rowProps.pane.threadId, isUser);
  const questionReplies = item.questionReplies ?? [];
  const hasVisibleBody = isUser ? hasVisibleUserMessageBody(item) : item.text.trim().length > 0 || questionReplies.length > 0;
  const remoteImages = item.remoteImages as readonly RemoteImageAssetLike[] | undefined;
  const remoteVideos = item.remoteVideos as readonly RemoteVideoAssetLike[] | undefined;
  const bubbleHandlers = useMessageBubbleInteractiveHandlers({
    bubbleRef,
    isUser,
    inlineQuotes: item.inlineQuotes,
    text: item.text,
    remoteVideos,
    onJumpToQuoteSource: rowProps.onJumpToQuoteSource,
    onPreviewVideo: rowProps.onPreviewVideo,
  });
  // 保持传给 MarkdownView 的回调引用稳定，避免父组件因 ResizeObserver/灯箱重渲染时触发 MarkdownView 回调集合重建（LP-0753）。
  const handleOpenSkillFile = useMemo(
    () => (rowProps.onOpenFileLink ? (path: string) => rowProps.onOpenFileLink?.(path) : undefined),
    [rowProps.onOpenFileLink],
  );
  const handleActivateInlineQuote = useMemo(
    () =>
      rowProps.onJumpToQuoteSource
        ? (quote: Parameters<NonNullable<React.ComponentProps<typeof MarkdownView>["onActivateInlineQuote"]>>[0]) =>
            rowProps.onJumpToQuoteSource?.({
              id: quote.id ?? "",
              kind: quote.kind === "code" ? "code" : "message",
              role: quote.role,
              text: quote.text ?? quote.preview ?? "",
              sourceMessageId: quote.sourceMessageId,
              sourceThreadId: quote.sourceThreadId,
              language: quote.language,
            })
        : undefined,
    [rowProps.onJumpToQuoteSource],
  );
  return {
    bubbleRef,
    threadInstanceId,
    questionReplies,
    hasVisibleBody,
    remoteImages,
    remoteVideos,
    bubbleHandlers,
    handleOpenSkillFile,
    handleActivateInlineQuote,
  };
}

const MAX_CONSUMED_FRESH_USER_MESSAGE_KEYS = 256;
const consumedFreshUserMessageKeys = new Set<string>();

function consumeFreshUserMessageEntrance(key: string, eligible: boolean): boolean {
  if (!eligible || !key) return false;
  if (consumedFreshUserMessageKeys.has(key)) return false;
  if (consumedFreshUserMessageKeys.size >= MAX_CONSUMED_FRESH_USER_MESSAGE_KEYS) {
    const oldest = consumedFreshUserMessageKeys.values().next().value;
    if (oldest !== undefined) consumedFreshUserMessageKeys.delete(oldest);
  }
  consumedFreshUserMessageKeys.add(key);
  return true;
}

// 按 6072e9be6 恢复（LP-0632）：旧位置 assets/harness/features/messages/question-reply.js:84-103 & items.js:162-167；
// 补齐 Claude/Antigravity 已回答提问独立用户气泡类名、aria-label 无障碍名称与 data-item-id 锚点。
export function MessageRowShell({
  props,
  rowRef,
  capturedSelectionRef,
  isUser,
  isPendingSteering,
  actionCaps,
  messageMenuItems,
  quotesSlot,
  textBubbleSlot,
  onCopyFullText,
  onForkAction,
}: {
  readonly props: PaneMessageRowProps;
  readonly rowRef: React.RefObject<HTMLDivElement | null>;
  readonly capturedSelectionRef: React.RefObject<string>;
  readonly isUser: boolean;
  readonly isPendingSteering: boolean;
  readonly actionCaps: ConversationMessageActionCapabilities;
  readonly messageMenuItems: ContextMenuItem[];
  readonly quotesSlot: ReactNode;
  readonly textBubbleSlot: ReactNode;
  readonly onCopyFullText: () => void;
  readonly onForkAction: () => void;
}) {
  const { item, pane, isDesktopClient, isAndroidContainer, isHighlighted } = props;
  const userFileCapsules = useMemo(() => (isUser ? collectUserFileCapsules(item) : []), [isUser, item]);
  const { menuState, handleArticleContextMenu, handleMenuOpenChange } = useControlledMessageContextMenu({
    rowRef,
    capturedSelectionRef,
    item,
    pane,
    isAndroidContainer,
    isDesktopClient,
    onQuoteMessage: props.onQuoteMessage,
    messageMenuItems,
  });
  const extItem = item as ExtendedTranscriptItem;
  const freshMessageIdentity = isUser ? `${pane.threadId ?? ""}:${item.clientUserMessageId || item.clientId || item.id}` : "";
  const [shouldAnimateFreshUser] = useState(() => consumeFreshUserMessageEntrance(freshMessageIdentity, isUser && extItem.freshAcceptedEnter === true));
  const questionReplyMarkerClass =
    isUser && extItem.questionReplySource === "antigravity"
      ? "antigravity-question-reply"
      : isUser && extItem.questionReplySource === "claude"
        ? "claude-question-reply"
        : null;
  const questionReplyAriaLabel =
    isUser && extItem.questionReplySource === "antigravity"
      ? "你对 Antigravity 提问的回答"
      : isUser && extItem.questionReplySource === "claude"
        ? "你对 Claude 提问的回答"
        : undefined;

  return (
    <div className={cn("w-full pt-[6px] pb-[20px]", isUser && "max-[760px]:pb-[14px]")}>
      {/* 用户要求（items.js:59 & conversation.css:838,846,1674）：已发送用户消息采用「图片 → 文件 → 引用 → 正文气泡」四层独立兄弟结构（gap 8px）；助手消息正文与操作栏之间零额外 gap。 */}
      <article
        ref={rowRef}
        data-message-id={item.id}
        data-item-id={item.id}
        data-native-id={item.nativeId ?? undefined}
        data-turn-id={item.turnId ?? undefined}
        data-message-role={item.role}
        data-pending-steering={isPendingSteering ? "true" : undefined}
        data-fresh-enter={shouldAnimateFreshUser ? "true" : undefined}
        data-highlighted={isHighlighted ? "true" : "false"}
        aria-label={questionReplyAriaLabel}
        onContextMenu={handleArticleContextMenu}
        // 用户要求（2026-12-22）：左侧会话消息导航跳转高亮的蓝色发光仅覆盖消息框本身尺寸，不在整行 <article> 上横跨左侧空白或下延覆盖底部操作栏。
        className={cn(
          "message group/msg flex w-full min-w-0 flex-col",
          isUser ? "user-message items-end gap-2" : "agent-message items-start gap-0",
          shouldAnimateFreshUser && "user-message-fresh-enter",
          questionReplyMarkerClass,
        )}
      >
        <MessageActionCapabilitiesContext.Provider value={actionCaps}>
          <MessageRowContentLayers
            props={props}
            isUser={isUser}
            isPendingSteering={isPendingSteering}
            hasCopyableText={actionCaps.canCopy}
            canEditThisUserMessage={actionCaps.canEdit}
            canForkThisTurn={actionCaps.forkVisible}
            userFileCapsules={userFileCapsules}
            quotesSlot={quotesSlot}
            textBubbleSlot={textBubbleSlot}
            onCopyFullText={onCopyFullText}
            onForkAction={onForkAction}
          />
        </MessageActionCapabilitiesContext.Provider>
      </article>
      <ContextMenu
        open={menuState.open}
        anchorPoint={menuState.point}
        items={menuState.items}
        minWidth={menuState.minWidth}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        ariaLabel={menuState.ariaLabel}
        onOpenChange={handleMenuOpenChange}
      />
    </div>
  );
}

/**
 * 按 6072e9be6 恢复（LP-0559）：旧位置 assets/harness/features/conversation/history-state.js:94-129
 * 顶部历史分页、失败重试与轮次断层加载按钮组件：带可见文字不重复弹出原生 title 提示，仅保留 aria-label。
 */
export function HistoryLoadButton({
  label,
  historyPage = "",
  turnId = "",
  loading = false,
  loadingOlder = false,
  loadingTurnId = "",
  onClick,
}: {
  readonly label: string;
  readonly historyPage?: "older" | "newer" | "";
  readonly turnId?: string;
  readonly loading?: boolean;
  readonly loadingOlder?: boolean;
  readonly loadingTurnId?: string | null;
  readonly onClick: () => void;
}) {
  const btnState = resolveHistoryLoadButtonState({ label, historyPage, turnId }, { loading, loadingOlder, loadingTurnId });
  return (
    <button
      type="button"
      data-role={turnId ? "history-load-turn" : historyPage === "older" ? "history-load-older" : "history-load-retry"}
      data-history-load="true"
      data-history-page={historyPage}
      data-turn-id={turnId}
      data-label={label}
      aria-label={btnState.ariaLabel}
      disabled={btnState.disabled}
      onClick={onClick}
      className="load-more history-load elves-focus-ring mx-auto my-2 flex min-w-[128px] cursor-pointer items-center justify-center rounded-full border border-line bg-surface px-3.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-55"
    >
      {btnState.text}
    </button>
  );
}

export function TranscriptStageHeader({
  pane,
  forkedFrom,
  historyError,
  historyErrorCode,
  visibleItemsLength,
  onRetryHistory,
  onSelectForkSource,
  anyHistoryLoading,
  isLoadingOlder,
  loadingTurnId,
  onRetryTopHistory,
}: {
  readonly pane: ConversationPaneIdentity;
  readonly forkedFrom?: ConversationPaneProps["forkedFrom"];
  readonly historyError?: string | null;
  readonly historyErrorCode?: string | null;
  readonly visibleItemsLength: number;
  readonly onRetryHistory?: () => void;
  readonly onSelectForkSource?: (threadId: string) => void;
  readonly anyHistoryLoading: boolean;
  readonly isLoadingOlder: boolean;
  readonly loadingTurnId: string;
  readonly onRetryTopHistory: () => void;
}) {
  const forkOrigin = pane.paneKind === "main" && forkedFrom?.threadId && forkedFrom.threadId !== pane.threadId ? forkedFrom : null;
  const showTopRetry = Boolean(historyError && visibleItemsLength > 0 && onRetryHistory);
  if (!forkOrigin && !showTopRetry) return null;
  // 按 6072e9be6 恢复（LP-0561）：旧位置 assets/harness/features/conversation/history-view.js:398-413,534-537
  const topRetryLabel = historyErrorCode === SESSION_STORE_SYNCING_ERROR_CODE ? `${historyError} · 重试` : "最新记录加载失败，重试";
  return (
    <>
      {forkOrigin ? (
        /* 遵循 DESIGN.md 第 12.1 / 56.1 条：折行首行居中由独立 .fork-source-icon 槽位容器承载，.ui-icon 仅保留 16px 图形规格。（LP-0561 按 6072e9be6 恢复） */
        <button
          type="button"
          data-role="fork-source"
          onClick={() => onSelectForkSource?.(forkOrigin.threadId)}
          className="fork-source text-button elves-focus-ring mx-auto mb-5 flex max-w-full cursor-pointer items-start gap-[6px] border-0 bg-transparent px-[10px] py-[6px] text-left text-[length:var(--control-font-size-sm,12px)] leading-[1.5] text-muted [overflow-wrap:anywhere] hover:text-fg"
        >
          <span className="fork-source-icon inline-flex h-[1.5em] w-4 flex-[0_0_16px] items-center justify-center [height:1lh]" aria-hidden="true">
            <Icon name="fork" size={16} className="ui-icon h-4 w-4" />
          </span>
          <span className="fork-source-label min-w-0">{`继续自聊天：${forkOrigin.title || "原会话"}`}</span>
        </button>
      ) : null}
      {showTopRetry ? (
        <HistoryLoadButton
          label={topRetryLabel}
          historyPage=""
          turnId=""
          loading={anyHistoryLoading}
          loadingOlder={isLoadingOlder}
          loadingTurnId={loadingTurnId}
          onClick={onRetryTopHistory}
        />
      ) : null}
    </>
  );
}

export function DetachedReturnLatestBar({ onReturnToLatest }: { readonly onReturnToLatest?: () => void }) {
  return (
    <div data-role="detached-return-latest-bar" className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-4">
      <button
        type="button"
        onClick={onReturnToLatest}
        className="elves-focus-ring pointer-events-auto inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] font-medium text-fg shadow-md hover:bg-hover"
      >
        <Icon name="arrowDown" size={13} />
        <span>返回最新消息</span>
      </button>
    </div>
  );
}

export function TranscriptTurnRowWrapper({
  showTurnGapButton,
  turnId,
  anyHistoryLoading,
  isLoadingOlder,
  loadingTurnId,
  onLoadTurnOlderItems,
  isTurnBoundary,
  compactionAdjacentEdge = null,
  children,
}: {
  readonly showTurnGapButton: boolean;
  readonly turnId?: string;
  readonly anyHistoryLoading: boolean;
  readonly isLoadingOlder: boolean;
  readonly loadingTurnId: string;
  readonly onLoadTurnOlderItems: (turnId: string) => void;
  readonly isTurnBoundary: boolean;
  readonly compactionAdjacentEdge?: "above" | "below" | "both" | null;
  readonly children: ReactNode;
}) {
  const row = (
    <>
      {showTurnGapButton && turnId ? (
        <HistoryLoadButton
          label="加载更早的过程记录"
          historyPage="older"
          turnId={turnId}
          loading={anyHistoryLoading}
          loadingOlder={isLoadingOlder}
          loadingTurnId={loadingTurnId}
          onClick={() => onLoadTurnOlderItems(turnId)}
        />
      ) : null}
      {children}
    </>
  );
  // 对齐 6072e9be6 conversation.css:14：每轮（.turn）底部保留 24px 间隔，避免贴底滚动与轮次边界出现约 24px 垂直错位。
  // 用户要求（2026-12-24 · 方案二 + 防闪烁）：始终返回稳定 div 外壳，禁止在 Fragment 与 div 之间切换；
  // 否则 isTurnBoundary 或 compactionAdjacentEdge 变化时会整棵卸载重挂消息子树（造成闪烁、重置折叠态与丢失选区）。
  // 无 pb-6 且无 data-compaction-edge 时该 div 为零内/外边距，不改变普通轮次布局。
  return (
    <div className={cn("w-full", isTurnBoundary && "pb-6")} data-compaction-edge={compactionAdjacentEdge ?? undefined}>
      {row}
    </div>
  );
}

// 按 6072e9be6 恢复（LP-0605 / LP-0606）：旧位置 assets/harness/features/goal/status.js:609-684,716-813,883-962
// 主/侧边目标条均订阅回执与编辑草稿状态变更；主会话透传 pendingRecord 与 editing 以切换「核对/继续编辑目标」。
export function usePaneGoalController(props: ConversationPaneProps) {
  const { pane, activeGoal = null } = props;
  const [compactGoalStopping, setCompactGoalStopping] = useState(false);
  const compactGoalStoppingRef = useRef(false);
  compactGoalStoppingRef.current = compactGoalStopping;
  const [compactGoalRev, setCompactGoalRev] = useState(0);

  const isCompactGoalPane = pane.paneKind !== "main";
  useEffect(() => {
    if (!pane.threadId) return;
    return subscribeGoalStatusChanged(changedThreadId => {
      if (!changedThreadId || changedThreadId === pane.threadId) {
        setCompactGoalRev(prev => prev + 1);
      }
    });
  }, [pane.threadId]);

  void compactGoalRev;
  const compactCurrentDeviceId = protocolSession?.device?.id ?? null;
  const activeThreadGoalPending = pane.threadId ? ((goalEditPendingFor(pane.threadId) as GoalEditPendingRecord | null) ?? null) : null;
  const compactPendingRecord = isCompactGoalPane ? activeThreadGoalPending : null;
  const mainGoalPendingRecord = !isCompactGoalPane ? activeThreadGoalPending : null;
  const mainGoalEditing = !isCompactGoalPane && pane.threadId ? Boolean(goalEditDraftFor(pane.threadId)) : false;
  const compactHasReceiptRequest = isCompactGoalPane && pane.threadId ? Boolean(goalEditReceiptRequestFor(pane.threadId)) : false;
  const compactGoalState = useMemo(() => {
    if (!isCompactGoalPane) return null;
    return evaluateCompactGoalState({
      goal: activeGoal,
      backend: pane.backend,
      threadCapabilities: props.threadCapabilities ?? null,
      online: props.connected !== false,
      readOnly: pane.capabilities.readOnly,
      actionBusy: compactGoalStopping,
      pendingRecord: compactPendingRecord,
      currentDeviceId: compactCurrentDeviceId,
      hasReceiptRequest: compactHasReceiptRequest,
    });
  }, [
    activeGoal,
    compactCurrentDeviceId,
    compactGoalStopping,
    compactHasReceiptRequest,
    compactPendingRecord,
    isCompactGoalPane,
    pane.backend,
    pane.capabilities.readOnly,
    props.connected,
    props.threadCapabilities,
  ]);

  useEffect(() => {
    if (!isCompactGoalPane || !pane.threadId || !compactPendingRecord) return;
    maybeResumePendingGoalEditReceipt(pane.threadId, compactPendingRecord, props.connected !== false);
  }, [compactPendingRecord, isCompactGoalPane, pane.threadId, props.connected]);

  const handleCompactCancelGoal = useCallback(() => {
    if (props.onCancelGoal) {
      props.onCancelGoal();
      return;
    }
    if (!pane.threadId) return;
    void deleteCompactGoal(pane.threadId, activeGoal, {
      threadCapabilities: props.threadCapabilities ?? null,
      isReadOnly: () => pane.capabilities.readOnly,
      isOnline: () => props.connected !== false,
      getThread: () => ({ id: pane.threadId ?? undefined, goal: activeGoal }),
      isActionBusy: () => compactGoalStoppingRef.current,
      onBusyChange: setCompactGoalStopping,
      reloadThread: props.onReloadGoal ? () => props.onReloadGoal?.() : undefined,
      onChanged: () => setCompactGoalRev(prev => prev + 1),
    });
  }, [activeGoal, pane.capabilities.readOnly, pane.threadId, props]);

  const handleCompactCheckGoalReceipt = useCallback(() => {
    if (props.onCheckGoalReceipt) {
      props.onCheckGoalReceipt();
      return;
    }
    if (!pane.threadId) return;
    void resolveGoalEditReceipt(pane.threadId, {
      reloadThread: props.onReloadGoal ? () => props.onReloadGoal?.() : undefined,
      onChanged: () => setCompactGoalRev(prev => prev + 1),
    })
      .catch(error => {
        const msg = error instanceof Error && error.message ? error.message : String(error || "未知错误");
        protocolNotice(`查询目标操作回执失败：${msg}`, true);
      })
      .finally(() => setCompactGoalRev(prev => prev + 1));
  }, [pane.threadId, props]);

  const handleCompactUnlockGoal = useCallback(() => {
    if (props.onManualUnlockGoal) {
      props.onManualUnlockGoal();
      return;
    }
    if (!pane.threadId) return;
    void confirmUnlockGoalEditPending(pane.threadId, {
      onUnlocked: () => setCompactGoalRev(prev => prev + 1),
    });
  }, [pane.threadId, props]);

  return {
    isCompactGoalPane,
    compactGoalStopping,
    compactCurrentDeviceId,
    compactPendingRecord,
    mainGoalPendingRecord,
    mainGoalEditing,
    compactHasReceiptRequest,
    compactGoalState,
    handleCompactCancelGoal,
    handleCompactCheckGoalReceipt,
    handleCompactUnlockGoal,
  };
}

export function usePaneMediaAndJumpActions({
  props,
  interactions,
  transcriptHostRef,
  localScrollAnchorRef,
  scrollToItemRef,
  lightboxTriggerRef,
  onCaptureLightboxTrigger,
}: {
  readonly props: ConversationPaneProps;
  readonly interactions: ReturnType<typeof useConversationPaneInteractions>;
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
  readonly scrollToItemRef: React.RefObject<((itemId: string) => boolean) | null>;
  readonly lightboxTriggerRef?: React.RefObject<HTMLElement | null>;
  readonly onCaptureLightboxTrigger?: (el: HTMLElement | null) => void;
}) {
  // 按 6072e9be6 恢复（LP-0753）：旧位置 assets/harness/markdown-renderer.js:1285 & workspace-preview.js:299-301
  // 打开共享图片/Mermaid 灯箱前捕获触发元素（优先显式 trigger，如 .mermaid-diagram-trigger），供关闭后归还焦点。
  // 必须保持回调引用稳定，避免父组件重渲染（如 ResizeObserver 更新 gutter 或开关灯箱）导致 MarkdownView/CodeBlockView 卸载重跑 Mermaid 副作用。
  const basePreviewMarkdownMedia = interactions.handlePreviewMarkdownMedia;
  const baseOpenMediaImage = interactions.handleOpenMediaImage;
  const handlePreviewMarkdownMediaWithTrigger = useCallback(
    (target: Parameters<typeof basePreviewMarkdownMedia>[0] & { readonly trigger?: HTMLElement | null }) => {
      const explicitTrigger = target?.trigger ?? null;
      const activeTrigger =
        typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement
          : null;
      const captured = explicitTrigger ?? activeTrigger;
      if (lightboxTriggerRef) lightboxTriggerRef.current = captured;
      onCaptureLightboxTrigger?.(captured);
      basePreviewMarkdownMedia(target);
    },
    [basePreviewMarkdownMedia, lightboxTriggerRef, onCaptureLightboxTrigger],
  );
  const handleOpenMediaImageWithTrigger = useCallback(
    (asset: Parameters<typeof baseOpenMediaImage>[0], allMedia: Parameters<typeof baseOpenMediaImage>[1]) => {
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
        if (lightboxTriggerRef) lightboxTriggerRef.current = document.activeElement;
        onCaptureLightboxTrigger?.(document.activeElement);
      }
      baseOpenMediaImage(asset, allMedia);
    },
    [baseOpenMediaImage, lightboxTriggerRef, onCaptureLightboxTrigger],
  );
  // 按 6072e9be6 恢复（LP-0653、LP-0656）：统一引用定位与 10 项降级反馈引擎（覆盖已发送顶部胶囊、气泡内行内短引用与编辑区预览定位）
  const {
    onJumpToQuoteSource: propOnJumpToQuoteSource,
    onOpenChangeLink: propOnOpenChangeLink,
    onOpenFileLink: propOnOpenFileLink,
    onQuoteNotice: propOnQuoteNotice,
  } = props;
  const handleJumpToQuoteSource = useCallback(
    (quote: TopQuoteCard) => {
      if (propOnJumpToQuoteSource) {
        propOnJumpToQuoteSource(quote);
        return;
      }
      const activeHostEl = transcriptHostRef.current?.querySelector<HTMLElement>('[data-keepalive-active="true"]') ?? transcriptHostRef.current;
      void locateQuoteFromConversationPane(quote, {
        hostEl: activeHostEl,
        controller: localScrollAnchorRef.current,
        scrollToItem: itemId => scrollToItemRef.current?.(itemId) ?? false,
        openChange: propOnOpenChangeLink,
        openFile: propOnOpenFileLink,
        onNotice: propOnQuoteNotice,
      });
    },
    [localScrollAnchorRef, propOnJumpToQuoteSource, propOnOpenChangeLink, propOnOpenFileLink, propOnQuoteNotice, scrollToItemRef, transcriptHostRef],
  );

  const paneInteractions = useMemo(
    () => ({
      ...interactions,
      handleJumpToQuoteSource,
      handlePreviewMarkdownMedia: handlePreviewMarkdownMediaWithTrigger,
      handleOpenMediaImage: handleOpenMediaImageWithTrigger,
    }),
    [handleJumpToQuoteSource, handleOpenMediaImageWithTrigger, handlePreviewMarkdownMediaWithTrigger, interactions],
  );

  // 按 6072e9be6 恢复（LP-0825 / LP-0159 / LP-0587）+ OPT-035 缺陷 1 修复：
  // 跳转前先断开贴底自动跟随并开启编程式导航保护锁，DOM 未命中时由 interactions.handleJumpToMessage 经 scrollToItemRef 驱动虚拟列表挂载。
  const handleJumpToMessageWithLock = useCallback(
    (messageId: string, entry?: UserMessageNavEntry): boolean => {
      const host = transcriptHostRef.current;
      detachAutoFollowBeforeScrollNavigate(localScrollAnchorRef.current, props.onAutoFollowChange);
      const targetEl = findTranscriptMessageNode(host, messageId, entry?.turnId);
      const isRemoteImmediate = (entry as { readonly loaded?: boolean } | undefined)?.loaded === false;
      const reducedMotion =
        typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      beginPaneProgrammaticNavigationToMessage(localScrollAnchorRef.current, host, targetEl as unknown as LocateQuoteDomElement | null, {
        smooth: !isRemoteImmediate && !reducedMotion,
      });
      return interactions.handleJumpToMessage(messageId, entry);
    },
    [interactions, localScrollAnchorRef, props.onAutoFollowChange, transcriptHostRef],
  );

  return { paneInteractions, handleJumpToQuoteSource, handleJumpToMessageWithLock };
}

export function usePaneSendTimingEffects({
  threadId,
  transcriptHostRef,
  composerDockRef,
  visibleItems,
  queuedMessages,
}: {
  readonly threadId: string | null;
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly composerDockRef: React.RefObject<HTMLDivElement | null>;
  readonly visibleItems: readonly TranscriptItem[];
  readonly queuedMessages: ConversationPaneProps["queuedMessages"];
}) {
  const timingRenderStartedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
  const queuedTimingSignature = (queuedMessages ?? []).map(item => `${item.id}:${item.status ?? ""}`).join("\u0000");

  // 按 6072e9be6 恢复（LP-0052）：用户消息 DOM 渲染与队列增删同步通知 send-timing，仅统计当前面板已挂载节点。
  useEffect(() => {
    const activeHostEl = transcriptHostRef.current?.querySelector<HTMLElement>('[data-keepalive-active="true"]') ?? transcriptHostRef.current;
    if (!threadId || !activeHostEl) return;
    const now = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
    observeConversationPaneSendTimingMessages(threadId, activeHostEl, visibleItems, Math.max(0, now - timingRenderStartedAt));
  }, [threadId, visibleItems]);

  useEffect(() => {
    if (!threadId || !composerDockRef.current) return;
    const now = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
    observeConversationPaneSendTimingQueue(threadId, composerDockRef.current, Math.max(0, now - timingRenderStartedAt));
  }, [threadId, queuedTimingSignature]);
}

export function ConversationPaneGoalBanner({
  props,
  goalCtrl,
}: {
  readonly props: ConversationPaneProps;
  readonly goalCtrl: ReturnType<typeof usePaneGoalController>;
}) {
  const { pane, activeGoal = null } = props;
  return (
    <GoalBannerCard
      paneId={pane.paneId}
      goal={activeGoal}
      backend={pane.backend}
      compact={goalCtrl.isCompactGoalPane}
      threadCapabilities={props.threadCapabilities ?? null}
      editing={goalCtrl.isCompactGoalPane ? false : goalCtrl.mainGoalEditing}
      stopping={goalCtrl.isCompactGoalPane ? goalCtrl.compactGoalStopping : false}
      pendingRecord={goalCtrl.isCompactGoalPane ? goalCtrl.compactPendingRecord : goalCtrl.mainGoalPendingRecord}
      currentDeviceId={goalCtrl.compactCurrentDeviceId}
      hasReceiptRequest={goalCtrl.isCompactGoalPane ? goalCtrl.compactHasReceiptRequest : false}
      online={props.connected !== false}
      readOnly={pane.capabilities.readOnly}
      recovery={props.goalRecovery ?? null}
      onPause={props.onPauseGoal}
      onResume={props.onResumeGoal}
      onEdit={props.onEditGoal}
      onCancel={goalCtrl.isCompactGoalPane ? goalCtrl.handleCompactCancelGoal : props.onCancelGoal}
      onCheckReceipt={goalCtrl.isCompactGoalPane ? goalCtrl.handleCompactCheckGoalReceipt : props.onCheckGoalReceipt}
      onReload={props.onReloadGoal}
      onManualUnlock={goalCtrl.isCompactGoalPane ? goalCtrl.handleCompactUnlockGoal : props.onManualUnlockGoal}
    />
  );
}
