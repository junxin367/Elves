import type { ClipboardHtml } from "@elves/ui/lib/clipboard";
import type { MutableRefObject, ReactNode, RefObject } from "react";
import type { CopyImageResult, MarkdownViewProps, MermaidBlockRenderProps } from "../../engines/markdown";
import type { ScrollAnchorController } from "../../engines/virtual";
import type { MessageEditCapabilities, MessageEditOnboardingState } from "../../protocol/messages/message-edit";
import type { ActivityBodyEntry, ActivityExtraBodyEntry } from "../workspaceViewProjectors";
import type { ApprovalDecisionExtra, QuestionSubmissionPayload } from "./ApprovalDock";
import type { ConversationDockStageOptionalExtras } from "./ConversationDockStage";
import type { NewChatInstanceOption, NewChatProjectOption, PendingReceiptItem } from "./ComposerBanners";
import type { GoalRecoveryNotice } from "./GoalBannerCard";
import type { MediaRetryResult } from "./MediaLightbox";
import type { MessageEditDraftChangePayload, MessageEditSavePayload } from "./MessageEditInline";
import type {
  ActiveGoalSnapshot,
  ActivityStepItem,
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

/** 按 6072e9be6 恢复（LP-0561）：分支来源会话元数据，用于正文顶部「继续自聊天」跳转横幅。 */
export interface ForkSourceInfo {
  readonly threadId: string;
  readonly title?: string | null;
}

export interface ConversationPaneProps extends Partial<ConversationDockStageOptionalExtras> {
  /** 多实例会话面板权威身份（main / side / subagent + bindingEpoch + capabilities） */
  readonly pane: ConversationPaneIdentity;
  /** 侧边、子智能体会话的正文此刻看得见（主会话由保活池判断，不用传）。false 时正文停在原样，不逐字、不渐显，切回时直接显示全部内容 */
  readonly contentVisible?: boolean;
  /** 已对账的会话正文消息列表 */
  readonly items: readonly TranscriptItem[];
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
  /** 按 6072e9be6 恢复（LP-0193）：旧位置 assets/harness/features/conversation/history-view.js:700-733；透传面板级运行态与会话能力供 describeMessageObject 单源裁决。 */
  readonly busy?: boolean;
  readonly stopping?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly forkHistorySupported?: boolean;
  /** 分页加载更早历史 */
  readonly hasOlderItems?: boolean;
  readonly isLoadingOlder?: boolean;
  readonly onAtTopLoadOlder?: () => void | Promise<void>;
  /** 按 6072e9be6 恢复（LP-0617）：旧位置 assets/harness/features/messages/activity.js:402；展开活动组时按需加载该轮较早过程记录 */
  readonly onLoadOlderTurnItems?: (turnId: string, cursor: string) => void | Promise<void>;
  /** 排队消息区与断线编辑恢复 */
  readonly queuedMessages?: readonly QueuedMessageItem[];
  readonly supportsRemoteQueue?: boolean;
  readonly queueBusy?: boolean;
  /** 按 6072e9be6 恢复（LP-0057）：仅反映在途写活动，排除待确认回执本身以避免「已人工确认」死锁 */
  readonly queuedEditRecoveryBusy?: boolean;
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
  /** 审批、提问与 MCP Elicitation 队列（只读或无审批权限时以只读卡片展示内容与无权提示） */
  readonly approvals?: readonly ApprovalRequestItem[];
  readonly questions?: readonly QuestionRequestItem[];
  readonly elicitations?: readonly ElicitationRequestItem[];
  /** 审批/提问/表单统一原始到达顺序 ID 列表（供 1/N 多请求 Deck 保序展示） */
  readonly dockRequestOrder?: readonly string[];
  readonly dockMode?: ApprovalDockMode;
  readonly onDockModeChange?: (nextMode: ApprovalDockMode) => void;
  // 按 6072e9be6 恢复（LP-0456）：完整透传 ApprovalDecisionExtra（optionId / optionIndex / feedback）。
  readonly onApproveDecision?: (requestId: string, decision: ApprovalDecision, extra?: ApprovalDecisionExtra) => void;
  readonly onSubmitQuestion?: (payload: QuestionSubmissionPayload) => void;
  readonly onCancelQuestion?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onSkipQuestion?: (requestId: string) => void;
  // 按 6072e9be6 恢复（LP-0452）：异步问答 unknown 态「查回执」「已人工确认」解除锁定宿主回调。
  readonly onCheckAsyncReceipt?: (requestId: string) => void;
  readonly onUnlockAsyncReceipt?: (requestId: string) => void;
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
  readonly compactMode?: boolean;
  readonly onRemoveFileMention?: (path: string) => void;
  readonly onRemoveSkill?: (skill: SkillChip) => void;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearScheduledAt?: () => void;
  readonly onClearCompactMode?: () => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onEditorSnapshotSync?: (snapshot: PromptEditorDocSnapshot) => void;
  readonly onComposerBlur?: () => void;
  readonly onComposerCompositionChange?: (composing: boolean) => void;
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
  /** 按 6072e9be6 恢复（LP-0082）：共享会话发送方式与执行中直发引导状态透传 */
  readonly sendMode?: "steer" | "queue";
  readonly canSteerOnSend?: boolean;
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
  readonly onRefreshAntigravityCatalog?: () => void;
  readonly onExecuteSlashCommand?: (item: SlashAutocompleteItem) => void;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly scheduledMessages?: readonly ScheduledMessageItem[];
  /** 阶段 2-3：主面板直接传入定时消息控制器，由停靠区自行订阅当前会话的定时消息，不再牵动根组件重算。 */
  readonly scheduledMessagesController?: {
    readonly getItemsForThread: (threadId: string | null) => readonly ScheduledMessageItem[];
    readonly subscribe: (listener: () => void) => () => void;
  } | null;
  /** 阶段 2-3：主面板启用独立附属状态订阅（技能列表、指标、额度、后台任务），避免附属信息更新触发根组件整页重算。 */
  readonly useMainAuxStore?: boolean;
  /** 阶段 2-3：主面板停靠区独立计算后台任务指示态所需的最小上下文。 */
  readonly mainBackgroundTasksContext?: {
    readonly enabled: boolean;
    readonly thread: Readonly<Record<string, unknown>> | null;
    readonly sessionCapabilities: Readonly<Record<string, unknown>> | null;
    readonly sideMenuOwnerThreadId: string | null;
    readonly hideQuotaSummary?: boolean;
  } | null;
  readonly supportsScheduled?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly onEditScheduledMessage?: (item: ScheduledMessageItem) => void;
  readonly onCancelScheduledMessage?: (itemId: string) => void;
  readonly activeGoal?: ActiveGoalSnapshot | null;
  /** 按 6072e9be6 恢复（LP-0386 / LP-0449）：无活跃目标或待核对目标回执时在顶部目标条展示恢复行与核对/刷新/解锁操作 */
  readonly goalRecovery?: GoalRecoveryNotice | null;
  readonly onPauseGoal?: () => void;
  readonly onResumeGoal?: () => void;
  readonly onEditGoal?: () => void;
  readonly onCancelGoal?: () => void;
  readonly onReloadGoal?: () => void;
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
  /** 子智能体元信息条右侧展示的执行时间文案（如 3m29s），无有效时间证据时不渲染 */
  readonly subagentDurationLabel?: string | null;
  /** 正文、行内编辑、工具水合、Diff、子智能体、Fork、错误重试与导览回调 */
  readonly onCopyMessageText?: (text: string, item: TranscriptItem, richHtml?: ClipboardHtml) => void;
  readonly onQuoteMessage?: (payload: MessageQuoteSelectionPayload) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onEditAndResend?: (item: TranscriptItem) => void;
  readonly editingMessageId?: string | null;
  readonly editingSubmitting?: boolean;
  /** 按 6072e9be6 恢复（LP-0627、LP-0629）：行内编辑态能力、锁定/陈旧、进度、错误与 AGY 首次引导透传契约 */
  readonly threadModelId?: string | null;
  readonly threadReasoningEffort?: string | null;
  readonly editingCapabilities?: MessageEditCapabilities | null;
  readonly editingLocked?: boolean;
  readonly editingPending?: boolean;
  readonly editingUnavailable?: boolean;
  readonly editingError?: string | null;
  readonly editingProgressStage?: string | null;
  readonly editingOnboarding?: MessageEditOnboardingState | null;
  readonly onClearEditingError?: () => void;
  readonly onWarmMessageEdit?: (text: string) => void;
  readonly onMessageEditDraftChange?: (draft: MessageEditDraftChangePayload) => void;
  readonly onLaunchEditingOnboardingTerminal?: () => void | Promise<void>;
  readonly onCopyEditingOnboardingCommand?: (command: string) => boolean | Promise<boolean>;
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
  readonly onOpenFileLink?: (
    path: string,
    line?: number | null,
    options?: { readonly threadId?: string | null; readonly projectId?: string | null },
  ) => void | Promise<void>;
  readonly onOpenBrowser?: MarkdownViewProps["onOpenBrowser"];
  readonly getFileMenuOptions?: MarkdownViewProps["getFileMenuOptions"];
  readonly openFileContextMenu?: MarkdownViewProps["openFileContextMenu"];
  readonly prefetchFileContextMenu?: MarkdownViewProps["prefetchFileContextMenu"];
  /** 按 6072e9be6 恢复（LP-0303）：隐式文件引用批量校验（/api/workspace/paths-exist）与原位升级回调透传 */
  readonly verifyImplicitFileRefs?: MarkdownViewProps["verifyImplicitFileRefs"];
  readonly resolveImplicitFileRef?: MarkdownViewProps["resolveImplicitFileRef"];
  readonly probeImplicitFileRefs?: MarkdownViewProps["probeImplicitFileRefs"];
  readonly implicitFileRefOwnerKey?: MarkdownViewProps["implicitFileRefOwnerKey"];
  readonly implicitFileRefCacheKey?: MarkdownViewProps["implicitFileRefCacheKey"];
  readonly onCopyImageStatus?: MarkdownViewProps["onCopyImageStatus"];
  /** 按 6072e9be6 恢复（LP-0266）：绑定会话/选择代次/设备授权标识并返回 Promise 的图片重读契约 */
  readonly retryOwnerKey?: string;
  readonly onRetryMedia?: (asset: TranscriptMediaAsset, item?: TranscriptItem) => void | MediaRetryResult | Promise<MediaRetryResult>;
  readonly onOpenVideo?: (target: VideoPreviewTarget) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly renderMermaidBlock?: (props: MermaidBlockRenderProps) => ReactNode;
  readonly scrollAnchorRef?: RefObject<ScrollAnchorController | null> | ((controller: ScrollAnchorController | null) => void);
  readonly onAutoFollowChange?: (autoFollow: boolean) => void;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly isMobileViewport?: boolean;
  /** 用户要求（OPT-042 5.5 / A8）：手机/Android 整页通过主面板渲染侧边会话（viewKind="side"）时为 true，用于锁定编辑框收放并在有附属条时切回上下排列。 */
  readonly isSideThreadView?: boolean;
  /** 会话历史加载失败文案（无框内联展示 errorCircle + 文案 + 重试按钮，对齐 6072e9be6） */
  readonly historyError?: string | null;
  readonly onRetryHistory?: () => void;
  /** 按 6072e9be6 恢复（LP-0566）：旧位置 assets/harness/features/conversation/history.js:809-832；历史未初始化时不误显空会话 */
  readonly historyInitialized?: boolean;
  /** 按 6072e9be6 恢复（LP-0476）：向宿主注册展开折叠输入区/审批紧凑态回调，供右侧 Reader 代码引用成功后联动展开。 */
  readonly onRegisterExpandComposerForQuote?: (fn: ((opts?: { readonly expandApproval?: boolean }) => void) | null) => void;
  /** 按 6072e9be6 恢复（LP-0657 / LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:239-246；划词工具条复制回调 */
  readonly onCopySelection?: (text: string, richHtml?: ClipboardHtml) => void;
  /** 按 6072e9be6 恢复（LP-0561）：分支来源会话横幅（「继续自聊天：<原会话>」）及点击跳转回调 */
  readonly forkedFrom?: ForkSourceInfo | null;
  readonly onSelectForkSource?: (originThreadId: string) => void;
  readonly emptyState?: ReactNode;
  readonly className?: string;
}

export interface ActivityHistoryLoadMeta {
  readonly turnId: string;
  readonly cursor: string;
}

export interface ActivityGroupProps {
  readonly groupId: string;
  readonly activityKey?: string;
  readonly steps: readonly ActivityStepItem[];
  readonly entries?: readonly ActivityBodyEntry[];
  readonly running?: boolean;
  /** 该活动段是否位于整轮时间线最末尾（默认 true；false 时禁止无进行中步骤的已完成前置段误触发空窗「正在思考」） */
  readonly ownsLiveTail?: boolean;
  readonly durationMs?: number | null;
  readonly startedAtMs?: number | null;
  readonly collapsible?: boolean;
  readonly showSummary?: boolean;
  readonly summaryLabel?: string | null;
  readonly workCount?: number;
  readonly defaultOpen?: boolean;
  readonly pausedForApproval?: boolean;
  readonly compacting?: boolean;
  readonly deferWorkingBelow?: boolean;
  readonly reserveTrailingWorkSlot?: boolean;
  readonly summaryOnly?: boolean;
  /** 所属会话面板当前是否前台可见；供展开态流式思考透传给平滑出字，后台隐藏槽自动停跑 */
  readonly paneActive?: boolean;
  /** 阶段 3.6 补修（B1）：含面板/会话/轮次的折行作用域前缀，供第 3 层步骤内代码块跨会话隔离 */
  readonly wrapScopePrefix?: string;
  readonly historyLoad?: ActivityHistoryLoadMeta | null;
  readonly anyHistoryLoading?: boolean;
  readonly isLoadingOlder?: boolean;
  readonly loadingTurnId?: string;
  readonly onLoadTurnHistory?: (turnId: string, cursor: string) => void | Promise<void>;
  readonly onToggleOpen?: (open: boolean) => void;
  /** 第 2 层命令组 / 第 3 层工具明细展开收起回调：对齐基线 6072e9be6，清零收缩缓冲并跳过该次贴底滚动。 */
  readonly onToggleDetailOpen?: (open: boolean) => void;
  readonly renderExtraEntry?: (entry: ActivityExtraBodyEntry) => ReactNode;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onHydrateToolOutput?: (stepId: string) => void | Promise<void>;
  readonly onOpenMediaImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onCopyImageStatus?: (result: CopyImageResult) => void;
  readonly className?: string;
}
