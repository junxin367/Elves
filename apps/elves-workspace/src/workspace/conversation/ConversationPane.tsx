import { ContextMenu, type ContextMenuItem, Icon, Spinner, StateBlock, StateStage, cn } from "@elves/ui";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { MarkdownView, type MermaidBlockRenderProps } from "../../engines/markdown";
import { VirtualizedTranscript } from "../../engines/virtual";
import { ActivityGroup } from "./ActivityGroup";
import { ConversationDockStage } from "./ConversationDockStage";
import { type MessageRowProps, MessageVersionPager, QuestionRepliesContent, UserInlineSkillsStrip, renderSpecialRoleRow } from "./ConversationMessageRow";
import { PreservedReceiptsFooter, SubagentMetaHeader, useConversationDockController, useConversationPaneInteractions } from "./ConversationPaneHelpers";
import {
  type TopQuoteCard,
  type TranscriptItem,
  collapseTranscriptRetryErrorItems,
  formatReasoningEffortLabel,
  shouldShowOptimisticMessageInTranscript,
} from "./conversationModel";
import type { ConversationPaneProps, MessageQuoteSelectionPayload } from "./conversationPaneTypes";
import { GoalBannerCard } from "./GoalBannerCard";
import { MediaLightbox, MessageMediaStrip } from "./MediaLightbox";
import { MessageEditInline } from "./MessageEditInline";
import { EditedFilesSummaryCard } from "./MessageItemViews";
import type { PromptSubmitPayload } from "./PromptComposer";
import { QuoteSelectionToolbar } from "./QuoteSelectionToolbar";
import {
  type ExtendedTranscriptItem,
  MessageActionBar,
  UserFileAttachmentsStrip,
  collectUserFileCapsules,
  readSelectionWithinNode,
  resolveQuoteIconMeta,
  resolveStaticQuoteDisplayText,
} from "./UserMessageLayers";
import { UserMessageNavRail } from "./UserMessageNavRail";

export type { ConversationPaneProps, MessageQuoteSelectionPayload } from "./conversationPaneTypes";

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
          "message-quote-pill elves-focus-ring inline-flex min-h-[28px] max-w-[min(100%,200px)] max-[760px]:max-w-[140px] items-center gap-1.5 rounded-[8px] border border-line bg-side px-2 py-1 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary select-none [-webkit-user-select:none]",
          canJump && "cursor-pointer hover:bg-hover hover:text-fg",
        );
        const inner = (
          <>
            <Icon name={iconMeta.name} size={14} className={cn("shrink-0", iconMeta.colorClass)} />
            <span className={cn("min-w-0 truncate", quote.sourcePath && "font-mono text-[length:var(--code-font-size,11px)]")}>{displayLabel}</span>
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

function MessageTextBubble({
  item,
  isUser,
  onOpenFileLink,
  onCopyCode,
  renderMermaidBlock,
  onSwitchMessageEditVersion,
}: {
  readonly item: ExtendedTranscriptItem;
  readonly isUser: boolean;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
  readonly onSwitchMessageEditVersion?: (item: TranscriptItem, versionIndex: number) => void;
}) {
  const questionReplies = item.questionReplies ?? [];
  const hasVisibleBody =
    item.text.trim().length > 0 || questionReplies.length > 0 || (isUser && ((item.skills?.length ?? 0) > 0 || (item.inlineQuotes?.length ?? 0) > 0));

  // 用户拍板 OPT-011（items.js:126,144）：空正文仅引用或仅附件时不产生空 .user-bubble 外框
  if (isUser && !hasVisibleBody) return null;

  return (
    <div
      data-role={isUser ? "user-bubble" : "assistant-body"}
      className={cn(
        "min-w-0 max-w-full text-[length:var(--font-size,14px)] leading-[1.6] text-fg select-text",
        isUser ? "user-bubble max-w-[85%] rounded-[14px] border border-line bg-composer px-3.5 py-2.5" : "markdown w-full",
      )}
    >
      {/* 用户要求（user-content.js:212 & conversation.css:31）：无底框行内 Skill 标签统一到三端用户气泡；有效路径支持点击打开 SKILL.md */}
      {isUser ? <UserInlineSkillsStrip item={item} onOpenFileLink={onOpenFileLink} /> : null}

      {/* 用户要求（question-reply.js:9）：经远程会话发出的提问回复以独立用户气泡可见，未作答题目显示“未回答” */}
      <QuestionRepliesContent questionReplies={questionReplies} />

      {/* 用户要求（user-content.js:139）：保留提问原文，不对服务端分离后的 displayText 做破坏性正则裁剪 */}
      {item.text ? (
        <MarkdownView
          text={item.text}
          streaming={item.streaming === true}
          userMessage={isUser}
          inlineQuotes={item.inlineQuotes}
          onOpenFileLink={onOpenFileLink}
          onCopyCode={onCopyCode}
          renderMermaidBlock={renderMermaidBlock}
        />
      ) : null}

      {isUser ? <MessageVersionPager item={item} onSwitchMessageEditVersion={onSwitchMessageEditVersion} /> : null}
    </div>
  );
}

function MessageRow(props: MessageRowProps) {
  const { item, isLastItem, pane, isRunning, pausedForApproval, isDesktopClient, isAndroidContainer, isHighlighted, isEditing, editingSubmitting } = props;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const capturedSelectionRef = useRef("");

  const handleCopyFullText = useCallback(() => {
    const content = item.text || item.errorMessage || item.errorPayload?.message || "";
    if (!content) return;
    if (props.onCopyMessageText) props.onCopyMessageText(content, item);
    else if (typeof globalThis.navigator?.clipboard?.writeText === "function") void globalThis.navigator.clipboard.writeText(content);
  }, [item, props]);

  const handleQuoteSelection = useCallback(() => {
    const selected = capturedSelectionRef.current || readSelectionWithinNode(rowRef.current) || item.text || "";
    if (!selected.trim()) return;
    props.onQuoteMessage?.({ message: item, selectedText: selected.trim() });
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

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    const entries: ContextMenuItem[] = [
      {
        id: "copy-full",
        label: "复制全文",
        icon: <Icon name="copy" size={14} />,
        disabled: !hasCopyableText,
        onSelect: handleCopyFullText,
      },
    ];
    if (pane.capabilities.canQuote && props.onQuoteMessage) {
      entries.push({
        id: "quote-selection",
        label: "引用所选内容",
        icon: <Icon name="info" size={14} />,
        disabled: !item.text,
        onSelect: handleQuoteSelection,
      });
    }
    if (canEditThisUserMessage && props.onEditAndResend) {
      entries.push({
        id: "edit-resend",
        label: "编辑并从此处重发",
        icon: <Icon name="edit" size={14} />,
        separatorBefore: true,
        onSelect: () => props.onEditAndResend?.(item),
      });
    }
    if (canForkThisTurn && item.turnId && props.onForkTurn) {
      entries.push({
        id: "fork-turn",
        label: "分支到新聊天",
        icon: <Icon name="gitBranch" size={14} />,
        separatorBefore: !(canEditThisUserMessage && props.onEditAndResend),
        onSelect: handleForkAction,
      });
    }
    return entries;
  }, [
    canEditThisUserMessage,
    canForkThisTurn,
    handleCopyFullText,
    handleForkAction,
    handleQuoteSelection,
    hasCopyableText,
    item,
    pane.capabilities.canQuote,
    props,
  ]);

  const specialRow = renderSpecialRoleRow(props);
  if (specialRow) return specialRow;

  const hasMediaLayer = isUser && (item.media?.length ?? 0) > 0;
  const hasFileLayer = isUser && userFileCapsules.length > 0;
  const hasQuotesLayer = isUser && !isEditing && (item.quotes?.length ?? 0) > 0;

  return (
    <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-2">
      <ContextMenu items={contextMenuItems} isDesktopClient={isDesktopClient} isAndroidContainer={isAndroidContainer} ariaLabel="消息操作菜单">
        {/* 用户要求（items.js:59 & conversation.css:846,1674）：已发送用户消息严格采用「1. 图片/视频 → 2. 文件胶囊 → 3. 静态引用条 → 4. 正文气泡」四层独立兄弟结构 */}
        <article
          ref={rowRef}
          data-message-id={item.id}
          data-native-id={item.nativeId ?? undefined}
          data-turn-id={item.turnId ?? undefined}
          data-message-role={item.role}
          data-pending-steering={isPendingSteering ? "true" : undefined}
          data-highlighted={isHighlighted ? "true" : "false"}
          onContextMenu={() => {
            capturedSelectionRef.current = readSelectionWithinNode(rowRef.current);
          }}
          className={cn(
            "message group/msg flex w-full min-w-0 flex-col gap-1.5 rounded-[12px] transition-colors duration-300 motion-reduce:transition-none",
            isUser ? "user-message items-end" : "agent-message items-start",
            isHighlighted && "user-msg-nav-flash bg-accent-solid/10 ring-1 ring-accent-solid/45",
          )}
        >
          {item.activitySteps && item.activitySteps.length > 0 ? (
            <div className="w-full">
              <ActivityGroup
                groupId={item.activityGroupId || `${item.id}:activity`}
                steps={item.activitySteps}
                running={item.activityRunning === true}
                durationMs={item.activityDurationMs ?? null}
                pausedForApproval={pausedForApproval}
                onToggleOpen={props.onToggleActivity}
                onOpenFileLink={props.onOpenFileLink}
                onCopyCode={props.onCopyCode}
                onHydrateToolOutput={props.onHydrateToolOutput}
              />
            </div>
          ) : null}

          {/* 第 1 层：图片或视频缩略图（.user-attachments） */}
          {hasMediaLayer ? <MessageMediaStrip media={item.media!} onOpenImage={props.onOpenMediaImage} /> : null}

          {/* 第 2 层：文件/文件夹胶囊（.user-file-attachments，与第 1 层物理分离） */}
          {hasFileLayer ? <UserFileAttachmentsStrip files={userFileCapsules} onOpenFileLink={props.onOpenFileLink} /> : null}

          {/* 第 3 层：静态引用胶囊条（.message-quotes-bar，编辑态隐藏） */}
          {hasQuotesLayer ? <StaticUserQuotesBar quotes={item.quotes!} onJumpToQuoteSource={props.onJumpToQuoteSource} /> : null}

          {/* 第 4 层：正文气泡或原地行内编辑器 */}
          {isUser && isEditing && props.onSaveMessageEdit && props.onCancelMessageEdit ? (
            <div className="w-full max-w-[85%]">
              <MessageEditInline
                item={item}
                sendShortcut={props.sendShortcut}
                submitting={editingSubmitting}
                revertsFiles={pane.backend === "antigravity"}
                onSave={props.onSaveMessageEdit}
                onCancel={props.onCancelMessageEdit}
                onSwitchVersion={props.onSwitchMessageEditVersion}
              />
            </div>
          ) : (
            <MessageTextBubble
              item={item}
              isUser={isUser}
              onOpenFileLink={props.onOpenFileLink}
              onCopyCode={props.onCopyCode}
              renderMermaidBlock={props.renderMermaidBlock}
              onSwitchMessageEditVersion={props.onSwitchMessageEditVersion}
            />
          )}

          {/* 用户要求（history-view.js:586）：Antigravity 运行中引导双层模型，待落盘引导气泡复用标准用户气泡（无徽章无脉冲），进行中指示器移至气泡下方承接 */}
          {isPendingSteering && isLastItem && isRunning ? (
            <div
              data-role="pending-steering-indicator"
              role="status"
              className="mt-1 flex w-full items-center gap-1.5 text-[length:var(--control-font-size-sm,12px)] text-muted select-none"
            >
              <Spinner size={13} data-icon="sessionActive" />
              <span>正在思考…</span>
            </div>
          ) : null}

          {!isEditing ? (
            <MessageActionBar
              item={item}
              isUser={isUser}
              canCopy={hasCopyableText && (isUser || !item.streaming)}
              canEdit={Boolean(canEditThisUserMessage && props.onEditAndResend)}
              canFork={canForkThisTurn}
              onCopy={handleCopyFullText}
              onEdit={props.onEditAndResend ? () => props.onEditAndResend?.(item) : undefined}
              onFork={handleForkAction}
            />
          ) : null}

          {item.editedFiles && item.editedFiles.length > 0 ? (
            <div className="w-full">
              <EditedFilesSummaryCard files={item.editedFiles} incomplete={item.editedFilesIncomplete === true} onOpenDiff={props.onOpenDiff} />
            </div>
          ) : null}
        </article>
      </ContextMenu>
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
    sendShortcut = "ctrl_enter",
    onCheckReceiptStatus,
    scrollAnchorRef,
    onAutoFollowChange,
    isDesktopClient = false,
    isAndroidContainer = false,
    isMobileViewport = false,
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
            props.onQuoteMessage?.({ message: targetItem, selectedText: payload.text });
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
        footer={<PreservedReceiptsFooter preservedReceipts={preservedReceipts} onCheckReceiptStatus={onCheckReceiptStatus} />}
        emptyState={
          /* 用户要求（history-view.js:289 & conversation.css:471）：会话区独占缺省态统一复用 @elves/ui StateStage（.ui-state-stage）置于页面高度 4/6 线 */
          emptyState ?? (
            <StateStage data-role="ui-state-stage" className="h-full min-h-[220px] items-center px-4">
              <StateBlock
                kind="empty"
                density="compact"
                title={pane.paneKind === "subagent" ? "子智能体暂无输出记录" : "开始新的对话"}
                description={pane.paneKind === "subagent" ? "此视图为只读子智能体会话记录。" : "在下方输入框输入消息，或使用 @ 引用工作区文件。"}
              />
            </StateStage>
          )
        }
        renderItem={(item, idx) => (
          <MessageRow
            item={item as ExtendedTranscriptItem}
            isLastItem={idx === visibleItems.length - 1}
            pane={pane}
            isRunning={isRunning}
            pausedForApproval={hasActiveDock}
            isDesktopClient={isDesktopClient}
            isAndroidContainer={isAndroidContainer}
            isHighlighted={interactions.highlightedMessageId === item.id}
            isEditing={props.editingMessageId === item.id}
            editingSubmitting={Boolean(props.editingSubmitting)}
            sendShortcut={sendShortcut}
            retryingTurnError={props.retryingTurnErrorId === item.id}
            collapsedRetryCount={retryChainSummary.latestErrorItemId === item.id ? retryChainSummary.collapsedCount : 0}
            onToggleActivity={onToggleActivity}
            onCopyMessageText={props.onCopyMessageText}
            onQuoteMessage={props.onQuoteMessage}
            onJumpToQuoteSource={interactions.handleJumpToQuoteSource}
            onEditAndResend={props.onEditAndResend}
            onSaveMessageEdit={props.onSaveMessageEdit}
            onCancelMessageEdit={props.onCancelMessageEdit}
            onSwitchMessageEditVersion={props.onSwitchMessageEditVersion}
            onForkTurn={props.onForkTurn}
            onHydrateToolOutput={props.onHydrateToolOutput}
            onOpenDiff={props.onOpenDiff}
            onOpenSubagent={props.onOpenSubagent}
            onRetryTurnError={props.onRetryTurnError}
            onOpenMediaImage={interactions.handleOpenMediaImage}
            onOpenFileLink={props.onOpenFileLink}
            onCopyCode={props.onCopyCode}
            renderMermaidBlock={props.renderMermaidBlock}
          />
        )}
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
    dockMode: controlledDockMode,
    onDockModeChange,
    models = [],
    selectedModelId = "",
    reasoningEffort = "",
    instanceDisplayName,
    activeGoal = null,
    className,
  } = props;

  const [nonAbsorbingResizeToken, setNonAbsorbingResizeToken] = useState(0);
  const [userSendSignal, setUserSendSignal] = useState(0);
  const transcriptHostRef = useRef<HTMLDivElement | null>(null);

  const interactions = useConversationPaneInteractions({
    transcriptHostRef,
    onJumpToMessage: props.onJumpToMessage,
    onJumpToQuoteSource: props.onJumpToQuoteSource,
  });

  const dock = useConversationDockController({
    pane,
    windowMode,
    itemsCount: items.length,
    onMarkRead,
    approvals,
    questions,
    elicitations,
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
        <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] shrink-0 px-4 pt-2">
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
        <div
          data-role="composer-dock-stage"
          className="composer-dock-stage mx-auto flex w-full max-w-[var(--conversation-width,950px)] shrink-0 flex-col gap-2 px-4 pt-1 pb-3"
        >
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
      />
    </section>
  );
}
