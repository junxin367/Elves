import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, cn, showToast } from "@elves/ui";
import { type MouseEvent, useCallback, useMemo, useRef, useState } from "react";
import { type CopyImageResult, MarkdownView, type RemoteImageAssetLike, type RemoteVideoAssetLike } from "../../engines/markdown";
import { VirtualizedTranscript } from "../../engines/virtual";
import { ConversationDockStage } from "./ConversationDockStage";
import {
  MessageRowContentLayers,
  type MessageRowProps,
  MessageVersionPager,
  QuestionRepliesContent,
  UserInlineSkillsStrip,
  buildMessageRowProps,
  renderSpecialRoleRow,
} from "./ConversationMessageRow";
import {
  ConversationDefaultEmptyState,
  PreservedReceiptsFooter,
  SubagentMetaHeader,
  useConversationDockController,
  useConversationPaneInteractions,
} from "./ConversationPaneHelpers";
import {
  type ConversationPaneIdentity,
  type TopQuoteCard,
  type TranscriptItem,
  collapseTranscriptRetryErrorItems,
  formatReasoningEffortLabel,
  shouldShowOptimisticMessageInTranscript,
} from "./conversationModel";
import type { ConversationPaneProps, MessageQuoteSelectionPayload } from "./conversationPaneTypes";
import { GoalBannerCard } from "./GoalBannerCard";
import { MediaLightbox, VideoLightbox } from "./MediaLightbox";
import type { PromptSubmitPayload } from "./PromptComposer";
import { QuoteSelectionToolbar } from "./QuoteSelectionToolbar";
import {
  type ExtendedTranscriptItem,
  collectUserFileCapsules,
  evaluateMessageContextMenuEvent,
  readSelectionWithinNode,
  resolveMarkdownVideoTarget,
  resolveQuoteIconMeta,
  resolveStaticQuoteDisplayText,
} from "./UserMessageLayers";
import { UserMessageNavRail } from "./UserMessageNavRail";

export type { ConversationPaneProps, MessageQuoteSelectionPayload } from "./conversationPaneTypes";

const DEFAULT_COPY_IMAGE_STATUS = (res: CopyImageResult) => {
  showToast(res.message, { variant: res.ok ? "default" : "danger" });
};

/**
 * 用户消息第 3 层：静态引用胶囊条（.message-quotes-bar，对齐 quotes/render.js:2,23 & conversation.css:1674）：
 * - 严格静态、无任何展开交互；独立位于 .user-bubble 正上方，兼顾空正文仅引用不产生空气泡，编辑态隐藏由编辑框接管；
 * - 8px 圆角、28px 高度、4px 8px 内边距、14px 语义色图标 + 去除来源/角色描述的单行省略内容；
 * - 桌面端最大宽 200px（与上方文件胶囊对齐），手机 <=760px 收紧至 140px。
 */
function StaticUserQuotesBar({
  quotes,
  onJumpToQuoteSource,
}: {
  readonly quotes: readonly TopQuoteCard[];
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
}) {
  if (quotes.length === 0) return null;
  const isSingle = quotes.length === 1;
  return (
    <div
      data-role="message-quotes-strip"
      data-quote-count={quotes.length}
      className={cn(
        "message-quotes-bar flex max-w-full items-center gap-1.5",
        isSingle ? "is-single max-w-[200px] max-[760px]:max-w-[140px]" : "is-multi flex-wrap justify-end max-w-[520px]",
      )}
    >
      {quotes.map(quote => {
        const iconMeta = resolveQuoteIconMeta(quote);
        const displayLabel = resolveStaticQuoteDisplayText(quote);
        const canJump = Boolean(onJumpToQuoteSource);
        const pillClass = cn(
          "message-quote-pill message-quote-chip elves-focus-ring inline-flex min-h-[28px] max-w-[min(100%,200px)] max-[760px]:max-w-[140px] items-center gap-1.5 rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--text)_4%,var(--composer-bg,var(--side)))] px-2 py-1 text-left text-[length:var(--control-font-size-sm,12px)] leading-[1.35] text-fg select-none [-webkit-user-select:none]",
          canJump &&
            "cursor-pointer hover:border-[color-mix(in_srgb,var(--text)_24%,var(--line))] hover:bg-[color-mix(in_srgb,var(--text)_7%,var(--composer-bg,var(--side)))]",
        );
        const inner = (
          <>
            <Icon name={iconMeta.name} size={14} className={cn("message-quote-icon shrink-0", iconMeta.colorClass)} />
            <span className={cn("message-quote-label min-w-0 truncate font-medium text-fg", quote.sourcePath && "is-mono font-mono")}>{displayLabel}</span>
          </>
        );
        if (canJump) {
          return (
            <button
              key={quote.id}
              type="button"
              data-role="static-quote-pill"
              data-quote-kind={quote.kind}
              aria-label={`定位引用：${displayLabel}`}
              onClick={() => onJumpToQuoteSource?.(quote)}
              className={pillClass}
            >
              {inner}
            </button>
          );
        }
        return (
          <span key={quote.id} data-role="static-quote-pill" data-quote-kind={quote.kind} className={pillClass}>
            {inner}
          </span>
        );
      })}
    </div>
  );
}

function MessageTextBubble({ rowProps, isUser }: { readonly rowProps: MessageRowProps; readonly isUser: boolean }) {
  const { item } = rowProps;
  const questionReplies = item.questionReplies ?? [];
  const hasVisibleBody =
    item.text.trim().length > 0 || questionReplies.length > 0 || (isUser && ((item.skills?.length ?? 0) > 0 || (item.inlineQuotes?.length ?? 0) > 0));
  const remoteImages = item.remoteImages as readonly RemoteImageAssetLike[] | undefined;
  const remoteVideos = item.remoteVideos as readonly RemoteVideoAssetLike[] | undefined;

  // 用户拍板 OPT-011（items.js:126,144）：空正文仅引用或仅附件时不产生空 .user-bubble 外框
  if (isUser && !hasVisibleBody) return null;

  const handleBubbleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const previewBtn = event.target.closest("button.message-video-preview");
    if (!(previewBtn instanceof HTMLElement)) return;
    const videoTarget = resolveMarkdownVideoTarget(previewBtn, remoteVideos);
    if (!videoTarget) return;
    event.preventDefault();
    rowProps.onPreviewVideo(videoTarget);
  };

  return (
    <div
      data-role={isUser ? "user-bubble" : "assistant-body"}
      onClick={handleBubbleClick}
      className={cn(
        "min-w-0 max-w-full text-[length:var(--font-size,14px)] text-fg select-text",
        // 用户要求（6072e9be6:conversation.css:14,18,381,839,943）：
        // 用户气泡无边框，桌面 max-w 85%、手机 95%，18px 圆角、12px 18px 内边距、whitespace-pre-wrap 与 1.625 行高；
        // 助手正文行高 1.625，手机端 0.92857rem，且末段由 markdown.css 清零下边距，确保操作栏紧贴正文无偏移。
        isUser
          ? "user-bubble max-w-[85%] max-[760px]:max-w-[95%] rounded-[18px] bg-[var(--user-message-bg)] px-[18px] py-[12px] whitespace-pre-wrap break-words leading-[1.625] text-[color:var(--user-message-text)]"
          : "markdown w-full break-words leading-[1.625] max-[760px]:text-[0.92857rem]",
      )}
    >
      {/* 用户要求（user-content.js:212 & conversation.css:31）：无底框行内 Skill 标签统一到三端用户气泡；有效路径支持点击打开 SKILL.md */}
      {isUser ? <UserInlineSkillsStrip item={item} onOpenFileLink={rowProps.onOpenFileLink} /> : null}

      {/* 用户要求（question-reply.js:9）：经远程会话发出的提问回复以独立用户气泡可见，未作答题目显示“未回答” */}
      <QuestionRepliesContent questionReplies={questionReplies} />

      {/* 用户要求（user-content.js:139）：保留提问原文，不对服务端分离后的 displayText 做破坏性正则裁剪 */}
      {item.text ? (
        <MarkdownView
          text={item.text}
          streaming={item.streaming === true}
          userMessage={isUser}
          inlineQuotes={item.inlineQuotes}
          remoteImages={remoteImages}
          remoteVideos={remoteVideos}
          onPreviewMedia={rowProps.onPreviewMarkdownMedia}
          onCopyImageStatus={rowProps.onCopyImageStatus ?? DEFAULT_COPY_IMAGE_STATUS}
          onOpenFileLink={rowProps.onOpenFileLink}
          onOpenBrowser={rowProps.onOpenBrowser}
          getFileMenuOptions={rowProps.getFileMenuOptions}
          openFileContextMenu={rowProps.openFileContextMenu}
          prefetchFileContextMenu={rowProps.prefetchFileContextMenu}
          onCopyCode={rowProps.onCopyCode}
          renderMermaidBlock={rowProps.renderMermaidBlock}
        />
      ) : null}

      {isUser ? <MessageVersionPager item={item} onSwitchMessageEditVersion={rowProps.onSwitchMessageEditVersion} /> : null}
    </div>
  );
}

interface ControlledMenuState {
  readonly open: boolean;
  readonly point: ContextMenuPoint;
  readonly items: readonly ContextMenuItem[];
  readonly ariaLabel: string;
  readonly minWidth?: number;
}

/**
 * 构建并驱动消息行受控右键菜单（对齐 S6 正文右键 & I-04）：
 * 1) 右键点击图片、视频、Mermaid、本地文件链接或子菜单已处理事件时绝不劫持拦截；
 * 2) 当消息内存在非空正文选区时弹出旧版选区右键菜单（引用到输入框 + 复制 Ctrl+C），不得被外层覆写成「复制全文 / 分支到新聊天」；
 * 3) 仅无选区且非媒体/文件链接处弹出消息级右键菜单。
 */
function useMessageRowContextMenu({
  rowRef,
  item,
  pane,
  hasCopyableText,
  canEditThisUserMessage,
  canForkThisTurn,
  onCopyFullText,
  onEditAndResend,
  onForkAction,
  onQuoteMessage,
}: {
  readonly rowRef: React.RefObject<HTMLDivElement | null>;
  readonly item: ExtendedTranscriptItem;
  readonly pane: ConversationPaneIdentity;
  readonly hasCopyableText: boolean;
  readonly canEditThisUserMessage: boolean;
  readonly canForkThisTurn: boolean;
  readonly onCopyFullText: () => void;
  readonly onEditAndResend?: (item: TranscriptItem) => void;
  readonly onForkAction: () => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
}) {
  const capturedSelectionRef = useRef("");
  const [menuState, setMenuState] = useState<ControlledMenuState>({
    open: false,
    point: { x: 0, y: 0 },
    items: [],
    ariaLabel: "消息操作菜单",
  });

  const handleQuoteSelection = useCallback(() => {
    const selected = capturedSelectionRef.current || readSelectionWithinNode(rowRef.current) || item.text || "";
    if (!selected.trim()) return;
    onQuoteMessage?.({ message: item, selectedText: selected.trim() });
  }, [item, onQuoteMessage, rowRef]);

  const messageMenuItems = useMemo<ContextMenuItem[]>(() => {
    const entries: ContextMenuItem[] = [
      {
        id: "copy-full",
        label: "复制全文",
        icon: <Icon name="copy" size={14} />,
        disabled: !hasCopyableText,
        onSelect: onCopyFullText,
      },
    ];
    if (pane.capabilities.canQuote && onQuoteMessage) {
      entries.push({
        id: "quote-selection",
        label: "引用所选内容",
        icon: <Icon name="info" size={14} />,
        disabled: !item.text,
        onSelect: handleQuoteSelection,
      });
    }
    if (canEditThisUserMessage && onEditAndResend) {
      entries.push({
        id: "edit-resend",
        label: "编辑并从此处重发",
        icon: <Icon name="edit" size={14} />,
        separatorBefore: true,
        onSelect: () => onEditAndResend(item),
      });
    }
    if (canForkThisTurn && item.turnId) {
      entries.push({
        id: "fork-turn",
        label: "分支到新聊天",
        icon: <Icon name="gitBranch" size={14} />,
        separatorBefore: !(canEditThisUserMessage && onEditAndResend),
        onSelect: onForkAction,
      });
    }
    return entries;
  }, [
    canEditThisUserMessage,
    canForkThisTurn,
    handleQuoteSelection,
    hasCopyableText,
    item,
    onCopyFullText,
    onEditAndResend,
    onForkAction,
    onQuoteMessage,
    pane.capabilities.canQuote,
  ]);

  const handleArticleContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const evaluated = evaluateMessageContextMenuEvent({
        event,
        container: rowRef.current,
        item,
        threadId: pane.threadId,
        canQuote: pane.capabilities.canQuote,
        onQuoteMessage,
        messageMenuItems,
      });
      if (!evaluated) return;
      capturedSelectionRef.current = evaluated.selectedText;
      setMenuState({
        open: true,
        point: evaluated.point,
        items: evaluated.items,
        ariaLabel: evaluated.ariaLabel,
        minWidth: evaluated.minWidth,
      });
    },
    [item, messageMenuItems, onQuoteMessage, pane.capabilities.canQuote, pane.threadId, rowRef],
  );

  const handleMenuOpenChange = useCallback((nextOpen: boolean) => {
    setMenuState(prev => ({ ...prev, open: nextOpen }));
  }, []);

  return { menuState, handleArticleContextMenu, handleMenuOpenChange };
}

function MessageRow(props: MessageRowProps) {
  const { item, pane, isDesktopClient, isAndroidContainer, isHighlighted, isEditing } = props;
  const rowRef = useRef<HTMLDivElement | null>(null);

  const handleCopyFullText = useCallback(() => {
    const content = item.text || item.errorMessage || item.errorPayload?.message || "";
    if (!content) return;
    if (props.onCopyMessageText) props.onCopyMessageText(content, item);
    else if (typeof globalThis.navigator?.clipboard?.writeText === "function") void globalThis.navigator.clipboard.writeText(content);
  }, [item, props]);

  const isUser = item.role === "user";
  const isPendingSteering = isUser && item.pendingSteering === true;
  const hasCopyableText = Boolean(item.text || item.errorMessage || item.errorPayload?.message);
  const canEditThisUserMessage =
    !pane.capabilities.readOnly && pane.capabilities.canEditMessages && isUser && !item.outcomeUnknown && item.sendStatus !== "unknown" && !isPendingSteering;

  // 用户要求（AGENTS.md Antigravity 约束 & fork.js:26 & message-actions.js:124）：
  // - Antigravity 会话从 Fork 菜单与操作中明确排除（pane.backend === "antigravity" 一律禁止 Fork）；
  // - 仅持久 Codex 主会话的已结束助手回复支持通过回复下方 ⋯ 菜单或消息右键菜单触发“分支到新聊天”；
  // - 侧边会话、子智能体、流式未完成回复与用户消息均不开放 Fork。
  const canForkThisTurn = Boolean(
    !pane.capabilities.readOnly &&
      pane.paneKind === "main" &&
      pane.backend === "codex" &&
      item.role === "assistant" &&
      !item.streaming &&
      item.canForkTurn !== false &&
      item.turnId &&
      props.onForkTurn,
  );

  const handleForkAction = useCallback(() => {
    if (pane.backend === "antigravity" || !canForkThisTurn || !item.turnId) return;
    props.onForkTurn?.(item.turnId, item);
  }, [canForkThisTurn, item, pane.backend, props]);

  const userFileCapsules = useMemo(() => (isUser ? collectUserFileCapsules(item) : []), [isUser, item]);
  const { menuState, handleArticleContextMenu, handleMenuOpenChange } = useMessageRowContextMenu({
    rowRef,
    item,
    pane,
    hasCopyableText,
    canEditThisUserMessage,
    canForkThisTurn,
    onCopyFullText: handleCopyFullText,
    onEditAndResend: props.onEditAndResend,
    onForkAction: handleForkAction,
    onQuoteMessage: props.onQuoteMessage,
  });

  const specialRow = renderSpecialRoleRow(props);
  if (specialRow) return specialRow;

  const hasQuotesLayer = isUser && !isEditing && (item.quotes?.length ?? 0) > 0;

  return (
    <div className={cn("w-full pt-[6px] pb-[20px]", isUser && "max-[760px]:pb-[14px]")}>
      {/* 用户要求（items.js:59 & conversation.css:838,846,1674）：已发送用户消息采用「图片 → 文件 → 引用 → 正文气泡」四层独立兄弟结构（gap 8px）；助手消息正文与操作栏之间零额外 gap。 */}
      <article
        ref={rowRef}
        data-message-id={item.id}
        data-native-id={item.nativeId ?? undefined}
        data-turn-id={item.turnId ?? undefined}
        data-message-role={item.role}
        data-pending-steering={isPendingSteering ? "true" : undefined}
        data-highlighted={isHighlighted ? "true" : "false"}
        onContextMenu={handleArticleContextMenu}
        className={cn(
          "message group/msg flex w-full min-w-0 flex-col rounded-[12px] transition-colors duration-300 motion-reduce:transition-none",
          isUser ? "user-message items-end gap-2" : "agent-message items-start gap-0",
          isHighlighted && "user-msg-nav-flash bg-accent-solid/10 ring-1 ring-accent-solid/45",
        )}
      >
        <MessageRowContentLayers
          props={props}
          isUser={isUser}
          isPendingSteering={isPendingSteering}
          hasCopyableText={hasCopyableText}
          canEditThisUserMessage={canEditThisUserMessage}
          canForkThisTurn={canForkThisTurn}
          userFileCapsules={userFileCapsules}
          quotesSlot={hasQuotesLayer ? <StaticUserQuotesBar quotes={item.quotes!} onJumpToQuoteSource={props.onJumpToQuoteSource} /> : null}
          textBubbleSlot={<MessageTextBubble rowProps={props} isUser={isUser} />}
          onCopyFullText={handleCopyFullText}
          onForkAction={handleForkAction}
        />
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

function ConversationTranscriptStage({
  props,
  transcriptHostRef,
  visibleItems,
  retryChainSummary,
  sessionKey,
  nonAbsorbingResizeToken,
  userSendSignal,
  hasActiveDock,
  interactions,
  onToggleActivity,
  onTranscriptAreaClick,
}: {
  readonly props: ConversationPaneProps;
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly visibleItems: readonly TranscriptItem[];
  readonly retryChainSummary: ReturnType<typeof collapseTranscriptRetryErrorItems>;
  readonly sessionKey: string;
  readonly nonAbsorbingResizeToken: number;
  readonly userSendSignal: number;
  readonly hasActiveDock: boolean;
  readonly interactions: ReturnType<typeof useConversationPaneInteractions>;
  readonly onToggleActivity: () => void;
  readonly onTranscriptAreaClick: () => void;
}) {
  const {
    pane,
    preservedReceipts = [],
    windowMode = "live_tail",
    onReturnToLatest,
    isStreaming = false,
    confirmedRunning = false,
    hasOlderItems = false,
    isLoadingOlder = false,
    onAtTopLoadOlder,
    onCheckReceiptStatus,
    scrollAnchorRef,
    onAutoFollowChange,
    isAndroidContainer = false,
    isMobileViewport = false,
    creating = false,
    historyError,
    onRetryHistory,
    emptyState,
  } = props;

  const isRunning = confirmedRunning === true || isStreaming;

  return (
    <div
      id={pane.paneKind === "main" ? "messages" : undefined}
      ref={transcriptHostRef}
      className="relative flex min-h-0 flex-1 flex-col"
      onClick={onTranscriptAreaClick}
    >
      <UserMessageNavRail
        items={visibleItems}
        leftGutterPx={interactions.leftGutterPx}
        isDesktopMain={pane.paneKind === "main" && !isMobileViewport && !isAndroidContainer}
        enabled={props.showUserMessageNavRail !== false}
        ownerScope={props.navOwnerScope || pane.paneId}
        threadId={pane.threadId}
        activeMessageId={interactions.highlightedMessageId}
        onJumpToMessage={interactions.handleJumpToMessage}
      />

      {pane.capabilities.canQuote && props.onQuoteMessage ? (
        <QuoteSelectionToolbar
          containerRef={transcriptHostRef}
          enabled={pane.capabilities.canQuote}
          isAndroidContainer={isAndroidContainer}
          onQuoteSelection={payload => {
            const targetItem = visibleItems.find(entry => entry.id === payload.messageId) ?? visibleItems.at(-1);
            if (!targetItem) return;
            props.onQuoteMessage?.({
              message: targetItem,
              selectedText: payload.text,
              kind: payload.kind,
              role: payload.role,
              sourcePath: payload.sourcePath,
              sourceProjectId: payload.sourceProjectId,
              sourceThreadId: payload.sourceThreadId ?? pane.threadId ?? undefined,
              lineStart: payload.lineStart,
              lineEnd: payload.lineEnd,
              language: payload.language,
              inMobileFullScreen: payload.inMobileFullScreen,
            });
          }}
        />
      ) : null}

      <VirtualizedTranscript
        items={visibleItems}
        sessionKey={sessionKey}
        isStreaming={isStreaming}
        isRunning={confirmedRunning === true}
        hasOlderItems={hasOlderItems}
        isLoadingOlder={isLoadingOlder}
        onAtTopLoadOlder={onAtTopLoadOlder}
        nonAbsorbingResizeToken={nonAbsorbingResizeToken}
        userSendSignal={userSendSignal}
        scrollAnchorRef={scrollAnchorRef}
        onAutoFollowChange={onAutoFollowChange}
        scrollContainerClassName={pane.paneKind === "main" ? "conversation-messages-scroller--main" : "px-3 py-5"}
        footer={<PreservedReceiptsFooter preservedReceipts={preservedReceipts} onCheckReceiptStatus={onCheckReceiptStatus} />}
        emptyState={
          /* 用户要求（S5 & history-view.js:289 & conversation.css:471）：无边框默认空态/欢迎页/加载失败态，置于 StateStage 4/6 线 */
          emptyState ?? <ConversationDefaultEmptyState pane={pane} creating={creating} historyError={historyError} onRetryHistory={onRetryHistory} />
        }
        renderItem={(item, idx) => {
          const nextItem = visibleItems[idx + 1];
          // 对齐 6072e9be6 conversation.css:14：每轮（.turn）底部保留 24px 间隔，避免贴底滚动与轮次边界出现约 24px 垂直错位。
          const isTurnBoundary = Boolean(item.turnId) && (!nextItem || nextItem.turnId !== item.turnId);
          const row = (
            <MessageRow
              {...buildMessageRowProps({
                props,
                item,
                isLastItem: idx === visibleItems.length - 1,
                isRunning,
                hasActiveDock,
                collapsedRetryCount: retryChainSummary.latestErrorItemId === item.id ? retryChainSummary.collapsedCount : 0,
                interactions,
                onToggleActivity,
              })}
            />
          );
          return isTurnBoundary ? <div className="w-full pb-6">{row}</div> : row;
        }}
      />

      {windowMode === "detached" ? (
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
      ) : null}
    </div>
  );
}

/**
 * 核心多实例会话面板（ConversationPane）：
 * - 用户要求（conversation-pane.js:331,472,785,1151,1162 & conversation.css:1347）：
 *   1) 单一内核同文档统一承载 main / side / subagent 三类面板，侧边排队区/编辑状态按面板完全隔离并对齐主会话；
 *   2) PC 右侧只读子智能体保留 36px 极简单行元信息条（去除终态失败角标，UI-001），可写侧边会话名称和状态由外层标签承载不渲染冗余顶栏；
 *   3) 侧边标签严格反映原生真实执行状态（不把发送中/排队/待确认占位当成执行中），命名与确认关闭变更同步透传不丢弃；
 *   4) 可见名称与无障碍文案统一使用“思考深度”（UI-004）；
 * - 用户要求（user-content.js:343,358,381 & selection.js:204,222,338,386,435,478 & selection-state.js:67）：
 *   1) 显式打开会话立即提交已读，手动标未读（OPT-017）留在本页保持蓝点并拦截被动自动已读反冲，三端保留 5s 防重复刷新；
 *   2) 首次在线打开会话从加载态直达服务端最新内容不先闪旧缓存，离线时回退持久化快照；切换会话后恢复草稿光标至末尾；
 *   3) Antigravity 兼容原生异步唤醒（history-view.js:571）与双层运行中引导视觉（history-view.js:586）；
 * - 用户要求（history-state.js:139,148,155,169,179 & conversation.css:582,591）：
 *   任务清单（Todo）仅统计原生计划快照、全实例默认收起、按内容宽度占位（PC 展开最小 350px/最大 100%，明细高上限 120px，默认看底部待办，折叠行仅留 aria-label 不设冗余 title）。
 */
export function ConversationPane(props: ConversationPaneProps) {
  const {
    pane,
    items,
    windowMode = "live_tail",
    onMarkRead,
    approvals = [],
    questions = [],
    elicitations = [],
    dockRequestOrder,
    dockMode: controlledDockMode,
    onDockModeChange,
    models = [],
    selectedModelId = "",
    reasoningEffort = "",
    instanceDisplayName,
    activeGoal = null,
    isDesktopClient = false,
    isAndroidContainer = false,
    className,
  } = props;

  const [nonAbsorbingResizeToken, setNonAbsorbingResizeToken] = useState(0);
  const [userSendSignal, setUserSendSignal] = useState(0);
  const transcriptHostRef = useRef<HTMLDivElement | null>(null);

  const interactions = useConversationPaneInteractions({
    transcriptHostRef,
    threadId: pane.threadId,
    bindingEpoch: pane.bindingEpoch,
    onJumpToMessage: props.onJumpToMessage,
    onJumpToQuoteSource: props.onJumpToQuoteSource,
    onOpenVideo: props.onOpenVideo,
  });

  const dock = useConversationDockController({
    pane,
    windowMode,
    itemsCount: items.length,
    onMarkRead,
    approvals,
    questions,
    elicitations,
    requestOrder: dockRequestOrder,
    controlledDockMode,
    onDockModeChange,
  });

  const { visibleItems, retryChainSummary } = useMemo(() => {
    const confirmed = items.filter(item => !item.outcomeUnknown && (item.sendStatus === undefined || shouldShowOptimisticMessageInTranscript(item.sendStatus)));
    const summary = collapseTranscriptRetryErrorItems(confirmed, pane.backend);
    const filtered = summary.suppressedErrorItemIds.size > 0 ? confirmed.filter(item => !summary.suppressedErrorItemIds.has(item.id)) : confirmed;
    return { visibleItems: filtered, retryChainSummary: summary };
  }, [items, pane.backend]);

  const handleToggleActivity = useCallback(() => setNonAbsorbingResizeToken(prev => prev + 1), []);
  const handleTranscriptAreaClick = useCallback(() => {
    if (dock.currentDockMode !== "composer-focus") return;
    const sel = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
    dock.dispatchDockEvent("composer-blur-outside");
  }, [dock]);

  const handlePromptSubmit = useCallback(
    (payload: PromptSubmitPayload) => {
      setUserSendSignal(prev => prev + 1);
      dock.dispatchDockEvent("composer-submitted");
      props.onSubmitPrompt?.(payload);
    },
    [dock, props],
  );

  const selectedModel = useMemo(() => models.find(m => m.id === selectedModelId) ?? null, [models, selectedModelId]);
  const sessionKey = `${pane.paneId}:${pane.threadId ?? "$new"}:${pane.bindingEpoch}`;

  return (
    <section
      data-role="conversation-pane"
      data-pane-id={pane.paneId}
      data-pane-kind={pane.paneKind}
      data-backend={pane.backend}
      data-thread-id={pane.threadId ?? ""}
      data-binding-epoch={pane.bindingEpoch}
      data-window-mode={windowMode}
      data-readonly={pane.capabilities.readOnly ? "true" : "false"}
      className={cn("conversation-pane flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-bg text-fg", className)}
    >
      {pane.paneKind === "subagent" ? (
        <SubagentMetaHeader
          instanceLabel={instanceDisplayName || pane.backend}
          modelLabel={selectedModel?.displayName || selectedModelId || "默认模型"}
          effortLabel={formatReasoningEffortLabel(reasoningEffort)}
        />
      ) : null}

      {activeGoal ? (
        <div
          className={cn(
            "w-full shrink-0 pt-2",
            pane.paneKind === "main" ? "pl-[var(--content-padding-start,24px)] pr-[var(--content-padding-end,24px)] max-[760px]:px-3" : "px-3",
          )}
        >
          <GoalBannerCard
            paneId={pane.paneId}
            goal={activeGoal}
            backend={pane.backend}
            readOnly={pane.capabilities.readOnly}
            onPause={props.onPauseGoal}
            onResume={props.onResumeGoal}
            onEdit={props.onEditGoal}
            onCancel={props.onCancelGoal}
          />
        </div>
      ) : null}

      <ConversationTranscriptStage
        props={props}
        transcriptHostRef={transcriptHostRef}
        visibleItems={visibleItems}
        retryChainSummary={retryChainSummary}
        sessionKey={sessionKey}
        nonAbsorbingResizeToken={nonAbsorbingResizeToken}
        userSendSignal={userSendSignal}
        hasActiveDock={dock.hasActiveDock}
        interactions={interactions}
        onToggleActivity={handleToggleActivity}
        onTranscriptAreaClick={handleTranscriptAreaClick}
      />

      {!pane.capabilities.readOnly && (pane.capabilities.canApprove || pane.capabilities.canSend) ? (
        <div data-role="composer-dock-stage" className="w-full shrink-0">
          <ConversationDockStage
            props={props}
            currentDockMode={dock.currentDockMode}
            updateDockMode={dock.updateDockMode}
            dispatchDockEvent={dock.dispatchDockEvent}
            effectiveApprovals={dock.effectiveApprovals}
            effectiveQuestions={dock.effectiveQuestions}
            effectiveElicitations={dock.effectiveElicitations}
            hasActiveDock={dock.hasActiveDock}
            compactComposerForDock={dock.compactComposerForDock}
            onSubmitPrompt={handlePromptSubmit}
            onPreviewAttachmentImage={interactions.handlePreviewAttachmentImage}
          />
        </div>
      ) : null}

      <MediaLightbox
        open={interactions.lightboxState.open}
        onOpenChange={open => interactions.setLightboxState(prev => ({ ...prev, open }))}
        src={interactions.lightboxState.src}
        alt={interactions.lightboxState.alt}
        items={interactions.lightboxState.items}
        activeIndex={interactions.lightboxState.activeIndex}
        onActiveIndexChange={activeIndex => interactions.setLightboxState(prev => ({ ...prev, activeIndex }))}
        isFlowchart={interactions.lightboxState.isFlowchart}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
      />

      <VideoLightbox
        open={interactions.videoLightboxState.open}
        src={interactions.videoLightboxState.src}
        poster={interactions.videoLightboxState.poster}
        title={interactions.videoLightboxState.title}
        onClose={interactions.closeVideoLightbox}
      />
    </section>
  );
}
