import { Icon, cn } from "@elves/ui";
import type { ReactNode } from "react";
import type { MermaidBlockRenderProps } from "../../engines/markdown";
import { ActivityGroup } from "./ActivityGroup";
import type { ConversationPaneIdentity, TopQuoteCard, TranscriptItem, TranscriptMediaAsset } from "./conversationModel";
import type { MessageQuoteSelectionPayload } from "./conversationPaneTypes";
import type { MessageEditSavePayload } from "./MessageEditInline";
import { CompactionDivider, EditedFilesSummaryCard, SubagentCard, ToolCallDetailCard, TurnErrorNotice } from "./MessageItemViews";
import { TranscriptEventLine } from "./TranscriptEventLine";
import type { ExtendedTranscriptItem } from "./UserMessageLayers";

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
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
}

export function renderSpecialRoleRow(props: MessageRowProps): ReactNode | null {
  const { item, pane, pausedForApproval } = props;
  if (item.role === "activity") {
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1.5">
        <ActivityGroup
          groupId={item.activityGroupId || item.id}
          steps={item.activitySteps ?? []}
          running={item.activityRunning === true}
          durationMs={item.activityDurationMs ?? null}
          pausedForApproval={pausedForApproval}
          onToggleOpen={props.onToggleActivity}
          onOpenFileLink={props.onOpenFileLink}
          onCopyCode={props.onCopyCode}
          onHydrateToolOutput={props.onHydrateToolOutput}
        />
      </div>
    );
  }
  if (item.role === "tool" && item.toolCall) {
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1.5">
        <ToolCallDetailCard itemId={item.id} toolCall={item.toolCall} onHydrateToolOutput={props.onHydrateToolOutput} />
      </div>
    );
  }
  if (item.role === "edited_files" && (item.editedFiles?.length ?? 0) > 0) {
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1.5">
        <EditedFilesSummaryCard files={item.editedFiles!} incomplete={item.editedFilesIncomplete === true} onOpenDiff={props.onOpenDiff} />
      </div>
    );
  }
  if (item.role === "subagent" && item.subagent) {
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1.5">
        <SubagentCard subagent={item.subagent} canOpenInSidePanel={pane.paneKind === "main"} onOpenSubagent={props.onOpenSubagent} />
      </div>
    );
  }
  if (item.role === "compaction") {
    if (item.eventPayload) {
      return (
        <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1">
          <TranscriptEventLine id={item.id} event={item.eventPayload} />
        </div>
      );
    }
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1">
        <CompactionDivider label={item.compactionLabel || "已压缩上下文"} detail={item.compactionDetail || item.text || undefined} />
      </div>
    );
  }
  if (item.role === "system") {
    // 用户要求（history-view.js:754,776,904）：压缩记录、目标已完成事件行（方案 A 置于附属卡片之后）与中断“已停止”紧凑时间线行统一经 TranscriptEventLine 渲染
    if (item.eventPayload) {
      return (
        <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1">
          <TranscriptEventLine id={item.id} event={item.eventPayload} />
        </div>
      );
    }
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1">
        <TranscriptEventLine id={item.id} label={item.text || "系统提示"} enableTooltip={false} />
      </div>
    );
  }
  if (item.role === "error") {
    // 用户要求（history-view.js:797）：报错独立成行展示，位于最终回复之后的 error 项随尾部时间线留在回复正下方独占一行，不并入前置折叠活动。
    const errorInput = item.errorPayload ?? item.errorMessage ?? item.text ?? "执行出错";
    return (
      <div className="mx-auto w-full max-w-[var(--conversation-width,950px)] px-4 py-1.5">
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
