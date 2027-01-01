import { Icon, cn } from "@elves/ui";
import type { ClipboardHtml } from "@elves/ui/lib/clipboard";
import type { ReactNode } from "react";
import type { MarkdownViewProps, MediaPreviewTarget, MermaidBlockRenderProps } from "../../engines/markdown";
import { session as protocolSession } from "../../protocol/core/state";
import type { MessageEditCapabilities, MessageEditOnboardingState } from "../../protocol/messages/message-edit";
import { useThreadLiveStore } from "../../stores/threadLiveStore";
import { type ParsedQuestionReplyEntries, parseQuestionReplyEntries } from "../workspaceViewProjectors";
import { type QuestionOptionDisplay, QuestionRecBadge } from "./ConversationDockStage";
import type { useConversationPaneInteractions } from "./ConversationPaneHelpers";
import {
  type ConversationPaneIdentity,
  type TopQuoteCard,
  type TranscriptItem,
  type TranscriptMediaAsset,
  type TranscriptSubagentInfo,
  resolveMainSubagentsEnabled,
} from "./conversationModel";
import type { ConversationPaneProps, MessageQuoteSelectionPayload, VideoPreviewTarget } from "./conversationPaneTypes";
import type { MediaRetryResult } from "./MediaLightbox";
import type { SlashAutocompleteItem, WorkspaceFileCandidate } from "./composerAutocompleteModel";
import type { MessageEditDraftChangePayload, MessageEditSavePayload } from "./MessageEditInline";
import type { PromptEditorBridge } from "./promptComposerTypes";
import type { ExtendedTranscriptItem, QuestionReplyEntry } from "./UserMessageLayers";

export type CompactionEdgePadKind = "none" | "action-bar" | "load-button" | "regular" | "error";

export interface MessageRowProps {
  readonly item: ExtendedTranscriptItem;
  readonly isLastItem: boolean;
  /** 阶段 1 返工（E16/F2/F3）：该条目在会话前台就绪后新到达时为 true，允许首批字平滑出字与 0.35s 渐显；挂载/切回时已存在的旧条目为 false。 */
  readonly allowInitialStreamFade?: boolean;
  /** 所属会话槽位是否处于前台可见（由 TranscriptSlotStage 统一透传，避免每条历史消息各自订阅全局 sessionStore）。 */
  readonly paneActive?: boolean;
  /** 所属轮次是否为失败/中断/取消终态（由 TranscriptSlotStage 从 liveSlice O(1) 透传，避免每条消息各自订阅 threadLiveStore）。 */
  readonly isImmediateFinish?: boolean;
  readonly pane: ConversationPaneIdentity;
  readonly isRunning: boolean;
  readonly busy?: boolean;
  readonly stopping?: boolean;
  readonly pending?: boolean;
  readonly pausedForApproval: boolean;
  readonly compacting?: boolean;
  readonly compactionPadTop?: CompactionEdgePadKind | null;
  readonly compactionPadBottom?: CompactionEdgePadKind | null;
  readonly hasAnyEditingMessage?: boolean;
  readonly editingQueuedMessage?: boolean;
  readonly isLastUserMessage?: boolean;
  readonly isLastVisibleTurn?: boolean;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly forkHistorySupported?: boolean;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onLoadOlderTurnItems?: (turnId: string, cursor: string) => void | Promise<void>;
  readonly anyHistoryLoading?: boolean;
  readonly isLoadingOlder?: boolean;
  readonly loadingTurnId?: string;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly isHighlighted: boolean;
  readonly isEditing: boolean;
  readonly editingSubmitting: boolean;
  readonly selectedModelId?: string;
  readonly reasoningEffort?: string;
  readonly threadModelId?: string | null;
  readonly threadReasoningEffort?: string | null;
  readonly editingCapabilities?: MessageEditCapabilities | null;
  readonly editingLocked?: boolean;
  readonly editingPending?: boolean;
  readonly editingUnavailable?: boolean;
  readonly editingError?: string | null;
  readonly editingProgressStage?: string | null;
  readonly editingOnboarding?: MessageEditOnboardingState | null;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly retryingTurnError: boolean;
  readonly collapsedRetryCount: number;
  readonly onToggleActivity: (source?: "outer-group" | "inline-toggle", nextOpen?: boolean) => void;
  readonly onToggleActivityDetail?: () => void;
  readonly onCopyMessageText?: (text: string, item: TranscriptItem, richHtml?: ClipboardHtml) => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onEditAndResend?: (item: TranscriptItem) => void;
  readonly onSaveMessageEdit?: (payload: MessageEditSavePayload) => void;
  readonly onCancelMessageEdit?: () => void;
  readonly onClearEditingError?: () => void;
  readonly onWarmMessageEdit?: (text: string) => void;
  readonly onMessageEditDraftChange?: (draft: MessageEditDraftChangePayload) => void;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly slashItems?: readonly SlashAutocompleteItem[];
  readonly workspaceFiles?: readonly WorkspaceFileCandidate[];
  readonly loadingWorkspaceFiles?: boolean;
  readonly onSearchWorkspaceFiles?: (query: string) => void;
  readonly onLaunchEditingOnboardingTerminal?: () => void | Promise<void>;
  readonly onCopyEditingOnboardingCommand?: (command: string) => boolean | Promise<boolean>;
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
  readonly retryOwnerKey?: string;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset, item?: TranscriptItem) => void | MediaRetryResult | Promise<MediaRetryResult>;
  // 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:232-237；透传服务端历史刷新推进的 mediaReadVersion
  readonly mediaReadVersion?: number;
  readonly onCopyImageStatus?: MarkdownViewProps["onCopyImageStatus"];
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onOpenBrowser?: MarkdownViewProps["onOpenBrowser"];
  readonly getFileMenuOptions?: MarkdownViewProps["getFileMenuOptions"];
  readonly openFileContextMenu?: MarkdownViewProps["openFileContextMenu"];
  readonly prefetchFileContextMenu?: MarkdownViewProps["prefetchFileContextMenu"];
  readonly verifyImplicitFileRefs?: MarkdownViewProps["verifyImplicitFileRefs"];
  readonly resolveImplicitFileRef?: MarkdownViewProps["resolveImplicitFileRef"];
  readonly probeImplicitFileRefs?: MarkdownViewProps["probeImplicitFileRefs"];
  readonly implicitFileRefOwnerKey?: MarkdownViewProps["implicitFileRefOwnerKey"];
  readonly implicitFileRefCacheKey?: MarkdownViewProps["implicitFileRefCacheKey"];
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
}

// 用户要求主会话正文的子智能体卡片保持可点击进入对应子智能体页面；
// 同文档侧边/子智能体面板（ctx.mode !== "main"）与关联会话整页（relatedSessionView）内禁止嵌套再打开，
// 且非主面板本身不可点击，不跨面板读取主会话 subagentsEnabled()，避免切回主会话 rebind 暂态误置灰残留。（LP-0634 按 6072e9be6 恢复）
export function resolveSubagentCardState({
  subagent,
  pane,
  threadCapabilities,
  threadRecord,
  sessionCapabilities,
}: {
  readonly subagent: TranscriptSubagentInfo;
  readonly pane: ConversationPaneIdentity;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly threadRecord?: Readonly<Record<string, unknown>> | null;
  readonly sessionCapabilities?: Readonly<Record<string, unknown>> | null;
}): { readonly canOpenInSidePanel: boolean; readonly subagent: TranscriptSubagentInfo } {
  const isMainPane = pane.paneKind === "main";
  const viewKind = typeof threadRecord?.viewKind === "string" ? threadRecord.viewKind : "";
  const isRelatedSessionView = viewKind === "subagent" || viewKind === "side";
  const canOpenInSidePanel = isMainPane && !isRelatedSessionView;
  if (!canOpenInSidePanel) {
    return {
      canOpenInSidePanel: false,
      subagent: subagent.disabled ? { ...subagent, disabled: false } : subagent,
    };
  }
  if (typeof subagent.disabled === "boolean") {
    return { canOpenInSidePanel: true, subagent };
  }
  const threadCaps =
    threadCapabilities ??
    (threadRecord?.capabilities && typeof threadRecord.capabilities === "object"
      ? (threadRecord.capabilities as Readonly<Record<string, boolean | undefined>>)
      : null);
  const hasCapabilitySource =
    pane.backend === "claude" || pane.backend === "antigravity"
      ? Boolean(threadCaps || threadRecord)
      : Boolean(sessionCapabilities && Object.keys(sessionCapabilities).length > 0);
  if (!hasCapabilitySource) {
    return { canOpenInSidePanel: true, subagent };
  }
  const syntheticThread = threadRecord ?? (pane.threadId && threadCaps ? { id: pane.threadId, capabilities: threadCaps } : null);
  const enabled = resolveMainSubagentsEnabled({
    creating: false,
    selectedThreadId: pane.threadId,
    backend: pane.backend,
    thread: syntheticThread,
    sessionCapabilities,
  });
  return {
    canOpenInSidePanel: true,
    subagent: enabled ? subagent : { ...subagent, disabled: true },
  };
}

export function resolveRowSubagentCardState(subagent: TranscriptSubagentInfo, props: MessageRowProps) {
  const threadRecord = props.pane.threadId ? (useThreadLiveStore.getState().byThreadId[props.pane.threadId]?.thread ?? null) : null;
  const sessionCaps = (protocolSession?.capabilities as Readonly<Record<string, unknown>> | null | undefined) ?? null;
  return resolveSubagentCardState({
    subagent,
    pane: props.pane,
    threadCapabilities: props.threadCapabilities,
    threadRecord: (threadRecord as Readonly<Record<string, unknown>> | null) ?? null,
    sessionCapabilities: sessionCaps,
  });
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

// 按 6072e9be6 恢复（LP-0216）：旧位置 assets/harness/features/messages/media.js & 16-ws-binary-media-collapsed.case.mjs:2123-2125；
// 正文 Skill 胶囊不设重复原生 title，写入 data-skill-path 与 aria-label="Skill：<name>"。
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
      {item.skills.map(skill => {
        const label = skill.displayName || skill.name;
        const unresolved = !skill.path;
        return (
          <button
            key={`${skill.name}:${skill.path}`}
            type="button"
            data-skill-path={skill.path || undefined}
            data-skill-unresolved={unresolved ? "true" : undefined}
            aria-label={`Skill：${label}`}
            disabled={unresolved || !onOpenFileLink}
            onClick={() => {
              if (skill.path) onOpenFileLink?.(skill.path);
            }}
            className={cn(
              "inline-skill message-skill elves-focus-ring border-0 bg-transparent p-0 text-[length:var(--font-size,14px)] font-medium",
              // 用户要求（2026-12-22）：已发送消息中的 Skill 芯片去除 hover 下划线高亮，仅保留手型光标与同款双层技能卡图标。
              skill.path && onOpenFileLink ? "cursor-pointer" : "cursor-default",
            )}
          >
            <span className="inline-skill-icon" aria-hidden="true">
              <Icon name="skillCard" size={14} />
            </span>
            <span className="inline-skill-name">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

export { parseQuestionReplyEntries, type ParsedQuestionReplyEntries };

function QuestionReplyEntryOptionLabel({ entry }: { readonly entry: QuestionOptionDisplay }) {
  const badge = entry.recommended ? <QuestionRecBadge position={entry.recommendedPosition === "prefix" ? "prefix" : "suffix"} /> : null;
  return (
    <>
      {entry.recommendedPosition === "prefix" ? badge : null}
      <span className="question-option-label-text break-words">{entry.label}</span>
      {entry.recommendedPosition === "suffix" ? badge : null}
    </>
  );
}

// 用户确认三实例问答气泡统一采用方案 A：卡片同源推荐徽标并跟随原文位置（prefix/suffix），
// header 独立为轻标签、“ — ”拆为次级说明、多题使用轻分隔线且题干自然折行；不设置冗余原生 title。（LP-0240 按 6072e9be6 恢复）
export function QuestionRepliesContent({ questionReplies }: { readonly questionReplies: readonly QuestionReplyEntry[] }) {
  if (questionReplies.length === 0) return null;
  return (
    <div data-role="question-reply-bubble" className="flex min-w-0 flex-col">
      {questionReplies.map((qr, idx) => {
        const questionText = String(qr.question ?? "").trim();
        const headerText = typeof qr.header === "string" ? qr.header.trim() : "";
        const parsed = parseQuestionReplyEntries(qr);
        const showMultiDots = parsed.entries.length > 1;
        return (
          <div
            key={idx}
            className={cn(
              "user-question-reply min-w-0 whitespace-normal",
              idx > 0 && "mt-[11px] border-t border-[color-mix(in_srgb,currentColor_10%,transparent)] pt-[11px]",
            )}
          >
            <strong className="user-reply-question mb-[3px] block text-[0.93em] font-normal leading-[1.5] text-[color-mix(in_srgb,currentColor_72%,transparent)] whitespace-pre-wrap [overflow-wrap:anywhere]">
              {headerText && headerText !== questionText ? (
                <>
                  <span className="user-reply-header-tag mr-[6px] inline-flex h-[19px] max-w-full items-center overflow-hidden text-ellipsis whitespace-nowrap rounded-[4px] bg-[color-mix(in_srgb,currentColor_8%,transparent)] px-[6px] align-[1px] text-[0.78571rem] font-medium leading-none text-[color-mix(in_srgb,currentColor_82%,transparent)]">
                    {headerText}
                  </span>
                  <span className="user-reply-question-text">{questionText}</span>
                </>
              ) : (
                questionText
              )}
            </strong>

            {parsed.unanswered ? (
              <div className="user-reply-answer unanswered flex flex-col gap-1 whitespace-pre-wrap italic text-[color-mix(in_srgb,currentColor_72%,transparent)]">
                未回答
              </div>
            ) : (
              <div className="user-reply-answer flex flex-col gap-1 whitespace-pre-wrap">
                {parsed.entries.map((entry, entryIdx) => (
                  <div key={entryIdx} className="user-reply-entry min-w-0 leading-[1.65] [overflow-wrap:anywhere]">
                    {showMultiDots ? (
                      <span
                        className="user-reply-multi-dot mr-[7px] inline-block h-[5px] w-[5px] rounded-full bg-current align-[2px] opacity-45"
                        aria-hidden="true"
                      />
                    ) : null}
                    <QuestionReplyEntryOptionLabel entry={entry} />
                    {entry.description ? (
                      <span className="user-reply-desc mt-[2px] block text-[0.88em] leading-[1.5] text-[color-mix(in_srgb,currentColor_72%,transparent)]">
                        {entry.description}
                      </span>
                    ) : null}
                  </div>
                ))}
                {parsed.freeNote ? (
                  <div className="user-reply-entry user-reply-note min-w-0 leading-[1.65] [overflow-wrap:anywhere]">
                    <span className="user-reply-note-tag mr-[6px] inline-flex h-[19px] max-w-full items-center overflow-hidden text-ellipsis whitespace-nowrap rounded-[4px] bg-[color-mix(in_srgb,currentColor_8%,transparent)] px-[6px] align-[1px] text-[0.78571rem] font-medium leading-none text-[color-mix(in_srgb,currentColor_82%,transparent)]">
                      补充
                    </span>
                    <span className="question-option-label-text break-words">{parsed.freeNote}</span>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 判断用户消息是否会渲染可见正文气泡（`.user-bubble`），供气泡渲染与无气泡纯附件跳转高亮兜底共用单一真源。 */
export function hasVisibleUserMessageBody(item: ExtendedTranscriptItem): boolean {
  const questionReplies = item.questionReplies ?? [];
  return item.text.trim().length > 0 || questionReplies.length > 0 || (item.skills?.length ?? 0) > 0 || (item.inlineQuotes?.length ?? 0) > 0;
}

/** 将会话面板与交互回调统一装配为单条 MessageRowProps，避免在主面板逐字段重复透传。 */
export function buildMessageRowProps({
  props,
  item,
  isLastItem,
  isLastUserMessage,
  isLastVisibleTurn,
  isRunning,
  hasActiveDock,
  collapsedRetryCount,
  interactions,
  onToggleActivity,
  onToggleActivityDetail,
  onLoadOlderTurnItems,
}: {
  readonly props: ConversationPaneProps;
  readonly item: TranscriptItem;
  readonly isLastItem: boolean;
  readonly isLastUserMessage?: boolean;
  readonly isLastVisibleTurn?: boolean;
  readonly isRunning: boolean;
  readonly hasActiveDock: boolean;
  readonly collapsedRetryCount: number;
  readonly interactions: ReturnType<typeof useConversationPaneInteractions>;
  readonly onToggleActivity: (source?: "outer-group" | "inline-toggle", nextOpen?: boolean) => void;
  readonly onToggleActivityDetail?: () => void;
  readonly onLoadOlderTurnItems?: (turnId: string, cursor: string) => void | Promise<void>;
}): MessageRowProps {
  return {
    item: item as ExtendedTranscriptItem,
    isLastItem,
    pane: props.pane,
    isRunning,
    busy: props.busy === true,
    stopping: props.stopping === true,
    pending: props.hasPendingReceipt === true,
    pausedForApproval: hasActiveDock,
    compacting: props.compacting === true || ["pending", "running", "unknown"].includes(props.compactionState?.state ?? ""),
    hasAnyEditingMessage: Boolean(props.editingMessageId),
    editingQueuedMessage: props.editingQueued === true,
    isLastUserMessage,
    isLastVisibleTurn,
    threadCapabilities: props.threadCapabilities ?? null,
    forkHistorySupported: props.forkHistorySupported,
    onNotice: props.onQuoteNotice,
    onLoadOlderTurnItems: onLoadOlderTurnItems ?? props.onLoadOlderTurnItems,
    isDesktopClient: props.isDesktopClient,
    isAndroidContainer: props.isAndroidContainer,
    isHighlighted: interactions.highlightedMessageId === item.id,
    isEditing: props.editingMessageId === item.id,
    editingSubmitting: Boolean(props.editingSubmitting),
    selectedModelId: props.selectedModelId,
    reasoningEffort: props.reasoningEffort,
    threadModelId: props.threadModelId,
    threadReasoningEffort: props.threadReasoningEffort,
    editingCapabilities: props.editingCapabilities,
    editingLocked: props.editingLocked,
    editingPending: props.editingPending,
    editingUnavailable: props.editingUnavailable,
    editingError: props.editingError,
    editingProgressStage: props.editingProgressStage,
    editingOnboarding: props.editingOnboarding,
    sendShortcut: props.sendShortcut ?? "ctrl_enter",
    retryingTurnError: props.retryingTurnErrorId === item.id,
    collapsedRetryCount,
    onToggleActivity,
    onToggleActivityDetail,
    onCopyMessageText: props.onCopyMessageText,
    onQuoteMessage: props.onQuoteMessage,
    onJumpToQuoteSource: interactions.handleJumpToQuoteSource,
    onEditAndResend: props.onEditAndResend,
    onSaveMessageEdit: props.onSaveMessageEdit,
    onCancelMessageEdit: props.onCancelMessageEdit,
    onClearEditingError: props.onClearEditingError,
    onWarmMessageEdit: props.onWarmMessageEdit,
    onMessageEditDraftChange: props.onMessageEditDraftChange,
    createPromptEditor: props.createPromptEditor,
    slashItems: props.slashItems,
    workspaceFiles: props.workspaceFiles,
    loadingWorkspaceFiles: props.loadingWorkspaceFiles,
    onSearchWorkspaceFiles: props.onSearchWorkspaceFiles,
    onLaunchEditingOnboardingTerminal: props.onLaunchEditingOnboardingTerminal,
    onCopyEditingOnboardingCommand: props.onCopyEditingOnboardingCommand,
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
    retryOwnerKey: props.retryOwnerKey,
    mediaReadVersion: (props as ConversationPaneProps & { readonly mediaReadVersion?: number }).mediaReadVersion,
    onRetryMedia: props.onRetryMedia,
    onCopyImageStatus: props.onCopyImageStatus,
    onOpenFileLink: props.onOpenFileLink,
    onOpenBrowser: props.onOpenBrowser,
    getFileMenuOptions: props.getFileMenuOptions,
    openFileContextMenu: props.openFileContextMenu,
    prefetchFileContextMenu: props.prefetchFileContextMenu,
    verifyImplicitFileRefs: props.verifyImplicitFileRefs,
    resolveImplicitFileRef: props.resolveImplicitFileRef,
    probeImplicitFileRefs: props.probeImplicitFileRefs,
    implicitFileRefOwnerKey: props.implicitFileRefOwnerKey,
    implicitFileRefCacheKey: props.implicitFileRefCacheKey,
    onCopyCode: props.onCopyCode,
    renderMermaidBlock: props.renderMermaidBlock,
  };
}
