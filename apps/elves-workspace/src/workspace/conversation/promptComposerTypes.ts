import type { MutableRefObject, ReactNode } from "react";
import type { ClaudeGoalNoticeBannerModel } from "../workspaceViewProjectors";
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
  readonly hasCompact?: boolean;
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
  readonly refreshFileMentionDisplays?: () => void;
  readonly destroy: () => void;
}

export interface PromptEditorSelectionInfo {
  readonly caretOffset: number;
  readonly selectionEnd?: number;
  readonly empty: boolean;
  readonly composing: boolean;
  readonly minStart?: number;
  readonly tokenOffsets?: ReadonlySet<number> | null;
}

export interface PromptEditorMountOptions {
  readonly element: HTMLElement;
  readonly placeholder: string;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly allowSkills: boolean;
  readonly allowedSkillBackend: ConversationBackend;
  readonly allowGoal?: boolean;
  readonly allowScheduled?: boolean;
  readonly allowCompact?: boolean;
  readonly allowAbsoluteFileMentions?: boolean;
  readonly allowSteerShortcut?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly getSendShortcut?: () => "enter" | "ctrl_enter";
  readonly initialSnapshot: PromptEditorDocSnapshot;
  readonly onDocChanged: (snapshot: PromptEditorDocSnapshot) => void;
  readonly onSelectionChanged?: (info: PromptEditorSelectionInfo) => void;
  readonly onKeydown?: (event: KeyboardEvent) => boolean | undefined;
  readonly onCompositionStart?: () => void;
  readonly onCompositionEnd?: (event: CompositionEvent) => void;
  readonly onUndoAtEmptyHistory?: () => void;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly getCurrentProjectId?: () => string;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  readonly onSubmit?: (options?: { readonly sendModeOverride?: "steer" }) => void;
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
  readonly compactMode?: boolean;
  /** 单次提交的发送方式覆盖（仅 Ctrl/⌘ + Shift + Enter 引导快捷键产生），不改动全局共享设置。 */
  readonly sendModeOverride?: "steer";
}

export interface PromptComposerFastModeState {
  readonly visible?: boolean;
  readonly enabled: boolean;
  /** Fast 按钮自身加载/禁用态（含模型目录加载中） */
  readonly loading?: boolean;
  /** 按 6072e9be6 修复（LP-0207）：仅当用户实际提交保存 Fast 设置时为 true，避免模型目录冷启动加载态误锁死发送按钮。 */
  readonly saving?: boolean;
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
  readonly compactMode?: boolean;
  readonly onRemoveFileMention?: (path: string) => void;
  readonly onRemoveSkill?: (skill: SkillChip) => void;
  readonly onRemoveInlineQuote?: (quoteId: string) => void;
  readonly onRemoveQuote?: (quoteId: string) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly onPreviewAttachmentImage?: (attachment: ComposerAttachmentRef) => void;
  /** 视频附件点击预览回调（解锁编辑器上方视频缩略图点击播放预览） */
  readonly onPreviewAttachmentVideo?: (attachment: ComposerAttachmentRef) => void;
  /** 图片右键「复制图片」结果提示回调 */
  readonly onCopyImageNotice?: (message: string, isError?: boolean) => void;
  /** 清空全部顶部引用胶囊回调（>=2 条时显示「全部清除」） */
  readonly onClearAllQuotes?: () => void;
  /** ProseMirror 行内 Skill 芯片点击打开 SKILL.md 回调 */
  readonly onOpenSkillFile?: (path: string) => void;
  /** ProseMirror 行内 @file 芯片点击打开文件或目录回调 */
  readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  readonly onClearGoalMode?: () => void;
  readonly onClearCompactMode?: () => void;
  readonly onClearScheduledAt?: () => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onEditorSnapshotSync?: (snapshot: PromptEditorDocSnapshot) => void;
  /** 可选暴露底层 ProseMirror 编辑器句柄，供划词行内引用/文件提及单事务原位插入与回焦 */
  readonly editorHandleRef?: MutableRefObject<PromptEditorHandle | null>;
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
  readonly onComposerCompositionChange?: (composing: boolean) => void;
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
  readonly externalWriterReleaseConfirmDescription?: string;
  readonly externalWriterButtonVariant?: "text" | "secondary";
  readonly semanticIds?: boolean;
  readonly externalWriterRetrying?: boolean;
  readonly externalWriterReleasing?: boolean;
  readonly onRetryExternalWriter?: () => void;
  readonly onReleaseExternalWriter?: () => void;
  readonly sideExpiredMode?: "expired" | "idle_released" | null;
  readonly pendingReceipts?: readonly PendingReceiptItem[];
  readonly instanceDisabled?: boolean;
  readonly claudeGoalNotice?: ClaudeGoalNoticeBannerModel | null;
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
  readonly supportsScheduled?: boolean;
  readonly hasPendingRequests?: boolean;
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
  readonly threadId?: string | null;
  readonly isSidePane?: boolean;
  /** 按 6072e9be6 恢复（LP-0536）：真实线程额度受限状态透传至发送门禁 */
  readonly quotaLimited?: boolean;
  /** 当前会话是否存在活跃后台任务（点亮发光描边并在输入提示前加“后台任务执行中，”前缀） */
  readonly hasBackgroundTasks?: boolean;
  /** 上下文占用圆环原始窗口信息（缺省由 tokenUsage 推导） */
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  /** 外置底栏完整会话 Token 统计快照（缺省由 tokenUsage 推导） */
  readonly composerMetrics?: ComposerMetricsSnapshot | null;
  readonly activeTurnDurationMs?: number | null;
  /** `+` 菜单扩展入口：压缩、定时压缩标签开关、目标模式开关、单独选图 */
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly scheduledCompactionDisabled?: boolean;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleCompactMode?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly goalDisabledReason?: string;
  readonly onPickImages?: () => void;
  readonly unifiedStagedInputs?: boolean;
  /** 权限切换待生效与 CLI 实际生效权限（用于菜单提示，不锁发送） */
  readonly permissionPendingMode?: string | null;
  readonly permissionEffectiveMode?: string | null;
  readonly supportedPermissionModes?: readonly string[] | null;
  readonly allowBypassPermission?: boolean;
  /** 显式透传服务端 sessionPermissions 能力开关（优先与 capabilities.canSwitchPermissionMode 协同判断） */
  readonly sessionPermissionsSupported?: boolean;
  /** 空输入框按 ArrowUp 取回排队消息 */
  readonly onRecallLastQueuedMessage?: () => void;
  /** 编辑排队消息态在撤销历史到达取回基线时按 Ctrl+Z 归还原队列位 */
  readonly editingQueued?: boolean;
  readonly onUndoQueuedEdit?: () => void;
  /** 动态 Placeholder 与发送按钮状态扩展字段 */
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly compacting?: boolean;
  readonly sendMode?: "steer" | "queue";
  readonly sendStatusText?: string;
  /** 手机端消息滚屏自动折叠输入区（.is-mobile-scroll-collapsed） */
  readonly mobileScrollCollapsed?: boolean;
  /** 是否有已选项目（供 `@` 补全空态区分「请先选择项目文件夹」与「无匹配」） */
  readonly hasProject?: boolean;
  /** `/` 技能目录冷加载态 */
  readonly loadingSkills?: boolean;
  /** `/` 技能目录读取失败错误文案（LP-0210） */
  readonly slashErrorMessage?: string;
  /** 提示词优化 600px 设置 Dialog 扩展数据与保存回调 */
  readonly promptOptimizationInstances?: readonly NewChatInstanceOption[];
  readonly promptOptimizationModels?: readonly ComposerModelCapability[];
  readonly promptOptimizationDefaultSystemPrompt?: string;
  readonly onSavePromptOptimizationSettings?: (settings: PromptOptimizationSettings) => void | Promise<void>;
  /** 定时消息与目标栏已由外部 ConversationDockStage 统一包入 .composer-context 时抑制内部重复渲染 */
  readonly suppressTopContextBars?: boolean;
  /** 新建会话态上方存在外置恢复/状态横幅时，将新建会话栏回退为文档流堆叠以避免与上方横幅重叠 */
  readonly inlineNewChatTop?: boolean;
  /** 可选引导发送模式（影响运行中主按钮图标为 steer / arrowUp） */
  readonly canSteerOnSend?: boolean;
  readonly className?: string;
}
