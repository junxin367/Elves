import type { ReactNode } from "react";
import type { NewChatInstanceOption, NewChatProjectOption, PendingReceiptItem } from "./ComposerBanners";
import type { ComposerMetricsSnapshot, ContextWindowUsageInput, ExternalQuotaSummary } from "./ComposerFooterBar";
import type {
  ActiveGoalSnapshot,
  ComposerAttachmentRef,
  ComposerModelCapability,
  ConversationBackend,
  ConversationPaneCapabilities,
  FileMentionChip,
  InlineQuoteChip,
  PromptOptimizationSettings,
  PromptOptimizationState,
  ScheduledMessageItem,
  SendDisposition,
  SessionTokenUsageMetrics,
  SkillChip,
  SlashAutocompleteItem,
  TopQuoteCard,
  WorkspaceFileCandidate,
} from "./conversationModel";

/* ---------- ProseMirror 内核桥接适配器接口（复用 assets/harness/features/composer/prosemirror-prompt.js） ---------- */

export interface PromptEditorDocSnapshot {
  readonly text: string;
  readonly skills: readonly SkillChip[];
  readonly fileMentions: readonly FileMentionChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly hasGoal: boolean;
  readonly scheduledAtMs: number | null;
}

export interface PromptEditorHandle {
  readonly view?: unknown;
  readonly getSnapshot?: () => PromptEditorDocSnapshot;
  readonly setDoc?: (snapshot: PromptEditorDocSnapshot, options?: { readonly silent?: boolean }) => void;
  readonly resetState?: (doc?: unknown, options?: { readonly silent?: boolean }) => void;
  readonly setDisabled?: (disabled: boolean) => void;
  readonly syncEditable?: () => void;
  readonly focus?: () => void;
  readonly blur?: () => void;
  readonly undo?: () => boolean;
  readonly redo?: () => boolean;
  readonly insertFileMention?: (mention: FileMentionChip) => void;
  readonly insertSkill?: (skill: SkillChip) => void;
  readonly insertInlineQuote?: (quote: InlineQuoteChip) => void;
  readonly removeInlineQuoteById?: (quoteId: string) => boolean;
  readonly destroy: () => void;
}

export interface PromptEditorMountOptions {
  readonly element: HTMLElement;
  readonly placeholder: string;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly allowSkills: boolean;
  readonly allowedSkillBackend: ConversationBackend;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly getSendShortcut?: () => "enter" | "ctrl_enter";
  readonly initialSnapshot: PromptEditorDocSnapshot;
  readonly onDocChanged: (snapshot: PromptEditorDocSnapshot) => void;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  readonly onSubmit?: () => void;
}

export interface PromptEditorBridge {
  readonly createPromptEditor: (options: PromptEditorMountOptions) => PromptEditorHandle;
}

export interface PromptSubmitPayload {
  readonly text: string;
  readonly disposition: SendDisposition;
  readonly modelId: string;
  readonly reasoningEffort: string;
  readonly permissionMode: string;
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly goalMode: boolean;
  readonly scheduledAtMs: number | null;
}

export interface PromptComposerFastModeState {
  readonly visible?: boolean;
  readonly enabled: boolean;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly reason?: string;
}

export interface PromptComposerProps {
  readonly backend: ConversationBackend;
  readonly capabilities: ConversationPaneCapabilities;
  readonly text: string;
  readonly onTextChange: (nextText: string) => void;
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
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly onPreviewAttachmentImage?: (attachment: ComposerAttachmentRef) => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearScheduledAt?: () => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onEditorSnapshotSync?: (snapshot: PromptEditorDocSnapshot) => void;
  readonly models?: readonly ComposerModelCapability[];
  readonly selectedModelId?: string;
  readonly onModelChange?: (modelId: string) => void;
  readonly reasoningEffort?: string;
  readonly onReasoningEffortChange?: (effort: string) => void;
  readonly allowUltraEffort?: boolean;
  readonly permissionMode?: string;
  readonly onPermissionModeChange?: (mode: string) => void;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly confirmedRunning?: boolean | "unknown";
  readonly pendingLaunchToken?: string | null;
  readonly activeLaunchToken?: string | null;
  readonly hasStaleQueueOnly?: boolean;
  readonly sending?: boolean;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly compactForDock?: boolean;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly onSubmit?: (payload: PromptSubmitPayload) => void;
  readonly onStop?: () => void;
  readonly onComposerFocusIntent?: () => void;
  readonly onComposerBlur?: () => void;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly extraLeadingActions?: ReactNode;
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
  readonly quotaSummary?: ExternalQuotaSummary | null;
  readonly onQuotaRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  /** 面板 ID 与是否侧边会话（用于生成稳定 autocomplete listbox id、侧边隐藏权限与目标入口） */
  readonly paneId?: string;
  readonly isSidePane?: boolean;
  /** 当前会话是否存在活跃后台任务（点亮发光描边并在输入提示前加“后台任务执行中，”前缀） */
  readonly hasBackgroundTasks?: boolean;
  /** 上下文占用圆环原始窗口信息（缺省由 tokenUsage 推导） */
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  /** 外置底栏完整会话 Token 统计快照（缺省由 tokenUsage 推导） */
  readonly composerMetrics?: ComposerMetricsSnapshot | null;
  readonly activeTurnDurationMs?: number | null;
  /** `+` 菜单扩展入口：压缩、目标模式开关、单独选图 */
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly goalDisabledReason?: string;
  readonly onPickImages?: () => void;
  readonly unifiedStagedInputs?: boolean;
  /** 权限切换待生效与 CLI 实际生效权限（用于菜单提示，不锁发送） */
  readonly permissionPendingMode?: string | null;
  readonly permissionEffectiveMode?: string | null;
  readonly allowBypassPermission?: boolean;
  /** 空输入框按 ArrowUp 取回排队消息 */
  readonly onRecallLastQueuedMessage?: () => void;
  /** 可选引导发送模式（影响运行中主按钮图标为 steer / arrowUp） */
  readonly canSteerOnSend?: boolean;
  readonly className?: string;
}
