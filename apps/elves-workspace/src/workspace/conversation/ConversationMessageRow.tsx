import { Icon, Spinner, cn } from "@elves/ui";
import type { ReactNode } from "react";
import {
  MarkdownView,
  type MarkdownViewProps,
  type MediaPreviewTarget,
  type MermaidBlockRenderProps,
  type RemoteImageAssetLike,
  type RemoteVideoAssetLike,
} from "../../engines/markdown";
import type { ActivityExtraBodyEntry } from "../workspaceViewProjectors";
import { ActivityGroup } from "./ActivityGroup";
import type { ConversationPaneIdentity, TopQuoteCard, TranscriptItem, TranscriptMediaAsset } from "./conversationModel";
import type { ConversationPaneProps, MessageQuoteSelectionPayload, VideoPreviewTarget } from "./conversationPaneTypes";
import type { useConversationPaneInteractions } from "./ConversationPaneHelpers";
import { MessageMediaStrip } from "./MediaLightbox";
import { MessageEditInline, type MessageEditSavePayload } from "./MessageEditInline";
import { CompactionDivider, EditedFilesSummaryCard, SubagentCard, ToolCallDetailCard, TurnErrorNotice } from "./MessageItemViews";
import { TranscriptEventLine } from "./TranscriptEventLine";
import { TurnPlanCard } from "./TurnPlanCard";
import { type ExtendedTranscriptItem, MessageActionBar, UserFileAttachmentsStrip, type UserFileCapsuleEntry } from "./UserMessageLayers";

export interface MessageRowProps {
  readonly item: ExtendedTranscriptItem;
  readonly isLastItem: boolean;
  readonly pane: ConversationPaneIdentity;
  readonly isRunning: boolean;
  readonly pausedForApproval: boolean;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly isHighlighted: boolean;
  readonly isEditing: boolean;
  readonly editingSubmitting: boolean;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly retryingTurnError: boolean;
  readonly collapsedRetryCount: number;
  readonly onToggleActivity: () => void;
  readonly onCopyMessageText?: (text: string, item: TranscriptItem) => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onEditAndResend?: (item: TranscriptItem) => void;
  readonly onSaveMessageEdit?: (payload: MessageEditSavePayload) => void;
  readonly onCancelMessageEdit?: () => void;
  readonly onSwitchMessageEditVersion?: (item: TranscriptItem, versionIndex: number) => void;
  readonly onForkTurn?: (turnId: string, item: TranscriptItem) => void;
  readonly onHydrateToolOutput?: (itemId: string) => void | Promise<void>;
  readonly onOpenDiff?: (path: string) => void;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly onRetryTurnError?: (item: TranscriptItem) => void;
  readonly onOpenMediaImage: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onOpenMediaVideo: (asset: TranscriptMediaAsset) => void;
  readonly onPreviewMarkdownMedia: (target: MediaPreviewTarget) => void;
  readonly onPreviewVideo: (target: VideoPreviewTarget) => void;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset, item?: TranscriptItem) => void;
  readonly onCopyImageStatus?: MarkdownViewProps["onCopyImageStatus"];
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onOpenBrowser?: MarkdownViewProps["onOpenBrowser"];
  readonly getFileMenuOptions?: MarkdownViewProps["getFileMenuOptions"];
  readonly openFileContextMenu?: MarkdownViewProps["openFileContextMenu"];
  readonly prefetchFileContextMenu?: MarkdownViewProps["prefetchFileContextMenu"];
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
}

function renderActivityExtraEntry(entry: ActivityExtraBodyEntry, props: MessageRowProps): ReactNode {
  if (entry.kind === "commentary") {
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
            text={entry.text}
            streaming={entry.streaming === true}
            remoteImages={entry.remoteImages as readonly RemoteImageAssetLike[] | undefined}
            remoteVideos={entry.remoteVideos as readonly RemoteVideoAssetLike[] | undefined}
            onPreviewMedia={props.onPreviewMarkdownMedia}
            onCopyImageStatus={props.onCopyImageStatus}
            onOpenFileLink={props.onOpenFileLink}
            onOpenBrowser={props.onOpenBrowser}
            getFileMenuOptions={props.getFileMenuOptions}
            openFileContextMenu={props.openFileContextMenu}
            prefetchFileContextMenu={props.prefetchFileContextMenu}
            onCopyCode={props.onCopyCode}
            renderMermaidBlock={props.renderMermaidBlock}
            onMermaidModeToggle={props.onToggleActivity}
          />
        </div>
      </article>
    );
  }
  if (entry.kind === "subagent") {
    return (
      <SubagentCard
        subagent={entry.subagent}
        canOpenInSidePanel={props.pane.paneKind === "main"}
        onOpenSubagent={props.onOpenSubagent}
        // 按 v0.1.3 基线还原（UIP-0129 / style.css:2594）：活动组内子智能体卡片保持 4px 底边距并承接主面板点击打开。
        className="mb-1"
      />
    );
  }
  return <TurnErrorNotice error={{ message: entry.message, additionalDetails: entry.additionalDetails }} canRetry={false} className="py-1" />;
}

function renderRowActivityGroup(props: MessageRowProps, fallbackGroupId: string): ReactNode {
  const { item, pausedForApproval } = props;
  return (
    <div className="w-full">
      {/* 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129）：透传整轮耗时、混合活动条目、折叠/续接标志与活动组内非步骤条目渲染器（桌面与手机共用）。 */}
      <ActivityGroup
        groupId={item.activityGroupId || fallbackGroupId}
        steps={item.activitySteps ?? []}
        entries={item.activityEntries}
        running={item.activityRunning === true}
        durationMs={item.activityDurationMs ?? null}
        startedAtMs={item.activityStartedAtMs ?? null}
        collapsible={item.activityCollapsible ?? true}
        showSummary={item.activityShowSummary ?? true}
        summaryLabel={item.activitySummaryLabel ?? null}
        workCount={item.activityWorkCount}
        pausedForApproval={pausedForApproval}
        onToggleOpen={props.onToggleActivity}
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
    return (
      <div className="w-full">
        <EditedFilesSummaryCard
          files={item.editedFiles!}
          incomplete={item.editedFilesIncomplete === true}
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
    return (
      <div className="w-full mb-1">
        <SubagentCard subagent={item.subagent} canOpenInSidePanel={pane.paneKind === "main"} onOpenSubagent={props.onOpenSubagent} />
      </div>
    );
  }
  if (item.role === "compaction") {
    // 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133）：压缩事件行统一经 TranscriptEventLine 渲染无外框文字、14px 压缩图标、两侧渐隐横线与右侧 ⓘ 详情气泡；缺省 eventPayload 时回退默认文案“上下文已压缩”。
    if (item.eventPayload) {
      return (
        <div className="w-full py-1">
          <TranscriptEventLine id={item.id} event={item.eventPayload} />
        </div>
      );
    }
    return (
      <div className="w-full py-1">
        <CompactionDivider label={item.compactionLabel || "上下文已压缩"} detail={item.compactionDetail || item.text || undefined} />
      </div>
    );
  }
  if (item.role === "system") {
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
    // 用户要求（history-view.js:797）：报错独立成行展示，位于最终回复之后的 error 项随尾部时间线留在回复正下方独占一行，不并入前置折叠活动。
    const errorInput = item.errorPayload ?? item.errorMessage ?? item.text ?? "执行出错";
    return (
      <div className="w-full py-1.5">
        <TurnErrorNotice
          error={errorInput}
          backend={pane.backend}
          retrying={props.retryingTurnError}
          collapsedRetryCount={props.collapsedRetryCount}
          onRetry={props.onRetryTurnError ? () => props.onRetryTurnError?.(item) : undefined}
        />
      </div>
    );
  }
  return null;
}

export function MessageVersionPager({
  item,
  onSwitchMessageEditVersion,
}: {
  readonly item: TranscriptItem;
  readonly onSwitchMessageEditVersion?: (item: TranscriptItem, versionIndex: number) => void;
}) {
  const versions = item.editVersions ?? [];
  if (versions.length <= 1 || !onSwitchMessageEditVersion) return null;
  const activeVersionIdx = item.activeVersionIndex ?? Math.max(0, versions.length - 1);

  return (
    <div
      data-role="message-version-pager"
      className="mt-1.5 flex items-center justify-end gap-1 text-[length:var(--menu-description-font-size,11px)] text-muted select-none"
    >
      <button
        type="button"
        aria-label="上一历史版本"
        disabled={activeVersionIdx <= 0}
        onClick={() => onSwitchMessageEditVersion(item, activeVersionIdx - 1)}
        className="elves-focus-ring inline-grid h-5 w-5 cursor-pointer place-items-center rounded border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
      >
        <Icon name="chevronLeft" size={11} />
      </button>
      <span className="tabular-nums">
        {activeVersionIdx + 1}/{versions.length}
      </span>
      <button
        type="button"
        aria-label="下一历史版本"
        disabled={activeVersionIdx >= versions.length - 1}
        onClick={() => onSwitchMessageEditVersion(item, activeVersionIdx + 1)}
        className="elves-focus-ring inline-grid h-5 w-5 cursor-pointer place-items-center rounded border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
      >
        <Icon name="chevronRight" size={11} />
      </button>
    </div>
  );
}

export function UserInlineSkillsStrip({
  item,
  onOpenFileLink,
}: {
  readonly item: ExtendedTranscriptItem;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
}) {
  if (!item.skills || item.skills.length === 0) return null;
  return (
    <div className="mb-1 flex flex-wrap items-center gap-1.5">
      {item.skills.map(skill => (
        <button
          key={`${skill.name}:${skill.path}`}
          type="button"
          disabled={!skill.path || !onOpenFileLink}
          onClick={() => {
            if (skill.path) onOpenFileLink?.(skill.path);
          }}
          className={cn(
            "inline-skill border-0 bg-transparent p-0 text-[length:var(--font-size,14px)] font-medium text-accent-text",
            skill.path && onOpenFileLink ? "cursor-pointer hover:underline decoration-dashed" : "cursor-default",
          )}
        >
          {skill.displayName || skill.name}
        </button>
      ))}
    </div>
  );
}

export function QuestionRepliesContent({
  questionReplies,
}: {
  readonly questionReplies: ReadonlyArray<{ readonly question: string; readonly answer: string }>;
}) {
  if (questionReplies.length === 0) return null;
  return (
    <div data-role="question-reply-bubble" className="flex flex-col gap-1.5">
      {questionReplies.map((qr, idx) => (
        <div key={idx} className="flex flex-col gap-0.5">
          <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">{qr.question}</span>
          <span className="font-medium text-fg">{qr.answer.trim() || "未回答"}</span>
        </div>
      ))}
    </div>
  );
}

/** 渲染单条消息内的活动组、用户四层结构（1 媒体 → 2 文件 → 3 引用槽位 → 4 编辑框/正文槽位）、引导指示器、操作栏与整轮末尾编辑文件汇总卡。 */
export function MessageRowContentLayers({
  props,
  isUser,
  isPendingSteering,
  hasCopyableText,
  canEditThisUserMessage,
  canForkThisTurn,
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
  const { item, isLastItem, pane, isRunning, isDesktopClient, isAndroidContainer, isEditing, editingSubmitting } = props;
  const hasMediaLayer = isUser && (item.media?.length ?? 0) > 0;
  const hasFileLayer = isUser && userFileCapsules.length > 0;

  return (
    <>
      {(item.activityEntries && item.activityEntries.length > 0) || (item.activitySteps && item.activitySteps.length > 0)
        ? renderRowActivityGroup(props, `${item.id}:activity`)
        : null}

      {/* 第 1 层：图片或视频缩略图（.user-attachments）；按 v0.1.3 基线还原（UIP-0154）：不传 justify-end 覆盖容器主轴 flow-start，靠右位置由外层 .user-message（items-end）承担 */}
      {hasMediaLayer ? (
        <MessageMediaStrip
          media={item.media!}
          onOpenImage={props.onOpenMediaImage}
          onOpenVideo={props.onOpenMediaVideo}
          onRetryMedia={props.onRetryMedia ? asset => props.onRetryMedia?.(asset, item) : undefined}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
        />
      ) : null}

      {/* 第 2 层：文件/文件夹胶囊（.user-file-attachments，与第 1 层物理分离） */}
      {hasFileLayer ? <UserFileAttachmentsStrip files={userFileCapsules} onOpenFileLink={props.onOpenFileLink} /> : null}

      {/* 第 3 层：静态引用胶囊条（.message-quotes-bar，编辑态隐藏） */}
      {quotesSlot}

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
        textBubbleSlot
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

      {/* 按 v0.1.3 基线还原（UIP-0128 / message-actions.js:49）：活动组内中间过程说明（commentary）不渲染底部操作栏（桌面与手机共用）。 */}
      {!isEditing && !(!isUser && item.isCommentary === true) ? (
        <MessageActionBar
          item={item}
          isUser={isUser}
          canCopy={hasCopyableText && (isUser || !item.streaming)}
          canEdit={Boolean(canEditThisUserMessage && props.onEditAndResend)}
          canFork={canForkThisTurn}
          onCopy={onCopyFullText}
          onEdit={props.onEditAndResend ? () => props.onEditAndResend?.(item) : undefined}
          onFork={onForkAction}
        />
      ) : null}

      {item.editedFiles && item.editedFiles.length > 0 ? (
        <div className="mt-1 w-full">
          <EditedFilesSummaryCard files={item.editedFiles} incomplete={item.editedFilesIncomplete === true} onOpenDiff={props.onOpenDiff} />
        </div>
      ) : null}
    </>
  );
}

/** 将会话面板与交互回调统一装配为单条 MessageRowProps，避免在主面板逐字段重复透传。 */
export function buildMessageRowProps({
  props,
  item,
  isLastItem,
  isRunning,
  hasActiveDock,
  collapsedRetryCount,
  interactions,
  onToggleActivity,
}: {
  readonly props: ConversationPaneProps;
  readonly item: TranscriptItem;
  readonly isLastItem: boolean;
  readonly isRunning: boolean;
  readonly hasActiveDock: boolean;
  readonly collapsedRetryCount: number;
  readonly interactions: ReturnType<typeof useConversationPaneInteractions>;
  readonly onToggleActivity: () => void;
}): MessageRowProps {
  return {
    item: item as ExtendedTranscriptItem,
    isLastItem,
    pane: props.pane,
    isRunning,
    pausedForApproval: hasActiveDock,
    isDesktopClient: props.isDesktopClient === true,
    isAndroidContainer: props.isAndroidContainer === true,
    isHighlighted: interactions.highlightedMessageId === item.id,
    isEditing: props.editingMessageId === item.id,
    editingSubmitting: Boolean(props.editingSubmitting),
    sendShortcut: props.sendShortcut ?? "ctrl_enter",
    retryingTurnError: props.retryingTurnErrorId === item.id,
    collapsedRetryCount,
    onToggleActivity,
    onCopyMessageText: props.onCopyMessageText,
    onQuoteMessage: props.onQuoteMessage,
    onJumpToQuoteSource: interactions.handleJumpToQuoteSource,
    onEditAndResend: props.onEditAndResend,
    onSaveMessageEdit: props.onSaveMessageEdit,
    onCancelMessageEdit: props.onCancelMessageEdit,
    onSwitchMessageEditVersion: props.onSwitchMessageEditVersion,
    onForkTurn: props.onForkTurn,
    onHydrateToolOutput: props.onHydrateToolOutput,
    onOpenDiff: props.onOpenDiff,
    onOpenSubagent: props.onOpenSubagent,
    onRetryTurnError: props.onRetryTurnError,
    onOpenMediaImage: interactions.handleOpenMediaImage,
    onOpenMediaVideo: interactions.handleOpenMediaVideo,
    onPreviewMarkdownMedia: interactions.handlePreviewMarkdownMedia,
    onPreviewVideo: interactions.handlePreviewVideo,
    onRetryMedia: props.onRetryMedia,
    onCopyImageStatus: props.onCopyImageStatus,
    onOpenFileLink: props.onOpenFileLink,
    onOpenBrowser: props.onOpenBrowser,
    getFileMenuOptions: props.getFileMenuOptions,
    openFileContextMenu: props.openFileContextMenu,
    prefetchFileContextMenu: props.prefetchFileContextMenu,
    onCopyCode: props.onCopyCode,
    renderMermaidBlock: props.renderMermaidBlock,
  };
}
