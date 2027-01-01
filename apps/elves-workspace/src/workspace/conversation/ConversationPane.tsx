import { type ContextMenuItem, Icon, cn } from "@elves/ui";
import { copyRichContent, copyText } from "@elves/ui/lib/clipboard";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { canForkOrRewind } from "../../../../../assets/harness/core/action-guards.js";
import { MarkdownView } from "../../engines/markdown";
import type { ScrollAnchorController } from "../../engines/virtual";
import { getProtocolSkillCatalogRevision, subscribeProtocolSkillCatalogRevision } from "../../protocol/composer/skill-catalog";
import { useOnDemandStreamPacedText } from "../../stores/streamPacerStore";
import { getLiveItemDisplayText, useLiveItemText } from "../../stores/threadStructure";
import { resolveUserMessageSkillOptions } from "../workspaceViewProjectors";
import { ConversationDockStage } from "./ConversationDockStage";
import { type MessageRowProps, MessageVersionPager, QuestionRepliesContent, UserInlineSkillsStrip, renderSpecialRoleRow } from "./ConversationMessageRow";
import { usePaneComposerScroll, usePaneMessageActionCaps, usePaneReadAndDockLifecycle, useTranscriptStageHistoryActions } from "./ConversationPaneActions";
import {
  SubagentMetaHeader,
  notifyCopyImageStatus,
  useConversationPaneInteractions,
  usePaneEffectiveStageProps,
  usePanePropsWithoutItems,
} from "./ConversationPaneHelpers";
import {
  ConversationPaneGoalBanner,
  type ConversationPaneProps,
  type ConversationTranscriptStageProps,
  DetachedReturnLatestBar,
  MessageRowShell,
  type PaneMessageRowProps,
  buildRetryMarkdownMediaAsset,
  useMessageBubbleBindings,
  usePaneGoalController,
  usePaneMediaAndJumpActions,
  usePaneSendTimingEffects,
} from "./ConversationPaneParts";
import { formatReasoningEffortLabel } from "./conversationModel";
import {
  bindConversationPaneFocusTracking,
  buildPaneMarkdownWrapScope,
  detachAutoFollowBeforeScrollNavigate,
  executeCopyTranscriptItem,
  handleConversationPaneNativeCopy,
  isPaneAllowForkEnabled,
  resolvePaneCollectedQuoteCount,
} from "./conversationPaneModel";
import { MainTranscriptKeepAlivePool } from "./MainTranscriptKeepAlivePool";
import { MediaLightbox, VideoLightbox } from "./MediaLightbox";
import { usePaneCollapseReset, usePaneDockLayout, usePaneDockOverlaySync } from "./paneDockLayout";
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
    threadInstanceId,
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
  const effectiveSkillInstanceId = threadInstanceId || rowProps.pane.instanceId || undefined;
  const userSkillOpts = useMemo(() => {
    return isUser && item.text && questionReplies.length === 0
      ? resolveUserMessageSkillOptions(item, rowProps.pane.threadId, {
          backend: rowProps.pane.backend,
          thread: threadInstanceId ? { instanceId: threadInstanceId } : null,
          instanceId: effectiveSkillInstanceId,
          catalogRevision: skillCatalogRev,
        })
      : {};
  }, [effectiveSkillInstanceId, isUser, item, questionReplies.length, rowProps.pane.backend, rowProps.pane.threadId, skillCatalogRev, threadInstanceId]);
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

  // 阶段 1-1 & 返工 F3：三种后端正文统一在显示环节经 useOnDemandStreamPacedText 平滑出字；
  // 挂载时已经有的字一次全显不重打，只有挂载以后新到的才平滑出；正常完成继续在 8 帧内补完尾字，停止/报错/切走会话立即落定当前全文。
  const isActivePane = rowProps.paneActive !== false;
  const isImmediateFinish = rowProps.isImmediateFinish === true;
  // 阶段 3.1 返工（R3）：pacerKey 与实时文本读取按 turnId 隔离，避免 AGY 跨轮复用 agy-msg-2 串改前轮正文。
  const streamPacerKey = !isUser && rowProps.pane.threadId && item.id ? `${rowProps.pane.threadId}:${item.turnId || "_"}:${item.id}` : null;
  // 阶段 2-1 + 阶段 1 补修（防穿透保活槽 memo）：仅当前面板可见且正在流式输出时独立订阅自身文本，后台隐藏槽停订，切回前台首帧同步读出最新全文。
  const assistantFullText = useLiveItemText(rowProps.pane.threadId, item.id, item.text || "", isActivePane && !isUser && item.streaming === true, item.turnId);
  // 阶段 1 返工（E16/F2/F3）：仅本次挂载在会话前台就绪后新诞生的新流式回复才从 0 平滑吐字并渐显首批块；
  // 挂载/重挂或保活切回时已存在的条目按默认 seedIfNew=true 直接全显且 0 淡入。
  const [mountAllowsInitialFade] = useState<boolean>(() => !isUser && rowProps.allowInitialStreamFade === true);
  const pacedAssistantText = useOnDemandStreamPacedText(streamPacerKey, assistantFullText, !isUser && item.streaming === true, {
    active: isActivePane,
    seedIfNew: !isUser && rowProps.allowInitialStreamFade === true ? false : undefined,
    immediateFinish: isImmediateFinish,
  });
  const isAssistantStreaming = !isUser && (item.streaming === true || pacedAssistantText.length < assistantFullText.length);
  const renderedMarkdownText = isUser ? item.text : pacedAssistantText;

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
        // 用户要求（2026-12-29）：.user-bubble 与内部 .markdown 均保持 white-space: pre-wrap 以保留用户输入的连续普通空格；
        // 块级标签间的 marked 排版 `\n` 由 markdownRenderer.ts 的 stripUserMessageInterBlockNewlines() 精确剔除，避免列表/引用/表格多余空行复发。
        // 同步核对 markdown.css 的 `.user-bubble .markdown` 注释说明与 tablePrefix.ts 的 buildTableRawHtml 紧凑模式，切勿绕过剔除逻辑。
        // 助手正文行高 1.625，手机端 0.92857rem，且末段由 markdown.css 清零下边距，确保操作栏紧贴正文无偏移。
        // 按 v0.1.3 基线还原（UIP-0139、UIP-0140、UIP-0141、UIP-0142）：桌面与手机正文及气泡统一 overflow-wrap: anywhere；.user-bubble 保持 min-width: auto，仅助手 .markdown 设 min-w-0。
        // 用户要求（2026-12-22）：会话左侧消息导航定位的蓝色发光仅覆盖消息框（.user-bubble）本身大小，严禁超出气泡边界。
        isUser
          ? cn(
              "user-bubble max-w-[85%] max-[760px]:max-w-[95%] rounded-[18px] px-[18px] py-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.625] text-[color:var(--user-message-text)] transition-colors duration-300 motion-reduce:transition-none",
              rowProps.isHighlighted
                ? "user-msg-nav-flash bg-[color-mix(in_srgb,var(--accent-indicator,var(--accent))_12%,var(--user-message-bg))]"
                : "bg-[var(--user-message-bg)]",
            )
          : cn(
              "markdown min-w-0 w-full [overflow-wrap:anywhere] leading-[1.625] max-[760px]:text-[0.92857rem]",
              rowProps.isHighlighted && "user-msg-nav-flash rounded-[12px] bg-accent-solid/10",
            ),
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
          streaming={isUser ? item.streaming === true : isAssistantStreaming}
          fadeInitialBlocksOnMount={!isUser && mountAllowsInitialFade}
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
          onMermaidModeToggle={() => rowProps.onToggleActivity("inline-toggle")}
          wrapScopeKey={buildPaneMarkdownWrapScope(rowProps.pane, item.turnId, item.id)}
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
    const copyItem =
      item.role !== "user" && item.streaming === true && pane.threadId && item.id
        ? { ...item, text: getLiveItemDisplayText(pane.threadId, item.id, item.text || "", true, item.turnId) }
        : item;
    executeCopyTranscriptItem(copyItem, { onCopyMessageText: props.onCopyMessageText, onNotice: props.onNotice });
  }, [item, pane.threadId, props.onCopyMessageText, props.onNotice]);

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

  const handleQuoteSelection = useCallback(() => {
    const fallbackText =
      item.role !== "user" && item.streaming === true && pane.threadId && item.id
        ? getLiveItemDisplayText(pane.threadId, item.id, item.text || "", true, item.turnId)
        : item.text || "";
    const selected = capturedSelectionRef.current || readSelectionWithinNode(rowRef.current) || fallbackText;
    if (selected.trim()) props.onQuoteMessage?.({ message: item, selectedText: selected.trim() });
  }, [item, pane.threadId, props]);

  const messageMenuItems = useMemo<ContextMenuItem[]>(
    () => [
      { id: "copy-full", label: "复制全文", icon: <Icon name="copy" size={14} />, disabled: !actionCaps.canCopy, onSelect: handleCopyFullText },
      ...(pane.capabilities.canQuote && props.onQuoteMessage
        ? [
            {
              id: "quote-selection",
              label: "引用所选内容",
              icon: <Icon name="info" size={14} />,
              disabled: !item.text,
              onSelect: handleQuoteSelection,
            },
          ]
        : []),
      ...(actionCaps.canEdit && props.onEditAndResend
        ? [
            {
              id: "edit-resend",
              label: "编辑并从此处重发",
              icon: <Icon name="edit" size={14} />,
              separatorBefore: true,
              onSelect: () => props.onEditAndResend?.(item),
            },
          ]
        : []),
      ...(actionCaps.forkVisible && item.turnId
        ? [
            {
              id: "fork-turn",
              label: "分支到新聊天",
              icon: <Icon name="gitBranch" size={14} />,
              disabled: actionCaps.forkDisabled,
              separatorBefore: !(actionCaps.canEdit && props.onEditAndResend),
              onSelect: handleForkAction,
            },
          ]
        : []),
    ],
    [actionCaps, handleCopyFullText, handleForkAction, handleQuoteSelection, item, pane.capabilities.canQuote, props],
  );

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

const renderConversationMessageRow = (rowProps: PaneMessageRowProps) => <MessageRow {...rowProps} />;

function ConversationTranscriptStage({
  props,
  transcriptHostRef,
  localScrollAnchorRef,
  handleScrollAnchorRef,
  handleRegisterScrollToItem,
  state,
  handlers,
  history,
  isRunning,
  isCompacting,
  dockStageEl,
  onSyncDockReserve,
}: Omit<ConversationTranscriptStageProps, "refs"> & {
  readonly transcriptHostRef: React.RefObject<HTMLDivElement | null>;
  readonly localScrollAnchorRef: React.RefObject<ScrollAnchorController | null>;
  readonly handleScrollAnchorRef: (controller: ScrollAnchorController | null) => void;
  readonly handleRegisterScrollToItem: (fn: ((itemId: string) => boolean) | null) => void;
  readonly history: ReturnType<typeof useTranscriptStageHistoryActions>;
  readonly isRunning: boolean;
  readonly isCompacting: boolean;
  readonly dockStageEl: HTMLDivElement | null;
  readonly onSyncDockReserve: (scrollEl: HTMLElement | null) => void;
}) {
  const { pane, windowMode = "live_tail" } = props;
  const { isAndroidContainer, isDesktopClient } = props;
  const { onExpandComposerForQuote } = handlers;

  const effectiveInteractions = useMemo(
    () => ({ ...state.interactions, handleJumpToMessage: handlers.onJumpToMessageWithLock, handleJumpToQuoteSource: handlers.onJumpToQuoteSource }),
    [handlers.onJumpToMessageWithLock, handlers.onJumpToQuoteSource, state.interactions],
  );
  const isBlockedFromReengage = useCallback(() => handlers.isComposerScrollCollapsed() || windowMode === "detached", [handlers, windowMode]);
  const handleBottomScrollWhileBlocked = useCallback(() => {
    if (windowMode !== "detached") props.onExpandComposerAtBottom?.();
  }, [props, windowMode]);

  return (
    <div ref={transcriptHostRef} className="messages relative flex min-h-0 flex-1 flex-col" onClick={handlers.onTranscriptAreaClick}>
      {pane.capabilities.canQuote && props.onQuoteMessage ? (
        <QuoteSelectionToolbar
          containerRef={transcriptHostRef}
          sessionKey={state.sessionKey}
          enabled={pane.capabilities.canQuote}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
          inMobileFullScreen={props.inMobileFullScreen}
          collectedQuoteCount={resolvePaneCollectedQuoteCount(props)}
          onReturnToConversationFromMobileScreen={props.onReturnToConversationFromMobileScreen}
          // 按 6072e9be6 恢复（LP-0657 / LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:187,239-246；
          // 手机全屏留页收集不抢先展开底层输入区；桌面划词复制在含完整行内引用/@文件/Skill 标签时写入富文本剪贴板，否则走 copyText。
          onCopySelection={props.onCopySelection ?? ((text, richHtml) => void (richHtml ? copyRichContent({ plain: text, html: richHtml }) : copyText(text)))}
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

      <MainTranscriptKeepAlivePool
        activeSnapshot={{
          props,
          state,
          refs: { transcriptHostRef, localScrollAnchorRef, handleScrollAnchorRef, handleRegisterScrollToItem },
          handlers,
          history,
          effectiveInteractions,
          isRunning,
          isCompacting,
          isBlockedFromReengage,
          handleBottomScrollWhileBlocked,
          dockStageEl,
          onSyncDockReserve,
          renderMessageRow: renderConversationMessageRow,
        }}
      />

      {/* OPT-042 5.7：返回最新消息按钮随停靠区上移，挂到当前面板的 [data-role="composer-dock-stage"]；子智能体无停靠区留在原处。 */}
      {windowMode === "detached" ? (
        dockStageEl ? (
          createPortal(<DetachedReturnLatestBar onReturnToLatest={props.onReturnToLatest} />, dockStageEl)
        ) : (
          <DetachedReturnLatestBar onReturnToLatest={props.onReturnToLatest} />
        )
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
export function ConversationPane(props: ConversationPaneProps & { readonly mediaReadVersion?: number }) {
  const { pane, windowMode = "live_tail", models = [], selectedModelId = "", reasoningEffort = "", activeGoal = null, className } = props;
  const { isDesktopClient, isAndroidContainer } = props;
  const propsWithoutItems = usePanePropsWithoutItems(props);
  const [lightboxTriggerEl, setLightboxTriggerEl] = useState<HTMLElement | null>(null);
  const paneRootRef = useRef<HTMLElement | null>(null);
  const latestPaneRef = useRef(pane);
  const transcriptHostRef = useRef<HTMLDivElement | null>(null);
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const [dockStageEl, setDockStageEl] = useState<HTMLDivElement | null>(null);
  const handleComposerDockRef = useCallback((node: HTMLDivElement | null) => {
    composerDockRef.current = node;
    setDockStageEl(node);
  }, []);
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
    props: propsWithoutItems,
    interactions,
    transcriptHostRef,
    localScrollAnchorRef,
    scrollToItemRef,
    onCaptureLightboxTrigger: setLightboxTriggerEl,
  });
  const goalCtrl = usePaneGoalController(propsWithoutItems);
  // 透传 autoFollow 变更守卫、dock 生命周期与 transcriptHostRef（LP-0840 / LP-0554 / UI-050 4.1-2）
  const lifecycle = usePaneReadAndDockLifecycle({ props, localScrollAnchorRef, jumpingToBottomRef, transcriptHostRef });
  const { dock } = lifecycle;

  // 远端 turnsAround 返回后若当帧尚未 commit 新 visibleItems，在下次 commit 完成时同步消费待定位目标（零固定延时盲等）。
  const { flushPendingRemoteJump } = interactions;
  useLayoutEffect(() => {
    flushPendingRemoteJump(lifecycle.visibleItems);
  }, [flushPendingRemoteJump, lifecycle.visibleItems]);

  const selectedModel = useMemo(() => models.find(m => m.id === selectedModelId) ?? null, [models, selectedModelId]);
  const sessionKey = `${pane.paneId}:${pane.threadId ?? "$new"}:${pane.bindingEpoch}`;
  const showGoalBanner = Boolean(
    activeGoal || props.goalRecovery || goalCtrl.mainGoalPendingRecord || (goalCtrl.isCompactGoalPane && goalCtrl.compactGoalState?.pendingVisible),
  );
  const { resolvedScheduledMessages, dockContentFlags, dockLayout } = usePaneDockLayout({
    props: propsWithoutItems,
    hasActiveDock: dock.hasActiveDock,
    hasGoalBannerSlot: showGoalBanner && !goalCtrl.isCompactGoalPane,
    isDesktopClient,
    isAndroidContainer,
  });
  const dockOverlaySync = usePaneDockOverlaySync({
    paneRootRef,
    transcriptHostRef,
    composerDockRef,
    localScrollAnchorRef,
    overlay: dockLayout.overlay,
    dockStageEl,
    sessionKey,
  });

  const scrollCtrl = usePaneComposerScroll({
    props: propsWithoutItems,
    sessionKey,
    scrollCollapseEnabled: dockLayout.collapse,
    compactComposerForDock: dock.compactComposerForDock,
    transcriptHostRef,
    composerDockRef,
    localScrollAnchorRef,
    jumpingToBottomRef,
  });
  const { composerScrollController } = scrollCtrl;
  usePaneCollapseReset({ sessionKey, collapseEnabled: dockLayout.collapse, expand: composerScrollController.expand });

  const isComposerScrollCollapsed = useCallback(() => composerScrollController.isCollapsed(), [composerScrollController]);
  const { effectiveStageProps, effectiveDockStageProps } = usePaneEffectiveStageProps(
    props,
    propsWithoutItems,
    lifecycle.handlePaneAutoFollowChange,
    scrollCtrl.handleExpandComposerAtBottom,
  );
  const stageIsRunning = effectiveStageProps.confirmedRunning === true || effectiveStageProps.isStreaming === true;
  const stageIsCompacting =
    effectiveStageProps.compacting === true || ["pending", "running", "unknown"].includes(effectiveStageProps.compactionState?.state ?? "");
  const stageHistory = useTranscriptStageHistoryActions({
    props: effectiveStageProps,
    visibleItems: lifecycle.visibleItems,
    isRunning: stageIsRunning,
    highlightedMessageId: paneInteractions.highlightedMessageId,
    transcriptHostRef,
    localScrollAnchorRef,
  });
  // 按 6072e9be6 恢复（LP-0556 / LP-0825）：旧位置 assets/harness/features/conversation/conversation-pane.js:3170-3173,883-921
  // Carbon #4 验收修复：此处只断开跟底，不提前挂起 programmaticNavActive（避免远端补载静默中止或无滚动时残留导航锁）；具体导航锁由实际执行滚动的入口按目标起止。
  const handleBeforeScrollNavigate = useCallback(() => {
    detachAutoFollowBeforeScrollNavigate(localScrollAnchorRef.current, effectiveStageProps.onAutoFollowChange);
  }, [effectiveStageProps.onAutoFollowChange]);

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
  const expandForQuoteRef = useRef(scrollCtrl.handleExpandComposerForQuote);
  useLayoutEffect(() => {
    latestPaneRef.current = pane;
    dockRef.current = dock;
    expandForQuoteRef.current = scrollCtrl.handleExpandComposerForQuote;
  });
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

  const goalBannerNode = showGoalBanner ? <ConversationPaneGoalBanner props={props} goalCtrl={goalCtrl} /> : null;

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
      data-dock-overlay={dockLayout.dockOverlayAttr}
      data-scroll-collapse={dockLayout.scrollCollapseAttr}
      data-readonly={pane.capabilities.readOnly ? "true" : "false"}
      onCopy={event => {
        handleConversationPaneNativeCopy(event.nativeEvent, paneRootRef.current);
      }}
      className={cn("conversation-pane relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-bg text-fg", className)}
    >
      {/* 按 v0.1.3 基线还原（UIP-0362）并按用户要求（2026-12-24）更新：双端保留 36px 元信息条，右侧原「只读子智能体」位置显示智能体执行时间。 */}
      {pane.paneKind === "subagent" ? (
        <SubagentMetaHeader
          backend={pane.backend}
          instanceId={pane.instanceId}
          modelId={selectedModelId}
          modelLabel={selectedModel?.displayName || selectedModelId}
          effortLabel={formatReasoningEffortLabel(reasoningEffort)}
          durationLabel={props.subagentDurationLabel}
        />
      ) : null}

      {/* 按 6072e9be6 恢复（LP-0122 / LP-0605 / LP-0606）：侧边紧凑目标条渲染于面板顶部；主面板完整目标卡改由 ConversationDockStage 渲染于队列下方、输入框上方。 */}
      {goalBannerNode && goalCtrl.isCompactGoalPane ? <div className="w-full shrink-0 px-3 pt-2">{goalBannerNode}</div> : null}

      {/* 用户要求（2026-12-24）：会话导航挂载在 .conversation-pane 而非随编辑区缩放的 .messages 内，
          配合 workspace-app.css 的 --user-msg-nav-dock-reserve 固定垂直定位，避免编辑框增高时导航上移。 */}
      <UserMessageNavRail
        items={lifecycle.visibleItems}
        leftGutterPx={paneInteractions.leftGutterPx}
        isDesktopMain={pane.paneKind === "main" && !effectiveStageProps.isMobileViewport && !isAndroidContainer}
        enabled={effectiveStageProps.showUserMessageNavRail !== false}
        ownerScope={effectiveStageProps.navOwnerScope || pane.paneId}
        threadId={pane.threadId}
        activeMessageId={paneInteractions.highlightedMessageId}
        remoteEntries={effectiveStageProps.navRemoteEntries}
        readTurnIndex={effectiveStageProps.onReadTurnIndex}
        onNavGutterEligibleChange={effectiveStageProps.onNavGutterEligibleChange}
        onBeforeScrollNavigate={handleBeforeScrollNavigate}
        onJumpToMessage={handleJumpToMessageWithLock}
        onJumpToRemoteTurn={effectiveStageProps.onJumpToRemoteTurn}
        onScrollToVirtualTurn={stageHistory.handleScrollToVirtualTurn}
      />

      <ConversationTranscriptStage
        props={effectiveStageProps}
        history={stageHistory}
        isRunning={stageIsRunning}
        isCompacting={stageIsCompacting}
        dockStageEl={pane.paneKind !== "subagent" ? dockStageEl : null}
        onSyncDockReserve={dockOverlaySync.syncForScrollElement}
        transcriptHostRef={transcriptHostRef}
        localScrollAnchorRef={localScrollAnchorRef}
        handleScrollAnchorRef={lifecycle.handleScrollAnchorRef}
        handleRegisterScrollToItem={handleRegisterScrollToItem}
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
          ref={handleComposerDockRef}
          data-role="composer-dock-stage"
          className="w-full shrink-0"
          onFocus={() => composerScrollController.expand({ animated: true })}
          onClick={scrollCtrl.handleDockStageClick}
        >
          <ConversationDockStage
            props={effectiveDockStageProps}
            resolvedScheduledMessages={resolvedScheduledMessages}
            resolvedHasComposerContextContent={dockContentFlags.hasComposerContextContent}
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
          if (!open) setLightboxTriggerEl(null);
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
        returnFocusTo={lightboxTriggerEl}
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
