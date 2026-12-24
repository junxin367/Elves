import { Spinner, cn } from "@elves/ui";
import { type ReactNode, useContext } from "react";
import { MarkdownView, type RemoteImageAssetLike, type RemoteVideoAssetLike } from "../../engines/markdown";
import { session as protocolSession } from "../../protocol/core/state";
import { useStreamPacedText } from "../../stores/streamPacerStore";
import { useThreadLiveStore } from "../../stores/threadLiveStore";
import { type ActivityExtraBodyEntry, parseReconnectingStatusItem } from "../workspaceViewProjectors";
import { ActivityGroup } from "./ActivityGroup";
import {
  type MessageRowProps,
  MessageVersionPager,
  type ParsedQuestionReplyEntries,
  QuestionRepliesContent,
  UserInlineSkillsStrip,
  buildMessageRowProps,
  hasVisibleUserMessageBody,
  parseQuestionReplyEntries,
  resolveRowSubagentCardState,
  resolveSubagentCardState,
} from "./ConversationMessageRowParts";
import type { TranscriptMediaAsset } from "./conversationModel";
import { MessageMediaStrip } from "./MediaLightbox";
import { MessageEditInline } from "./MessageEditInline";
import { CompactionDivider, EditedFilesSummaryCard, ReconnectingStatusNotice, SubagentCard, ToolCallDetailCard, TurnErrorNotice } from "./MessageItemViews";
import { TranscriptEventLine } from "./TranscriptEventLine";
import { TurnPlanCard } from "./TurnPlanCard";
import {
  MessageActionBar,
  MessageActionCapabilitiesContext,
  UserFileAttachmentsStrip,
  type UserFileCapsuleEntry,
  resolveConversationMessageActions,
} from "./UserMessageLayers";

export {
  MessageVersionPager,
  QuestionRepliesContent,
  UserInlineSkillsStrip,
  buildMessageRowProps,
  hasVisibleUserMessageBody,
  parseQuestionReplyEntries,
  resolveSubagentCardState,
};
export type { MessageRowProps, ParsedQuestionReplyEntries };

function CommentaryMarkdownEntry({
  entry,
  props,
}: {
  readonly entry: Extract<ActivityExtraBodyEntry, { readonly kind: "commentary" }>;
  readonly props: MessageRowProps;
}) {
  const pacerKey = props.pane.threadId && entry.id ? `${props.pane.threadId}:${entry.id}` : null;
  const pacedText = useStreamPacedText(pacerKey, entry.text || "", entry.streaming === true);
  const renderedText = entry.streaming === true ? pacedText : entry.text;
  return (
    <article
      data-message-id={entry.id}
      data-item-id={entry.id}
      data-message-role="assistant"
      data-in-activity="true"
      // 按 v0.1.3 基线还原（UIP-0127、UIP-0128 / items.js:144, message-actions.js:49 & style.css:2195）：
      // 活动组内过程说明紧凑排布（padding 4px 0 12px、1rem、1.625 行高、var(--text)）且不挂载底部操作栏（桌面与手机共用）。
      className="message agent-message commentary min-w-0 w-full pt-1 pb-3 text-[1rem] leading-[1.625] text-fg [overflow-wrap:anywhere] select-text"
    >
      <div className="markdown min-w-0 w-full [overflow-wrap:anywhere] leading-[1.625] select-text">
        <MarkdownView
          text={renderedText}
          streaming={entry.streaming === true}
          remoteImages={entry.remoteImages as readonly RemoteImageAssetLike[] | undefined}
          remoteVideos={entry.remoteVideos as readonly RemoteVideoAssetLike[] | undefined}
          onPreviewMedia={props.onPreviewMarkdownMedia}
          retryOwnerKey={props.retryOwnerKey}
          mediaReadVersion={props.mediaReadVersion}
          onRetryMedia={
            props.onRetryMedia
              ? (source, alt) => {
                  const remoteList = entry.remoteImages as readonly RemoteImageAssetLike[] | undefined;
                  const matched = remoteList?.find(asset => asset.url === source || asset.source === source);
                  const targetAsset: TranscriptMediaAsset & { readonly source?: string } = {
                    id: matched?.source || source,
                    kind: "image",
                    url: matched?.url || source,
                    alt: alt || "图片附件",
                    ...(matched?.source ? { source: matched.source } : {}),
                  };
                  return props.onRetryMedia!(targetAsset, { ...props.item, id: entry.id });
                }
              : undefined
          }
          onCopyImageStatus={props.onCopyImageStatus}
          onOpenFileLink={props.onOpenFileLink}
          onOpenBrowser={props.onOpenBrowser}
          getFileMenuOptions={props.getFileMenuOptions}
          openFileContextMenu={props.openFileContextMenu}
          prefetchFileContextMenu={props.prefetchFileContextMenu}
          verifyImplicitFileRefs={props.verifyImplicitFileRefs}
          resolveImplicitFileRef={props.resolveImplicitFileRef}
          probeImplicitFileRefs={props.probeImplicitFileRefs}
          implicitFileRefOwnerKey={props.implicitFileRefOwnerKey}
          implicitFileRefCacheKey={props.implicitFileRefCacheKey}
          onCopyCode={props.onCopyCode}
          renderMermaidBlock={props.renderMermaidBlock}
          onMermaidModeToggle={props.onToggleActivity}
        />
      </div>
    </article>
  );
}

function renderActivityExtraEntry(entry: ActivityExtraBodyEntry, props: MessageRowProps): ReactNode {
  if (entry.kind === "commentary") {
    return <CommentaryMarkdownEntry entry={entry} props={props} />;
  }
  if (entry.kind === "subagent") {
    const resolved = resolveRowSubagentCardState(entry.subagent, props);
    return (
      <SubagentCard
        subagent={resolved.subagent}
        canOpenInSidePanel={resolved.canOpenInSidePanel}
        onOpenSubagent={props.onOpenSubagent}
        // 按 v0.1.3 基线还原（UIP-0129 / style.css:2594）：活动组内子智能体卡片保持 4px 底边距并承接主面板点击打开。
        className="mb-1"
      />
    );
  }
  const reconnecting = entry.reconnectingStatus ?? parseReconnectingStatusItem(entry.message, entry.additionalDetails);
  if (reconnecting) {
    return <ReconnectingStatusNotice itemId={entry.id} label={reconnecting.label} detail={reconnecting.detail} className="py-1" />;
  }
  // 按 6072e9be6 恢复（LP-0097）：旧位置 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:3101-3213；
  // 透传 entry.errorPayload（含 isActivityError: true），让活动组内过程错误走 ActivityErrorRow 紧凑无边框行而非轮次终态卡片。
  return (
    <TurnErrorNotice error={entry.errorPayload ?? { message: entry.message, additionalDetails: entry.additionalDetails }} canRetry={false} className="py-1" />
  );
}

function renderRowActivityGroup(props: MessageRowProps, fallbackGroupId: string): ReactNode {
  const { item, pausedForApproval } = props;
  return (
    <div className="w-full">
      {/* 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129）及 6072e9be6 恢复（LP-0051 / LP-0617）：
          透传整轮耗时、混合活动条目、折叠/续接标志、deferWorkingBelow、compacting 与 historyLoad 补载回调（桌面与手机共用）。 */}
      <ActivityGroup
        groupId={item.activityGroupId || fallbackGroupId}
        activityKey={item.activityKey || item.activityGroupId || fallbackGroupId}
        steps={item.activitySteps ?? []}
        entries={item.activityEntries}
        running={item.activityRunning === true}
        ownsLiveTail={item.activityOwnsLiveTail ?? true}
        durationMs={item.activityDurationMs ?? null}
        startedAtMs={item.activityStartedAtMs ?? null}
        collapsible={item.activityCollapsible ?? true}
        showSummary={item.activityShowSummary ?? true}
        summaryLabel={item.activitySummaryLabel ?? null}
        workCount={item.activityWorkCount}
        pausedForApproval={pausedForApproval}
        compacting={props.compacting === true}
        deferWorkingBelow={item.activityDeferWorkingBelow === true}
        reserveTrailingWorkSlot={item.activityReserveTrailingWorkSlot === true}
        historyLoad={item.activityHistoryLoad ?? null}
        anyHistoryLoading={props.anyHistoryLoading === true}
        isLoadingOlder={props.isLoadingOlder === true}
        loadingTurnId={props.loadingTurnId ?? ""}
        onLoadTurnHistory={props.onLoadOlderTurnItems}
        onToggleOpen={props.onToggleActivity}
        onToggleDetailOpen={props.onToggleActivityDetail}
        renderExtraEntry={entry => renderActivityExtraEntry(entry, props)}
        onOpenFileLink={props.onOpenFileLink}
        onCopyCode={props.onCopyCode}
        onHydrateToolOutput={props.onHydrateToolOutput}
        onOpenMediaImage={props.onOpenMediaImage}
        onCopyImageStatus={props.onCopyImageStatus}
      />
    </div>
  );
}

export function renderSpecialRoleRow(props: MessageRowProps): ReactNode | null {
  const { item, pane } = props;
  if (item.role === "activity") {
    return renderRowActivityGroup(props, item.id);
  }
  if (item.role === "tool" && item.toolCall) {
    return (
      <div className="w-full py-1.5">
        <ToolCallDetailCard itemId={item.id} toolCall={item.toolCall} onHydrateToolOutput={props.onHydrateToolOutput} />
      </div>
    );
  }
  if ((item.role === "edited_files" || item.kind === "editedFilesSummary") && (item.editedFiles?.length ?? 0) > 0) {
    const cardIdentity = pane.threadId ? `${pane.threadId}:${item.id}` : item.id;
    return (
      <div className="w-full">
        <EditedFilesSummaryCard
          cardKey={cardIdentity}
          files={item.editedFiles!}
          incomplete={item.editedFilesIncomplete === true}
          liveEntering={item.editedFilesLiveEnter === true}
          onOpenDiff={props.onOpenDiff}
          onToggleOpen={props.onToggleActivity}
        />
      </div>
    );
  }
  if (item.role === "turn_plan" && (item.turnPlan?.length ?? 0) > 0) {
    return (
      <div className="w-full">
        <TurnPlanCard
          steps={item.turnPlan!}
          threadId={pane.threadId}
          planKey={item.turnPlanKey || item.turnId || item.id}
          onToggleOpen={props.onToggleActivity}
        />
      </div>
    );
  }
  if (item.role === "subagent" && item.subagent) {
    const resolved = resolveRowSubagentCardState(item.subagent, props);
    return (
      <div className="w-full mb-1">
        <SubagentCard subagent={resolved.subagent} canOpenInSidePanel={resolved.canOpenInSidePanel} onOpenSubagent={props.onOpenSubagent} />
      </div>
    );
  }
  if (item.role === "compaction") {
    // 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133）：压缩事件行统一经 TranscriptEventLine 渲染无外框文字、14px 压缩图标、两侧渐隐横线与右侧 ⓘ 详情气泡；缺省 eventPayload 时回退默认文案“上下文已压缩”。
    // 用户要求（2026-12-24 · 方案二）：外围垂直间距统一由 compaction-row 的 data-compaction-pad-top / bottom 在 workspace-app.css 单源控制，
    // 不修改 TranscriptEventLine 本体（保持非压缩事件行与详情气泡零变化），默认缺省回退 regular(16px)。
    const padTop = props.compactionPadTop ?? "regular";
    const padBottom = props.compactionPadBottom ?? "regular";
    if (item.eventPayload) {
      return (
        <div data-role="compaction-row" data-compaction-pad-top={padTop} data-compaction-pad-bottom={padBottom} className="w-full">
          <TranscriptEventLine id={item.id} event={item.eventPayload} />
        </div>
      );
    }
    return (
      <div data-role="compaction-row" data-compaction-pad-top={padTop} data-compaction-pad-bottom={padBottom} className="w-full">
        <CompactionDivider label={item.compactionLabel || "上下文已压缩"} detail={item.compactionDetail || item.text || undefined} />
      </div>
    );
  }
  if (item.role === "system") {
    // 按 6072e9be6 恢复（LP-0563）：旧位置 assets/harness/features/conversation/history-view.js:895-913；
    // Claude 原生撤回/未回复结束提示与轮次中断“已停止”标记以 <small class="turn-end muted"> 呈现并保留原生中断悬浮说明。
    // 用户要求（v0.1.3 基线 .turn-end { display: block; text-align: right }）：轮次结束/中断“已停止”提示必须与基线一致右对齐显示。
    if (item.turnEndNote) {
      return (
        <div className="w-full py-0.5">
          <small
            data-role="turn-end-note"
            data-native-interruption={item.turnEndNote.nativeInterruptionId || undefined}
            title={item.turnEndNote.nativeInterruptionTitle || undefined}
            className="turn-end muted block text-right text-[length:var(--control-font-size-sm,12px)] text-muted select-text"
          >
            {item.turnEndNote.text}
          </small>
        </div>
      );
    }
    // 用户要求（history-view.js:754,776,904）：压缩记录、目标已完成事件行（方案 A 置于附属卡片之后）与中断“已停止”紧凑时间线行统一经 TranscriptEventLine 渲染
    if (item.eventPayload) {
      return (
        <div className="w-full py-1">
          <TranscriptEventLine id={item.id} event={item.eventPayload} />
        </div>
      );
    }
    return (
      <div className="w-full py-1">
        <TranscriptEventLine id={item.id} label={item.text || "系统提示"} enableTooltip={false} />
      </div>
    );
  }
  if (item.role === "error") {
    // 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:170-217；
    // Reconnecting X/Y 错误条目渲染为中文化重连状态条（纯文本行或可展开链接化详情），不走普通 TurnErrorNotice。
    const reconnecting = item.reconnectingStatus ?? parseReconnectingStatusItem(item.errorMessage ?? item.text, item.errorPayload?.additionalDetails);
    if (reconnecting) {
      return (
        <div className="w-full py-1">
          <ReconnectingStatusNotice itemId={item.id} label={reconnecting.label} detail={reconnecting.detail} />
        </div>
      );
    }
    // 用户要求（history-view.js:797）：报错独立成行展示，位于最终回复之后的 error 项随尾部时间线留在回复正下方独占一行，不并入前置折叠活动。
    // 按 6072e9be6 恢复（LP-0542）：旧位置 assets/harness/features/composer/session-send-controller.js:2291-2326，显式透传 canRetry 避免绕过 codexTurnRetry 严格门控。
    const errorInput = item.errorPayload ?? item.errorMessage ?? item.text ?? "执行出错";
    return (
      <div className="w-full py-1.5">
        <TurnErrorNotice
          error={errorInput}
          backend={pane.backend}
          canRetry={item.errorPayload?.canRetry}
          retrying={props.retryingTurnError}
          collapsedRetryCount={props.collapsedRetryCount}
          onRetry={props.onRetryTurnError ? () => props.onRetryTurnError?.(item) : undefined}
        />
      </div>
    );
  }
  return null;
}

// 按 6072e9be6 恢复（LP-0012、LP-0627、LP-0629）：行内编辑器按需读取单源线程与会话能力，同时允许外部 props 显式覆盖。
function InlineMessageEditorSlot({ props }: { readonly props: MessageRowProps }) {
  const { item, pane, isDesktopClient, isAndroidContainer, editingSubmitting } = props;
  const threadRecord = useThreadLiveStore(state => (pane.threadId ? (state.byThreadId[pane.threadId]?.thread ?? null) : null));
  const threadCaps = threadRecord?.capabilities;
  const sessionCaps = protocolSession?.capabilities as Record<string, boolean | undefined> | undefined;

  const supportsHistoryEdit = props.editingCapabilities?.messageEditHistory ?? threadCaps?.messageEditHistory === true;
  const revertsFiles = props.editingCapabilities?.messageEditRevertsFiles ?? threadCaps?.messageEditRevertsFiles ?? pane.backend === "antigravity";
  const supportsMessageEditModelSettings =
    props.editingCapabilities?.messageEditModelSettings ?? (threadCaps?.messageEditModelSettings === true || sessionCaps?.messageEditModelSettings === true);
  const supportsAgyOnboardingTerminal = props.editingCapabilities?.agyOnboardingTerminal ?? sessionCaps?.agyOnboardingTerminal === true;
  const threadModel = props.threadModelId !== undefined ? props.threadModelId : (threadRecord?.model ?? undefined);
  const threadReasoningEffort = props.threadReasoningEffort !== undefined ? props.threadReasoningEffort : (threadRecord?.reasoningEffort ?? undefined);
  const threadCwd = typeof threadRecord?.cwd === "string" ? threadRecord.cwd : "";
  const effectiveInstanceId =
    typeof threadRecord?.instanceId === "string" && threadRecord.instanceId.trim() ? threadRecord.instanceId : pane.instanceId || null;

  return (
    /* 用户要求已发送消息编辑交互 UI（除按钮外）与 6072e9be6 基线对齐：行内编辑框占满消息列 100% 宽度，不再限宽 85%。 */
    <div className={cn("w-full min-w-0 rounded-[16px]", props.isHighlighted && "user-msg-nav-flash")}>
      <MessageEditInline
        item={item}
        backend={pane.backend}
        threadId={pane.threadId}
        threadCwd={threadCwd}
        instanceId={effectiveInstanceId}
        threadRecord={(threadRecord as Readonly<Record<string, unknown>> | null) ?? null}
        createPromptEditor={props.createPromptEditor}
        slashItems={props.slashItems}
        workspaceFiles={props.workspaceFiles}
        loadingWorkspaceFiles={props.loadingWorkspaceFiles}
        onSearchWorkspaceFiles={props.onSearchWorkspaceFiles}
        sendShortcut={props.sendShortcut}
        submitting={editingSubmitting}
        pending={props.editingPending}
        locked={props.editingLocked}
        unavailable={props.editingUnavailable}
        supportsHistoryEdit={supportsHistoryEdit}
        revertsFiles={revertsFiles}
        supportsMessageEditModelSettings={supportsMessageEditModelSettings}
        selectedModel={props.selectedModelId}
        selectedEffort={props.reasoningEffort}
        threadModel={threadModel}
        threadReasoningEffort={threadReasoningEffort}
        statusMessage={props.editingError ?? ""}
        isErrorStatus={Boolean(props.editingError)}
        progressStage={props.editingProgressStage}
        onboarding={props.editingOnboarding}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        supportsAgyOnboardingTerminal={supportsAgyOnboardingTerminal}
        onSave={props.onSaveMessageEdit!}
        onCancel={props.onCancelMessageEdit!}
        onClearError={props.onClearEditingError}
        onWarmInput={props.onWarmMessageEdit}
        onDraftChange={props.onMessageEditDraftChange}
        onJumpToQuoteSource={props.onJumpToQuoteSource}
        onOpenFileLink={props.onOpenFileLink}
        onNotice={props.onNotice}
        onLaunchOnboardingTerminal={props.onLaunchEditingOnboardingTerminal}
        onCopyOnboardingCommand={props.onCopyEditingOnboardingCommand}
        onSwitchVersion={props.onSwitchMessageEditVersion}
      />
    </div>
  );
}

/**
 * 渲染单条消息内的活动组、用户四层结构（1 媒体 → 2 文件 → 3 引用槽位 → 4 编辑框/正文槽位）、引导指示器、操作栏与整轮末尾编辑文件汇总卡。
 * 用户要求已发送用户消息采用「图片 → 文件 → 引用 → 会话」四层结构：（LP-0621 按 6072e9be6 恢复）
 */
export function MessageRowContentLayers({
  props,
  isUser,
  isPendingSteering,
  userFileCapsules,
  quotesSlot,
  textBubbleSlot,
  onCopyFullText,
  onForkAction,
}: {
  readonly props: MessageRowProps;
  readonly isUser: boolean;
  readonly isPendingSteering: boolean;
  readonly hasCopyableText: boolean;
  readonly canEditThisUserMessage: boolean;
  readonly canForkThisTurn: boolean;
  readonly userFileCapsules: readonly UserFileCapsuleEntry[];
  readonly quotesSlot: ReactNode;
  readonly textBubbleSlot: ReactNode;
  readonly onCopyFullText: () => void;
  readonly onForkAction: () => void;
}) {
  const { item, isLastItem, pane, isRunning, isDesktopClient, isAndroidContainer, isEditing } = props;
  const contextCaps = useContext(MessageActionCapabilitiesContext);
  // 按 6072e9be6 恢复（LP-0412）：旧位置 assets/harness/core/object-capabilities.js:1058-1205；
  // 消除视图层手写 canCopy/canEdit/canFork 双份实现，无外层 Context 时直接委托 resolveConversationMessageActions（describeMessageObject 单一真源）。
  const effectiveActionCaps =
    contextCaps ??
    resolveConversationMessageActions({
      item,
      pane,
      isRunning,
      compacting: Boolean(props.compacting),
      hasPendingRequests: Boolean(props.pausedForApproval),
      editingMessage: isEditing,
      hasEditHandler: Boolean(props.onEditAndResend),
      hasForkHandler: Boolean(props.onForkTurn),
    });
  const hasMediaLayer = isUser && (item.media?.length ?? 0) > 0;
  const missingImagePlaceholders = isUser ? (item.missingImagePlaceholders ?? []) : [];
  const hasMissingImagePlaceholders = missingImagePlaceholders.length > 0;
  const hasFileLayer = isUser && userFileCapsules.length > 0;
  const isInlineEditingUser = Boolean(isUser && isEditing && props.onSaveMessageEdit && props.onCancelMessageEdit);
  // 用户要求（2026-12-22）：导航跳转蓝色发光仅覆盖消息框本身尺寸；仅当用户消息为纯附件/纯引用且无 .user-bubble 时，才将发光收束在紧凑附件容器上（仍不含左侧空白与底部操作栏）。
  const highlightAttachmentFallback =
    isUser &&
    !isInlineEditingUser &&
    props.isHighlighted &&
    !hasVisibleUserMessageBody(item) &&
    (hasMediaLayer || hasMissingImagePlaceholders || hasFileLayer || Boolean(quotesSlot));
  const upperAttachmentLayers = (
    <>
      {/* 第 1 层：图片或视频缩略图（.user-attachments）及缺失本地图片占位；按 v0.1.3 基线还原（UIP-0154）：不传 justify-end 覆盖容器主轴 flow-start，靠右位置由外层 .user-message（items-end）承担 */}
      {hasMediaLayer ? (
        <MessageMediaStrip
          media={item.media!}
          threadId={props.pane.threadId}
          clientMessageId={item.clientUserMessageId ?? item.clientId ?? null}
          onOpenImage={props.onOpenMediaImage}
          onOpenVideo={props.onOpenMediaVideo}
          retryOwnerKey={props.retryOwnerKey}
          mediaReadVersion={props.mediaReadVersion}
          onRetryMedia={props.onRetryMedia ? asset => props.onRetryMedia!(asset, item) : undefined}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
        />
      ) : null}
      {hasMissingImagePlaceholders ? (
        <div
          data-role="user-missing-image-placeholders"
          className="user-attachments flex min-w-0 max-w-full flex-nowrap items-center justify-start gap-2 overflow-x-auto overflow-y-hidden [scrollbar-width:thin]"
        >
          {missingImagePlaceholders.map(placeholder => (
            <span
              key={placeholder.id}
              data-role="attachment-placeholder"
              className="attachment-placeholder inline-flex items-center rounded-[8px] border border-dashed border-line bg-side px-2.5 py-1.5 text-[0.85714rem] text-muted select-text"
            >
              {placeholder.label}
            </span>
          ))}
        </div>
      ) : null}

      {/* 第 2 层：文件/文件夹胶囊（.user-file-attachments，与第 1 层物理分离） */}
      {hasFileLayer ? <UserFileAttachmentsStrip files={userFileCapsules} onOpenFileLink={props.onOpenFileLink} /> : null}

      {/* 第 3 层：静态引用胶囊条（.message-quotes-bar，编辑态隐藏） */}
      {quotesSlot}
    </>
  );

  return (
    <>
      {(item.activityEntries && item.activityEntries.length > 0) || (item.activitySteps && item.activitySteps.length > 0)
        ? renderRowActivityGroup(props, `${item.id}:activity`)
        : null}

      {highlightAttachmentFallback ? (
        <div data-role="user-attachment-highlight-box" className="user-msg-nav-flash flex w-fit max-w-full flex-col items-end gap-2 rounded-[12px]">
          {upperAttachmentLayers}
        </div>
      ) : (
        upperAttachmentLayers
      )}

      {/* 第 4 层：正文气泡或原地行内编辑器 */}
      {isInlineEditingUser ? <InlineMessageEditorSlot props={props} /> : textBubbleSlot}

      {/* 用户要求（history-view.js:586,938-949）：Antigravity 运行中引导双层模型，待落盘引导气泡复用标准用户气泡（无徽章无脉冲），
          进行中指示器移至气泡下方承接，压缩锁定或审批/提问等待时抑制渲染。（LP-0051 按 6072e9be6 恢复） */}
      {isPendingSteering && isLastItem && isRunning && !props.pausedForApproval && !props.compacting ? (
        <div
          data-role="pending-steering-indicator"
          role="status"
          className="mt-1 flex w-full items-center gap-1.5 text-[length:var(--control-font-size-sm,12px)] text-muted select-none"
        >
          <Spinner size={13} data-icon="sessionActive" />
          <span>正在思考…</span>
        </div>
      ) : null}

      {/* 按 v0.1.3 基线还原（UIP-0128 / message-actions.js:49）与 6072e9be6 恢复（LP-0632 / history-view.js:663）：
          活动组内中间过程说明（commentary）与 Claude/Antigravity dynamicToolCall 提问回答气泡不渲染底部操作栏（桌面与手机共用）。 */}
      {!isEditing &&
      !(!isUser && item.isCommentary === true) &&
      !(isUser && (item.questionReplySource === "claude" || item.questionReplySource === "antigravity")) ? (
        <MessageActionBar
          item={item}
          isUser={isUser}
          canCopy={effectiveActionCaps.canCopy}
          canEdit={effectiveActionCaps.canEdit}
          canFork={effectiveActionCaps.forkVisible}
          forkDisabled={effectiveActionCaps.forkDisabled}
          forkDisabledReason={effectiveActionCaps.forkDisabledReason}
          onCopy={onCopyFullText}
          onEdit={props.onEditAndResend ? () => props.onEditAndResend?.(item) : undefined}
          onFork={onForkAction}
        />
      ) : null}

      {item.editedFiles && item.editedFiles.length > 0 ? (
        <div className="mt-1 w-full">
          <EditedFilesSummaryCard
            cardKey={pane.threadId ? `${pane.threadId}:${item.id}:edited` : `${item.id}:edited`}
            files={item.editedFiles}
            incomplete={item.editedFilesIncomplete === true}
            liveEntering={item.editedFilesLiveEnter === true}
            onOpenDiff={props.onOpenDiff}
          />
        </div>
      ) : null}
    </>
  );
}
