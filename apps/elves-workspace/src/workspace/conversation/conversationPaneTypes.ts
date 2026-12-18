import type { MutableRefObject, ReactNode, RefObject } from "react";
import type { MarkdownViewProps, MermaidBlockRenderProps } from "../../engines/markdown";
import type { ScrollAnchorController } from "../../engines/virtual";
import type { QuestionSubmissionPayload } from "./ApprovalDock";
import type { ConversationDockStageOptionalExtras } from "./ConversationDockStage";
import type { NewChatInstanceOption, NewChatProjectOption, PendingReceiptItem } from "./ComposerBanners";
import type { MessageEditSavePayload } from "./MessageEditInline";
import type {
  ActiveGoalSnapshot,
  ApprovalDecision,
  ApprovalDockMode,
  ApprovalRequestItem,
  CompactionStateSnapshot,
  ComposerAttachmentRef,
  ComposerModelCapability,
  ConversationPaneIdentity,
  ElicitationRequestItem,
  ElicitationSubmissionPayload,
  FileMentionChip,
  InlineQuoteChip,
  InstanceQuotaSummary,
  PromptOptimizationSettings,
  PromptOptimizationState,
  QuestionRequestItem,
  QueuedEditRecoveryState,
  QueuedMessageItem,
  ScheduledMessageItem,
  SessionTokenUsageMetrics,
  SkillChip,
  SlashAutocompleteItem,
  TopQuoteCard,
  TranscriptItem,
  TranscriptMediaAsset,
  TranscriptWindowMode,
  UserMessageNavEntry,
  WorkspaceFileCandidate,
} from "./conversationModel";
import type { PromptComposerFastModeState, PromptEditorBridge, PromptEditorDocSnapshot, PromptEditorHandle, PromptSubmitPayload } from "./promptComposerTypes";

export interface MessageQuoteSelectionPayload {
  readonly message: TranscriptItem;
  readonly selectedText: string;
  readonly kind?: TopQuoteCard["kind"];
  readonly role?: string;
  readonly sourcePath?: string;
  readonly sourceProjectId?: string;
  readonly sourceThreadId?: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly language?: string;
  readonly inMobileFullScreen?: boolean;
}

export interface VideoPreviewTarget {
  readonly src: string;
  readonly poster?: string;
  readonly title: string;
}

export interface ConversationPaneProps extends Partial<ConversationDockStageOptionalExtras> {
  /** 多实例会话面板权威身份（main / side / subagent + bindingEpoch + capabilities） */
  readonly pane: ConversationPaneIdentity;
  /** 已对账的会话正文消息列表 */
  readonly items: readonly TranscriptItem[];
  /** 结果未知的在途回执列表（严禁冒充成功正文或自动重发） */
  readonly preservedReceipts?: readonly TranscriptItem[];
  /** 窗口化历史双模式（LIVE_TAIL / DETACHED），DETACHED 下显式抑制自动已读并展示「返回最新消息」浮条 */
  readonly windowMode?: TranscriptWindowMode;
  readonly onReturnToLatest?: () => void;
  readonly onMarkRead?: (threadId: string) => void;
  readonly isStreaming?: boolean;
  readonly confirmedRunning?: boolean | "unknown";
  readonly pendingLaunchToken?: string | null;
  readonly activeLaunchToken?: string | null;
  readonly hasStaleQueueOnly?: boolean;
  readonly sending?: boolean;
  /** 分页加载更早历史 */
  readonly hasOlderItems?: boolean;
  readonly isLoadingOlder?: boolean;
  readonly onAtTopLoadOlder?: () => void | Promise<void>;
  /** 排队消息区与断线编辑恢复 */
  readonly queuedMessages?: readonly QueuedMessageItem[];
  readonly supportsRemoteQueue?: boolean;
  readonly queueBusy?: boolean;
  readonly queuedEditRecovery?: QueuedEditRecoveryState | null;
  readonly onReorderQueued?: (nextOrderIds: readonly string[]) => void;
  readonly onEditQueued?: (item: QueuedMessageItem) => void;
  readonly onSteerQueued?: (item: QueuedMessageItem) => void;
  readonly onDeleteQueued?: (itemId: string) => void;
  readonly onCheckQueuedEdit?: (editId: string) => void;
  readonly onCopyRecoveryDraft?: (draftText: string) => void;
  readonly onResumeQueuedEdit?: (editId: string) => void;
  readonly onDismissQueuedEdit?: (editId: string) => void;
  readonly onManualUnlockQueuedEdit?: (editId: string) => void;
  /** 上下文压缩状态与手动解锁 */
  readonly compactionState?: CompactionStateSnapshot | null;
  readonly showCompactionInProgressBanner?: boolean;
  readonly onCheckCompactionReceipt?: () => void;
  readonly onReloadCompaction?: () => void;
  readonly onManualUnlockCompaction?: () => void;
  /** 审批、提问与 MCP Elicitation 队列（仅非只读且 canApprove 面板展示） */
  readonly approvals?: readonly ApprovalRequestItem[];
  readonly questions?: readonly QuestionRequestItem[];
  readonly elicitations?: readonly ElicitationRequestItem[];
  /** 审批/提问/表单统一原始到达顺序 ID 列表（供 1/N 多请求 Deck 保序展示） */
  readonly dockRequestOrder?: readonly string[];
  readonly dockMode?: ApprovalDockMode;
  readonly onDockModeChange?: (nextMode: ApprovalDockMode) => void;
  readonly onApproveDecision?: (requestId: string, decision: ApprovalDecision, extra?: { readonly optionId?: string }) => void;
  readonly onSubmitQuestion?: (payload: QuestionSubmissionPayload) => void;
  readonly onCancelQuestion?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onSkipQuestion?: (requestId: string) => void;
  readonly onSubmitElicitation?: (payload: ElicitationSubmissionPayload) => void;
  /** 输入区受控状态与模型配置（subagent 只读面板自动隐藏） */
  readonly composerText?: string;
  readonly onComposerTextChange?: (nextText: string) => void;
  readonly fileMentions?: readonly FileMentionChip[];
  readonly skills?: readonly SkillChip[];
  readonly inlineQuotes?: readonly InlineQuoteChip[];
  readonly quotes?: readonly TopQuoteCard[];
  readonly attachments?: readonly ComposerAttachmentRef[];
  readonly stagedImageDowngradeNote?: string;
  readonly goalMode?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly onRemoveFileMention?: (path: string) => void;
  readonly onRemoveSkill?: (skill: SkillChip) => void;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearScheduledAt?: () => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onEditorSnapshotSync?: (snapshot: PromptEditorDocSnapshot) => void;
  readonly composerEditorHandleRef?: MutableRefObject<PromptEditorHandle | null>;
  readonly models?: readonly ComposerModelCapability[];
  readonly selectedModelId?: string;
  readonly onModelChange?: (modelId: string) => void;
  readonly reasoningEffort?: string;
  readonly onReasoningEffortChange?: (effort: string) => void;
  readonly allowUltraEffort?: boolean;
  readonly permissionMode?: string;
  readonly onPermissionModeChange?: (mode: string) => void;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly composerPlaceholder?: string;
  readonly onSubmitPrompt?: (payload: PromptSubmitPayload) => void;
  readonly onStopRun?: () => void;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  /** 新建会话栏 / 外部占用 / 侧边过期 / 待确认回执 / 补全 / 定时 / 目标 / 优化 / Fast / 额度 */
  readonly creating?: boolean;
  readonly projects?: readonly NewChatProjectOption[];
  readonly selectedProjectId?: string | null;
  readonly onProjectChange?: (projectId: string | null) => void;
  readonly gitBranch?: string | null;
  readonly instances?: readonly NewChatInstanceOption[];
  readonly selectedInstanceId?: string;
  readonly onInstanceChange?: (instanceId: string) => void;
  readonly externalWriter?: boolean;
  readonly externalWriterDescription?: string;
  readonly canReleaseExternalWriter?: boolean;
  readonly externalWriterReleaseConfirmDescription?: string;
  readonly externalWriterButtonVariant?: "text" | "secondary";
  readonly externalWriterRetrying?: boolean;
  readonly externalWriterReleasing?: boolean;
  readonly onRetryExternalWriter?: () => void;
  readonly onReleaseExternalWriter?: () => void;
  readonly sideExpiredMode?: "expired" | "idle_released" | null;
  readonly pendingReceipts?: readonly PendingReceiptItem[];
  readonly onCheckPendingReceipt?: (receipt: PendingReceiptItem) => void;
  readonly onManualConfirmPendingReceipt?: (receipt: PendingReceiptItem) => void;
  readonly onGiveUpPendingReceipt?: (receipt: PendingReceiptItem) => void;
  readonly slashItems?: readonly SlashAutocompleteItem[];
  readonly workspaceFiles?: readonly WorkspaceFileCandidate[];
  readonly loadingWorkspaceFiles?: boolean;
  readonly onSearchWorkspaceFiles?: (query: string) => void;
  readonly onExecuteSlashCommand?: (item: SlashAutocompleteItem) => void;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly scheduledMessages?: readonly ScheduledMessageItem[];
  readonly onEditScheduledMessage?: (item: ScheduledMessageItem) => void;
  readonly onCancelScheduledMessage?: (itemId: string) => void;
  readonly activeGoal?: ActiveGoalSnapshot | null;
  readonly onPauseGoal?: () => void;
  readonly onResumeGoal?: () => void;
  readonly onEditGoal?: () => void;
  readonly onCancelGoal?: () => void;
  readonly promptOptimization?: PromptOptimizationState | null;
  readonly onTriggerPromptOptimization?: () => void;
  readonly onCancelPromptOptimization?: () => void;
  readonly onUndoPromptOptimization?: () => void;
  readonly onUpdatePromptOptimizationSettings?: (patch: Partial<PromptOptimizationSettings>) => void;
  readonly fastMode?: PromptComposerFastModeState | null;
  readonly onToggleFastMode?: (nextEnabled: boolean) => void;
  readonly quotaSummary?: InstanceQuotaSummary | null;
  /** 子智能体只读元信息条展示用实例名 */
  readonly instanceDisplayName?: string;
  /** 正文、行内编辑、工具水合、Diff、子智能体、Fork、错误重试与导览回调 */
  readonly onCopyMessageText?: (text: string, item: TranscriptItem) => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onEditAndResend?: (item: TranscriptItem) => void;
  readonly editingMessageId?: string | null;
  readonly editingSubmitting?: boolean;
  readonly onSaveMessageEdit?: (payload: MessageEditSavePayload) => void;
  readonly onCancelMessageEdit?: () => void;
  readonly onSwitchMessageEditVersion?: (item: TranscriptItem, versionIndex: number) => void;
  readonly onForkTurn?: (turnId: string, item: TranscriptItem) => void;
  readonly onHydrateToolOutput?: (itemId: string) => void | Promise<void>;
  readonly onOpenDiff?: (path: string) => void;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly retryingTurnErrorId?: string | null;
  readonly onRetryTurnError?: (item: TranscriptItem) => void;
  readonly navOwnerScope?: string;
  readonly showUserMessageNavRail?: boolean;
  readonly onJumpToMessage?: (messageId: string, entry?: UserMessageNavEntry) => void;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onOpenBrowser?: MarkdownViewProps["onOpenBrowser"];
  readonly getFileMenuOptions?: MarkdownViewProps["getFileMenuOptions"];
  readonly openFileContextMenu?: MarkdownViewProps["openFileContextMenu"];
  readonly prefetchFileContextMenu?: MarkdownViewProps["prefetchFileContextMenu"];
  readonly onCopyImageStatus?: MarkdownViewProps["onCopyImageStatus"];
  readonly onRetryMedia?: (asset: TranscriptMediaAsset, item?: TranscriptItem) => void;
  readonly onOpenVideo?: (target: VideoPreviewTarget) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onCheckReceiptStatus?: (receipt: TranscriptItem) => void;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
  readonly scrollAnchorRef?: RefObject<ScrollAnchorController | null> | ((controller: ScrollAnchorController | null) => void);
  readonly onAutoFollowChange?: (autoFollow: boolean) => void;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly isMobileViewport?: boolean;
  /** 会话历史加载失败文案（无框内联展示 errorCircle + 文案 + 重试按钮，对齐 6072e9be6） */
  readonly historyError?: string | null;
  readonly onRetryHistory?: () => void;
  readonly emptyState?: ReactNode;
  readonly className?: string;
}
