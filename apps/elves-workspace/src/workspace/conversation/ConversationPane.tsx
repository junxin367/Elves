import { type ContextMenuItem, Icon, cn, copyText } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { canForkOrRewind } from "../../../../../assets/harness/core/action-guards.js";
import { MarkdownView } from "../../engines/markdown";
import { type ScrollAnchorController, VirtualizedTranscript } from "../../engines/virtual";
import { getProtocolSkillCatalogRevision, subscribeProtocolSkillCatalogRevision } from "../../protocol/composer/skill-catalog";
import { useStreamPacedText } from "../../stores/streamPacerStore";
import { resolveUserMessageSkillOptions } from "../workspaceViewProjectors";
import { ConversationDockStage } from "./ConversationDockStage";
import {
  type MessageRowProps,
  MessageVersionPager,
  QuestionRepliesContent,
  UserInlineSkillsStrip,
  buildMessageRowProps,
  renderSpecialRoleRow,
} from "./ConversationMessageRow";
import { usePaneComposerScroll, usePaneMessageActionCaps, usePaneReadAndDockLifecycle, useTranscriptStageHistoryActions } from "./ConversationPaneActions";
import { ConversationDefaultEmptyState, SubagentMetaHeader, notifyCopyImageStatus, useConversationPaneInteractions } from "./ConversationPaneHelpers";
import {
  type ConversationPaneProps,
  type ConversationTranscriptStageProps,
  DetachedReturnLatestBar,
  MessageRowShell,
  type PaneMessageRowProps,
  TranscriptStageHeader,
  TranscriptTurnRowWrapper,
  buildRetryMarkdownMediaAsset,
  useMessageBubbleBindings,
  usePaneGoalController,
  usePaneMediaAndJumpActions,
  usePaneSendTimingEffects,
} from "./ConversationPaneParts";
import { formatReasoningEffortLabel } from "./conversationModel";
import {
  bindConversationPaneFocusTracking,
  detachAutoFollowBeforeScrollNavigate,
  executeCopyTranscriptItem,
  isPaneAllowForkEnabled,
  resolveLiveTurnEditFlags,
  resolvePaneCollectedQuoteCount,
} from "./conversationPaneModel";
import { GoalBannerCard } from "./GoalBannerCard";
import { MediaLightbox, VideoLightbox } from "./MediaLightbox";
import { QuoteSelectionToolbar } from "./QuoteSelectionToolbar";
import { StaticUserQuotesBar, dispatchQuoteSelectionInPane } from "./StaticUserQuotesBar";
import { readSelectionWithinNode } from "./UserMessageLayers";
import { UserMessageNavRail } from "./UserMessageNavRail";

export type { ConversationPaneProps } from "./ConversationPaneParts";
export type { MessageQuoteSelectionPayload } from "./conversationPaneTypes";
export type { ResolvePaneMessageActionsInput } from "./ConversationPaneActions";
export type {
  BindConversationPaneFocusOptions,
  ComposerScrollController,
  ComposerScrollControllerOptions,
  ConversationPaneFocusHandle,
  ConversationPaneFocusRootLike,
} from "./conversationPaneModel";
export { HistoryLoadButton } from "./ConversationPaneParts";
export { resolvePaneMessageActions } from "./ConversationPaneActions";
export { dispatchQuoteSelectionInPane, enhanceInlineQuoteElements, resolveInlineQuoteActivation } from "./StaticUserQuotesBar";
export {
  bindConversationPaneFocusTracking,
  collectConversationPinnedItemIds,
  computeSettledTranscriptItemIds,
  createComposerScrollController,
  detachAutoFollowBeforeScrollNavigate,
  executeCopyTranscriptItem,
  isPaneAllowForkEnabled,
  observeConversationPaneSendTimingMessages,
  observeConversationPaneSendTimingQueue,
  resolvePaneCollectedQuoteCount,
  resolveTranscriptItemCopyText,
  shouldSuppressPaneAutoRead,
} from "./conversationPaneModel";

function MessageTextBubble({ rowProps, isUser }: { readonly rowProps: MessageRowProps; readonly isUser: boolean }) {
  const { item } = rowProps;
  const {
    bubbleRef,
    threadRecord,
    questionReplies,
    hasVisibleBody,
    remoteImages,
    remoteVideos,
    bubbleHandlers,
    handleOpenSkillFile,
    handleActivateInlineQuote,
  } = useMessageBubbleBindings(rowProps, isUser);
  // 按 6072e9be6 恢复（LP-0639）：旧位置 assets/harness/features/messages/user-content.js:209-298；
  // 订阅共享 protocolSkillCatalogs 版本号并经 catalogRevision 显式传入解析函数（防止 React Compiler 裁剪未使用变量导致目录加载后仍命中空缓存），
  // 确保异步读取 Claude / Antigravity / Codex Skill 目录完成后立即重算用户消息行内 Skill 标签。
  const skillCatalogRev = useSyncExternalStore(subscribeProtocolSkillCatalogRevision, getProtocolSkillCatalogRevision, getProtocolSkillCatalogRevision);
  const effectiveSkillInstanceId =
    typeof threadRecord?.instanceId === "string" && threadRecord.instanceId.trim() ? threadRecord.instanceId : rowProps.pane.instanceId || undefined;
  const userSkillOpts = useMemo(() => {
    return isUser && item.text && questionReplies.length === 0
      ? resolveUserMessageSkillOptions(item, rowProps.pane.threadId, {
          backend: rowProps.pane.backend,
          thread: (threadRecord as Readonly<Record<string, unknown>> | null) ?? null,
          instanceId: effectiveSkillInstanceId,
          catalogRevision: skillCatalogRev,
        })
      : {};
  }, [effectiveSkillInstanceId, isUser, item, questionReplies.length, rowProps.pane.backend, rowProps.pane.threadId, skillCatalogRev, threadRecord]);
  const stripSkillItem = useMemo(() => {
    if (!isUser || !item.skills?.length || !item.text || (!userSkillOpts.skills?.length && !userSkillOpts.slashSkills?.length)) return item;
    const inlineNames = new Set((userSkillOpts.skills ?? []).map(s => s.name));
    const remaining = item.skills.filter(s => !(inlineNames.has(s.name) && (item.text.includes(`$${s.name}`) || /SKILL\.md\b/iu.test(item.text))));
    return remaining.length === item.skills.length ? item : { ...item, skills: remaining };
  }, [isUser, item, userSkillOpts.skills, userSkillOpts.slashSkills]);
  // 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:188-205,232-237；
  // 正文 Markdown 图片失败占位点击触发所属轮次单轮刷新，并透传 retryOwnerKey 与 mediaReadVersion 支撑版本推进自动重载。
  const handleRetryMarkdownMedia = useMemo(
    () =>
      rowProps.onRetryMedia
        ? (source: string, alt: string) => rowProps.onRetryMedia!(buildRetryMarkdownMediaAsset(source, alt, remoteImages), item)
        : undefined,
    [item, remoteImages, rowProps.onRetryMedia],
  );

  // 按 6072e9be6 恢复（LP-0580）：非用户流式正文经 useStreamPacedText 订阅该条目独立分桶，非流式条目走常量空订阅零开销。
  const streamPacerKey = !isUser && rowProps.pane.threadId && item.id ? `${rowProps.pane.threadId}:${item.id}` : null;
  const pacedAssistantText = useStreamPacedText(streamPacerKey, item.text || "", !isUser && item.streaming === true);
  const renderedMarkdownText = !isUser && item.streaming === true ? pacedAssistantText : item.text;

  // 用户拍板 OPT-011（items.js:126,144）：空正文仅引用或仅附件时不产生空 .user-bubble 外框
  if (isUser && !hasVisibleBody) return null;

  return (
    <div
      ref={bubbleRef}
      data-role={isUser ? "user-bubble" : "assistant-body"}
      {...bubbleHandlers}
      className={cn(
        "max-w-full text-[length:var(--font-size,14px)] text-fg select-text",
        // 用户要求（6072e9be6:conversation.css:14,18,381,839,943）：
        // 用户气泡无边框，桌面 max-w 85%、手机 95%，18px 圆角、12px 18px 内边距、whitespace-pre-wrap 与 1.625 行高；
        // 助手正文行高 1.625，手机端 0.92857rem，且末段由 markdown.css 清零下边距，确保操作栏紧贴正文无偏移。
        // 按 v0.1.3 基线还原（UIP-0139、UIP-0140、UIP-0141、UIP-0142）：桌面与手机正文及气泡统一 overflow-wrap: anywhere；.user-bubble 保持 min-width: auto，仅助手 .markdown 设 min-w-0。
        isUser
          ? "user-bubble max-w-[85%] max-[760px]:max-w-[95%] rounded-[18px] bg-[var(--user-message-bg)] px-[18px] py-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.625] text-[color:var(--user-message-text)]"
          : "markdown min-w-0 w-full [overflow-wrap:anywhere] leading-[1.625] max-[760px]:text-[0.92857rem]",
      )}
    >
      {/* 用户要求（user-content.js:212 & conversation.css:31）：无底框行内 Skill 标签统一到三端用户气泡；有效路径支持点击打开 SKILL.md */}
      {isUser ? <UserInlineSkillsStrip item={stripSkillItem} onOpenFileLink={rowProps.onOpenFileLink} /> : null}
      {/* 按 6072e9be6 恢复（LP-0631）：旧位置 assets/harness/features/messages/items.js:39-44 & question-reply.js:9-11；
          存在结构化问答回复时仅按方案 A 渲染问答气泡，与 Markdown 正文互斥。 */}
      {questionReplies.length > 0 ? (
        <QuestionRepliesContent questionReplies={questionReplies} />
      ) : renderedMarkdownText ? (
        <MarkdownView
          text={renderedMarkdownText}
          streaming={item.streaming === true}
          userMessage={isUser}
          skills={isUser ? userSkillOpts.skills : undefined}
          slashSkills={isUser ? userSkillOpts.slashSkills : undefined}
          skillLink={isUser ? userSkillOpts.skillLink : undefined}
          inlineQuotes={item.inlineQuotes}
          remoteImages={remoteImages}
          remoteVideos={remoteVideos}
          onPreviewMedia={rowProps.onPreviewMarkdownMedia}
          retryOwnerKey={rowProps.retryOwnerKey}
          mediaReadVersion={rowProps.mediaReadVersion}
          onRetryMedia={handleRetryMarkdownMedia}
          onCopyImageStatus={rowProps.onCopyImageStatus ?? notifyCopyImageStatus}
          onOpenFileLink={rowProps.onOpenFileLink}
          onOpenSkillFile={handleOpenSkillFile}
          onActivateInlineQuote={handleActivateInlineQuote}
          onNotice={rowProps.onNotice}
          onOpenBrowser={rowProps.onOpenBrowser}
          getFileMenuOptions={rowProps.getFileMenuOptions}
          openFileContextMenu={rowProps.openFileContextMenu}
          prefetchFileContextMenu={rowProps.prefetchFileContextMenu}
          verifyImplicitFileRefs={rowProps.verifyImplicitFileRefs}
          resolveImplicitFileRef={rowProps.resolveImplicitFileRef}
          probeImplicitFileRefs={rowProps.probeImplicitFileRefs}
          implicitFileRefOwnerKey={rowProps.implicitFileRefOwnerKey}
          implicitFileRefCacheKey={rowProps.implicitFileRefCacheKey}
          onCopyCode={rowProps.onCopyCode}
          renderMermaidBlock={rowProps.renderMermaidBlock}
          onMermaidModeToggle={rowProps.onToggleActivity}
        />
      ) : null}
      {isUser ? <MessageVersionPager item={item} onSwitchMessageEditVersion={rowProps.onSwitchMessageEditVersion} /> : null}
    </div>
  );
}

export function MessageRow(props: PaneMessageRowProps) {
  const { item, pane } = props;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const capturedSelectionRef = useRef("");
  const handleCopyFullText = useCallback(() => {
    executeCopyTranscriptItem(item, { onCopyMessageText: props.onCopyMessageText, onNotice: props.onNotice });
  }, [item, props.onCopyMessageText, props.onNotice]);

  const isUser = item.role === "user";
  const isPendingSteering = isUser && item.pendingSteering === true;
  // 用户要求（2026-12-07）：支持持久 Codex 与宣告了 ACP `session/fork` 能力的 Antigravity 主会话；
  // Antigravity 运行中、被动唤醒、压缩中或存在待处理审批/问答时不可分支，保持与服务端 409 校验一致；
  // Codex 主会话允许在运行中从已结束历史回复分支；离线、只读、Claude、侧边会话与子智能体统一经 describeMessageObject 单源裁决。（LP-0110 / LP-0193 / LP-0230 / LP-0237 / LP-0561 按 6072e9be6 恢复）
  const allowFork = isPaneAllowForkEnabled(pane);
  const forkSupported = allowFork && (pane.backend === "codex" ? item.canForkTurn !== false : pane.backend === "antigravity" && item.canForkTurn === true);
  const actionCaps = usePaneMessageActionCaps(props, forkSupported, canForkOrRewind);

  const handleForkAction = useCallback(() => {
    if (!actionCaps.canFork || !item.turnId) return;
    props.onForkTurn?.(item.turnId, item);
  }, [actionCaps.canFork, item, props]);

  const messageMenuItems = useMemo<ContextMenuItem[]>(() => {
    const entries: ContextMenuItem[] = [
      { id: "copy-full", label: "复制全文", icon: <Icon name="copy" size={14} />, disabled: !actionCaps.canCopy, onSelect: handleCopyFullText },
    ];
    if (pane.capabilities.canQuote && props.onQuoteMessage) {
      entries.push({
        id: "quote-selection",
        label: "引用所选内容",
        icon: <Icon name="info" size={14} />,
        disabled: !item.text,
        onSelect: () => {
          const selected = capturedSelectionRef.current || readSelectionWithinNode(rowRef.current) || item.text || "";
          if (selected.trim()) props.onQuoteMessage?.({ message: item, selectedText: selected.trim() });
        },
      });
    }
    if (actionCaps.canEdit && props.onEditAndResend) {
      entries.push({
        id: "edit-resend",
        label: "编辑并从此处重发",
        icon: <Icon name="edit" size={14} />,
        separatorBefore: true,
        onSelect: () => props.onEditAndResend?.(item),
      });
    }
    if (actionCaps.forkVisible && item.turnId) {
      entries.push({
        id: "fork-turn",
        label: "分支到新聊天",
        icon: <Icon name="gitBranch" size={14} />,
        disabled: actionCaps.forkDisabled,
        separatorBefore: !(actionCaps.canEdit && props.onEditAndResend),
        onSelect: handleForkAction,
      });
    }
    return entries;
  }, [actionCaps, handleCopyFullText, handleForkAction, item, pane.capabilities.canQuote, props]);

  const specialRow = renderSpecialRoleRow(props);
  if (specialRow) return specialRow;
  const hasQuotesLayer = isUser && !props.isEditing && (item.quotes?.length ?? 0) > 0;

  return (
    <MessageRowShell
      props={props}
      rowRef={rowRef}
      capturedSelectionRef={capturedSelectionRef}
      isUser={isUser}
      isPendingSteering={isPendingSteering}
      actionCaps={actionCaps}
      messageMenuItems={messageMenuItems}
      // 按 6072e9be6 恢复（LP-0656）：旧位置 assets/harness/features/quotes/render.js:626-669，静态引用条透传会话级定位处理器且缺省时亦可直接定位
      quotesSlot={hasQuotesLayer ? <StaticUserQuotesBar quotes={item.quotes!} onJumpToQuoteSource={props.onJumpToQuoteSource} /> : null}
      textBubbleSlot={<MessageTextBubble rowProps={props} isUser={isUser} />}
      onCopyFullText={handleCopyFullText}
      onForkAction={handleForkAction}
    />
  );
}

function ConversationTranscriptStage({ props, refs, state, handlers }: ConversationTranscriptStageProps) {
  const { pane, windowMode = "live_tail", isStreaming = false, confirmedRunning = false } = props;
  const { isLoadingOlder = false, isAndroidContainer = false, isMobileViewport = false, creating = false } = props;
  const isRunning = confirmedRunning === true || isStreaming;
  const isCompacting = props.compacting === true || ["pending", "running", "unknown"].includes(props.compactionState?.state ?? "");
  const history = useTranscriptStageHistoryActions({
    props,
    visibleItems: state.visibleItems,
    isRunning,
    highlightedMessageId: state.interactions.highlightedMessageId,
    transcriptHostRef: refs.transcriptHostRef,
    localScrollAnchorRef: refs.localScrollAnchorRef,
  });
  const { onExpandComposerForQuote } = handlers;
  const { handleLoadTurnOlderItems, handleScrollToVirtualTurn } = history;

  // 按 6072e9be6 恢复（LP-0556 / LP-0825）：旧位置 assets/harness/features/conversation/conversation-pane.js:3170-3173,883-921
  const handleBeforeScrollNavigate = useCallback(() => {
    detachAutoFollowBeforeScrollNavigate(refs.localScrollAnchorRef.current, props.onAutoFollowChange);
    refs.localScrollAnchorRef.current?.beginProgrammaticNavigation({ smooth: false, durationMs: 160 });
  }, [props.onAutoFollowChange, refs.localScrollAnchorRef]);

  const effectiveInteractions = useMemo(
    () => ({ ...state.interactions, handleJumpToMessage: handlers.onJumpToMessageWithLock, handleJumpToQuoteSource: handlers.onJumpToQuoteSource }),
    [handlers.onJumpToMessageWithLock, handlers.onJumpToQuoteSource, state.interactions],
  );
  const isBlockedFromReengage = useCallback(() => handlers.isComposerScrollCollapsed() || windowMode === "detached", [handlers, windowMode]);
  const handleBottomScrollWhileBlocked = useCallback(() => {
    if (windowMode !== "detached") props.onExpandComposerAtBottom?.();
  }, [props, windowMode]);

  return (
    <div
      id={pane.paneKind === "main" ? "messages" : undefined}
      ref={refs.transcriptHostRef}
      className="messages relative flex min-h-0 flex-1 flex-col"
      onClick={handlers.onTranscriptAreaClick}
    >
      <UserMessageNavRail
        items={state.visibleItems}
        leftGutterPx={state.interactions.leftGutterPx}
        isDesktopMain={pane.paneKind === "main" && !isMobileViewport && !isAndroidContainer}
        enabled={props.showUserMessageNavRail !== false}
        ownerScope={props.navOwnerScope || pane.paneId}
        threadId={pane.threadId}
        activeMessageId={state.interactions.highlightedMessageId}
        remoteEntries={props.navRemoteEntries}
        readTurnIndex={props.onReadTurnIndex}
        onNavGutterEligibleChange={props.onNavGutterEligibleChange}
        onBeforeScrollNavigate={handleBeforeScrollNavigate}
        onJumpToMessage={handlers.onJumpToMessageWithLock}
        onJumpToRemoteTurn={props.onJumpToRemoteTurn}
        onScrollToVirtualTurn={handleScrollToVirtualTurn}
      />

      {pane.capabilities.canQuote && props.onQuoteMessage ? (
        <QuoteSelectionToolbar
          containerRef={refs.transcriptHostRef}
          sessionKey={state.sessionKey}
          enabled={pane.capabilities.canQuote}
          isAndroidContainer={isAndroidContainer}
          inMobileFullScreen={props.inMobileFullScreen}
          collectedQuoteCount={resolvePaneCollectedQuoteCount(props)}
          onReturnToConversationFromMobileScreen={props.onReturnToConversationFromMobileScreen}
          // 按 6072e9be6 恢复（LP-0657 / LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:187,239-246；
          // 手机全屏留页收集不抢先展开底层输入区；桌面划词复制走统一 copyText（带降级与 Toast 反馈）。
          onCopySelection={props.onCopySelection ?? (text => void copyText(text))}
          onQuoteSelection={payload => {
            if (!payload.inMobileFullScreen) onExpandComposerForQuote();
            dispatchQuoteSelectionInPane({
              payload,
              visibleItems: state.visibleItems,
              threadId: pane.threadId,
              hasActiveDock: state.hasActiveDock,
              dispatchDockEvent: state.dispatchDockEvent,
              onQuoteMessage: props.onQuoteMessage,
            });
          }}
        />
      ) : null}

      <VirtualizedTranscript
        items={state.visibleItems}
        sessionKey={state.sessionKey}
        isStreaming={isStreaming}
        isRunning={confirmedRunning === true}
        hasOlderItems={props.hasOlderItems === true}
        isLoadingOlder={history.effectiveLoadingOlder}
        historyLoadingTurnId={history.loadingTurnId}
        pinnedItemIds={history.pinnedItemIds}
        settledItemIds={history.settledItemIds}
        onAtTopLoadOlder={props.onAtTopLoadOlder ? history.handleAtTopLoadOlder : undefined}
        nonAbsorbingResizeToken={state.nonAbsorbingResizeToken}
        preserveScrollResizeToken={state.preserveScrollResizeToken}
        userSendSignal={state.userSendSignal}
        isBlockedFromReengage={isBlockedFromReengage}
        onBottomScrollWhileBlocked={handleBottomScrollWhileBlocked}
        onRegisterScrollToItem={refs.handleRegisterScrollToItem}
        onVirtualScrollTargetMounted={state.interactions.handleVirtualScrollTargetMounted}
        onUserScrollDelta={handlers.onUserScrollDelta}
        onUserScroll={handlers.onUserScroll}
        onBeforeJumpToBottom={handlers.onBeforeJumpToBottom}
        isDetached={windowMode === "detached"}
        onReturnToLatest={props.onReturnToLatest}
        onReachedBottomRead={handlers.onReachedBottomRead}
        scrollAnchorRef={refs.handleScrollAnchorRef}
        onAutoFollowChange={props.onAutoFollowChange}
        scrollContainerClassName={pane.paneKind === "main" ? "conversation-messages-scroller--main" : "px-3 py-5"}
        header={
          <TranscriptStageHeader
            pane={pane}
            forkedFrom={props.forkedFrom}
            historyError={props.historyError}
            historyErrorCode={props.historyErrorCode}
            visibleItemsLength={state.visibleItems.length}
            onRetryHistory={props.onRetryHistory}
            onSelectForkSource={props.onSelectForkSource}
            anyHistoryLoading={history.anyHistoryLoading}
            isLoadingOlder={history.effectiveLoadingOlder}
            loadingTurnId={history.loadingTurnId}
            onRetryTopHistory={history.handleRetryTopHistory}
          />
        }
        emptyState={
          /* 用户要求（S5 & history-view.js:289 & conversation.css:471 & LP-0551 / LP-0552）：首读纯结构骨架屏、缺失态重新检查与历史同步中错误标题 */
          props.emptyState ?? (
            <ConversationDefaultEmptyState
              pane={pane}
              creating={creating}
              historyLoading={props.historyLoading}
              historyInitialized={props.historyInitialized}
              historyError={props.historyError}
              historyErrorCode={props.historyErrorCode}
              onRetryHistory={props.onRetryHistory}
              missingThreadError={props.missingThreadError}
              missingThreadChecking={props.missingThreadChecking}
              onRecheckMissingThread={props.onRecheckMissingThread}
            />
          )
        }
        renderItem={(item, idx) => {
          const nextItem = state.visibleItems[idx + 1];
          const isTurnBoundary = Boolean(item.turnId) && (!nextItem || nextItem.turnId !== item.turnId);
          const showTurnGapButton = Boolean(item.turnId) && history.firstGapItemIdByTurn.get(item.turnId!) === item.id;
          const liveFlags = resolveLiveTurnEditFlags(history.liveSlice, item);
          return (
            <TranscriptTurnRowWrapper
              showTurnGapButton={showTurnGapButton}
              turnId={item.turnId ?? undefined}
              anyHistoryLoading={history.anyHistoryLoading}
              isLoadingOlder={history.effectiveLoadingOlder}
              loadingTurnId={history.loadingTurnId}
              onLoadTurnOlderItems={handleLoadTurnOlderItems}
              isTurnBoundary={isTurnBoundary}
            >
              <MessageRow
                {...buildMessageRowProps({
                  props,
                  item,
                  isLastItem: idx === state.visibleItems.length - 1,
                  isLastUserMessage: item.role === "user" && item.id === history.lastUserMessageId,
                  isLastVisibleTurn: Boolean(item.turnId && item.turnId === history.lastVisibleTurnId),
                  isRunning,
                  hasActiveDock: state.hasActiveDock,
                  collapsedRetryCount: state.retryChainSummary.latestErrorItemId === item.id ? state.retryChainSummary.collapsedCount : 0,
                  interactions: effectiveInteractions,
                  onToggleActivity: handlers.onToggleActivity,
                  onToggleActivityDetail: handlers.onToggleActivityDetail,
                  onLoadOlderTurnItems: handleLoadTurnOlderItems,
                })}
                anyHistoryLoading={history.anyHistoryLoading}
                isLoadingOlder={history.effectiveLoadingOlder}
                loadingTurnId={history.loadingTurnId}
                connected={props.connected !== false}
                compacting={isCompacting}
                messageEditReady={liveFlags.messageEditReady}
                editableMessage={liveFlags.editableMessage}
                itemEditable={liveFlags.itemEditable}
                threadRequestsCount={liveFlags.threadRequestsCount}
              />
            </TranscriptTurnRowWrapper>
          );
        }}
      />

      {windowMode === "detached" ? <DetachedReturnLatestBar onReturnToLatest={props.onReturnToLatest} /> : null}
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
export function ConversationPane(props: ConversationPaneProps & { readonly mediaReadVersion?: number }) {
  const { pane, windowMode = "live_tail", models = [], selectedModelId = "", reasoningEffort = "", activeGoal = null, className } = props;
  const isDesktopClient = props.isDesktopClient === true;
  const isAndroidContainer = props.isAndroidContainer === true;
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const paneRootRef = useRef<HTMLElement | null>(null);
  const latestPaneRef = useRef(pane);
  latestPaneRef.current = pane;
  const transcriptHostRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const localScrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const scrollToItemRef = useRef<((itemId: string) => boolean) | null>(null);
  const handleRegisterScrollToItem = useCallback((fn: ((itemId: string) => boolean) | null) => {
    scrollToItemRef.current = fn;
  }, []);
  const jumpingToBottomRef = useRef<boolean>(false);

  const interactions = useConversationPaneInteractions({
    transcriptHostRef,
    scrollToItemRef,
    scrollAnchorRef: localScrollAnchorRef,
    threadId: pane.threadId,
    bindingEpoch: pane.bindingEpoch,
    onJumpToMessage: props.onJumpToMessage,
    onJumpToQuoteSource: props.onJumpToQuoteSource,
    onOpenVideo: props.onOpenVideo,
  });
  const { paneInteractions, handleJumpToQuoteSource, handleJumpToMessageWithLock } = usePaneMediaAndJumpActions({
    props,
    interactions,
    transcriptHostRef,
    localScrollAnchorRef,
    scrollToItemRef,
    lightboxTriggerRef,
  });
  const goalCtrl = usePaneGoalController(props);
  // 透传 autoFollow 变更守卫与 dock 生命周期（LP-0840 / LP-0554）
  const lifecycle = usePaneReadAndDockLifecycle({ props, localScrollAnchorRef, jumpingToBottomRef });
  const { dock } = lifecycle;

  // 远端 turnsAround 返回后若当帧尚未 commit 新 visibleItems，在下次 commit 完成时同步消费待定位目标（零固定延时盲等）。
  const { flushPendingRemoteJump } = interactions;
  useLayoutEffect(() => {
    flushPendingRemoteJump(lifecycle.visibleItems);
  }, [flushPendingRemoteJump, lifecycle.visibleItems]);

  const selectedModel = useMemo(() => models.find(m => m.id === selectedModelId) ?? null, [models, selectedModelId]);
  const sessionKey = `${pane.paneId}:${pane.threadId ?? "$new"}:${pane.bindingEpoch}`;
  const scrollCtrl = usePaneComposerScroll({
    props,
    sessionKey,
    hasActiveDock: dock.hasActiveDock,
    compactComposerForDock: dock.compactComposerForDock,
    transcriptHostRef,
    composerDockRef,
    localScrollAnchorRef,
    jumpingToBottomRef,
  });
  const { composerScrollController } = scrollCtrl;

  const isComposerScrollCollapsed = useCallback(
    () => (props.mobileScrollCollapsed !== undefined ? props.mobileScrollCollapsed === true : composerScrollController.isCollapsed()),
    [composerScrollController, props.mobileScrollCollapsed],
  );
  const effectiveStageProps = useMemo<ConversationPaneProps & { readonly mediaReadVersion?: number }>(
    () => ({
      ...props,
      mobileScrollCollapsed: props.mobileScrollCollapsed ?? scrollCtrl.internalMobileScrollCollapsed,
      onAutoFollowChange: lifecycle.handlePaneAutoFollowChange,
      onExpandComposerAtBottom: scrollCtrl.handleExpandComposerAtBottom,
    }),
    [lifecycle.handlePaneAutoFollowChange, props, scrollCtrl.handleExpandComposerAtBottom, scrollCtrl.internalMobileScrollCollapsed],
  );

  usePaneSendTimingEffects({
    threadId: pane.threadId,
    transcriptHostRef,
    composerDockRef,
    visibleItems: lifecycle.visibleItems,
    queuedMessages: props.queuedMessages,
  });

  // 按 6072e9be6 恢复（LP-0476）：向宿主注册展开输入区与审批紧凑态回调，供右侧 Reader 代码/Diff/文件引用成功后联动展开。
  const { onRegisterExpandComposerForQuote } = props;
  const dockRef = useRef(dock);
  dockRef.current = dock;
  const expandForQuoteRef = useRef(scrollCtrl.handleExpandComposerForQuote);
  expandForQuoteRef.current = scrollCtrl.handleExpandComposerForQuote;
  useEffect(() => {
    if (!onRegisterExpandComposerForQuote) return;
    onRegisterExpandComposerForQuote(opts => {
      expandForQuoteRef.current();
      if (opts?.expandApproval !== false && dockRef.current.hasActiveDock) {
        dockRef.current.dispatchDockEvent("composer-focus");
      }
    });
    return () => onRegisterExpandComposerForQuote(null);
  }, [onRegisterExpandComposerForQuote]);

  // 按 6072e9be6 恢复（LP-0555）：旧位置 assets/harness/features/conversation/conversation-pane.js:1986-1999
  // 在会话面板根节点以 capture 阶段跟踪 pointerdown / focusin，实时同步当前焦点会话面板。
  useEffect(() => {
    const binding = bindConversationPaneFocusTracking(paneRootRef.current, { getPane: () => latestPaneRef.current });
    return () => binding.dispose();
  }, [pane.paneId, pane.paneKind]);

  const showGoalBanner = Boolean(
    activeGoal || props.goalRecovery || goalCtrl.mainGoalPendingRecord || (goalCtrl.isCompactGoalPane && goalCtrl.compactGoalState?.pendingVisible),
  );
  const goalBannerNode = showGoalBanner ? (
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
  ) : null;

  return (
    <section
      ref={paneRootRef}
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
      {/* 按 v0.1.3 基线还原（UIP-0362）：向只读子智能体 36px 元信息条传递真实实例 backend 与模型/思考深度，无模型时不填充伪文案。 */}
      {pane.paneKind === "subagent" ? (
        <SubagentMetaHeader
          backend={pane.backend}
          modelId={selectedModelId}
          modelLabel={selectedModel?.displayName || selectedModelId}
          effortLabel={formatReasoningEffortLabel(reasoningEffort)}
        />
      ) : null}

      {/* 按 6072e9be6 恢复（LP-0122 / LP-0605 / LP-0606）：侧边紧凑目标条渲染于面板顶部；主面板完整目标卡改由 ConversationDockStage 渲染于队列下方、输入框上方。 */}
      {goalBannerNode && goalCtrl.isCompactGoalPane ? <div className="w-full shrink-0 px-3 pt-2">{goalBannerNode}</div> : null}

      <ConversationTranscriptStage
        props={effectiveStageProps}
        refs={{ transcriptHostRef, localScrollAnchorRef, handleScrollAnchorRef: lifecycle.handleScrollAnchorRef, handleRegisterScrollToItem }}
        state={{
          visibleItems: lifecycle.visibleItems,
          retryChainSummary: lifecycle.retryChainSummary,
          sessionKey,
          nonAbsorbingResizeToken: lifecycle.nonAbsorbingResizeToken,
          preserveScrollResizeToken: lifecycle.preserveScrollResizeToken,
          userSendSignal: lifecycle.userSendSignal,
          hasActiveDock: dock.hasActiveDock,
          dispatchDockEvent: dock.dispatchDockEvent,
          interactions: paneInteractions,
        }}
        handlers={{
          onJumpToMessageWithLock: handleJumpToMessageWithLock,
          onJumpToQuoteSource: handleJumpToQuoteSource,
          onToggleActivity: lifecycle.handleToggleActivity,
          onToggleActivityDetail: lifecycle.handleToggleActivityDetail,
          onTranscriptAreaClick: lifecycle.handleTranscriptAreaClick,
          onUserScrollDelta: scrollCtrl.handleUserScrollDelta,
          onUserScroll: scrollCtrl.handleUserScroll,
          onBeforeJumpToBottom: scrollCtrl.handleBeforeJumpToBottom,
          onReachedBottomRead: lifecycle.handleReachedBottomRead,
          isComposerScrollCollapsed,
          onExpandComposerForQuote: scrollCtrl.handleExpandComposerForQuote,
        }}
      />

      {/* 按 6072e9be6 恢复（LP-0085 / LP-0508 / LP-0509 / LP-0606）：非 subagent 面板（含只读、过期与外部占用）保持挂载 ConversationDockStage，承载主目标卡、替代横幅及只读态提示词优化入口/弹窗不卸载。 */}
      {pane.paneKind !== "subagent" ? (
        <div
          ref={composerDockRef}
          data-role="composer-dock-stage"
          className="w-full shrink-0"
          onFocus={() => composerScrollController.expand()}
          onClick={scrollCtrl.handleDockStageClick}
        >
          <ConversationDockStage
            props={effectiveStageProps}
            currentDockMode={dock.currentDockMode}
            updateDockMode={dock.updateDockMode}
            dispatchDockEvent={dock.dispatchDockEvent}
            effectiveApprovals={dock.effectiveApprovals}
            effectiveQuestions={dock.effectiveQuestions}
            effectiveElicitations={dock.effectiveElicitations}
            hasActiveDock={dock.hasActiveDock}
            compactComposerForDock={dock.compactComposerForDock}
            onSubmitPrompt={lifecycle.handlePromptSubmit}
            onPreviewAttachmentImage={interactions.handlePreviewAttachmentImage}
            onPreviewAttachmentVideo={interactions.handlePreviewAttachmentVideo}
            onJumpToQuoteSource={handleJumpToQuoteSource}
            goalBannerSlot={!goalCtrl.isCompactGoalPane ? goalBannerNode : null}
          />
        </div>
      ) : null}

      {/* 按 6072e9be6 恢复（LP-0390 / LP-0753）：透传 allowSvg 放行安全内联 SVG 与流程图预览，收敛单字段 isDiagram 并透传 returnFocusTo 归还触发器焦点 */}
      <MediaLightbox
        open={interactions.lightboxState.open}
        onOpenChange={open => {
          if (!open) lightboxTriggerRef.current = null;
          interactions.setLightboxState(prev => ({ ...prev, open }));
        }}
        src={interactions.lightboxState.src}
        alt={interactions.lightboxState.alt}
        items={interactions.lightboxState.items}
        activeIndex={interactions.lightboxState.activeIndex}
        onActiveIndexChange={activeIndex => interactions.setLightboxState(prev => ({ ...prev, activeIndex }))}
        isDiagram={interactions.lightboxState.isFlowchart}
        allowSvg={interactions.lightboxState.allowSvg}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        returnFocusTo={lightboxTriggerRef.current}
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
