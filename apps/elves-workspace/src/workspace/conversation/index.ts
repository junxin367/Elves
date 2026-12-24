// Elves 工作区核心对话面板、流式活动组、三态审批/提问/MCP Elicitation 停靠卡片、排队/导览/引用与 ProseMirror 输入区统一导出入口

export { ActivityGroup, type ActivityGroupProps } from "./ActivityGroup";
export { ApprovalDock, type ApprovalDockProps, type QuestionSubmissionPayload } from "./ApprovalDock";
export { ComposerAttachmentsBar, type ComposerAttachmentsBarProps } from "./ComposerAttachmentsBar";
export { ComposerAutocompleteMenu, type ComposerAutocompleteMenuProps } from "./ComposerAutocompleteMenu";
export {
  FastModeToggle,
  GoalStatusBar,
  InstanceQuotaIndicator,
  PromptOptimizationControls,
  ScheduledMessagesListBar,
  ScheduledSendDialog,
  type FastModeToggleProps,
  type GoalStatusBarProps,
  type InstanceQuotaIndicatorProps,
  type PromptOptimizationControlsProps,
  type ScheduledMessagesListBarProps,
  type ScheduledSendDialogProps,
} from "./ComposerAuxBars";
export {
  ExternalOwnershipBanner,
  NewChatCreationBar,
  PendingReceiptsBanner,
  SideExpiredBanner,
  type ExternalOwnershipBannerProps,
  type NewChatCreationBarProps,
  type NewChatInstanceOption,
  type NewChatProjectOption,
  type PendingReceiptItem,
  type PendingReceiptsBannerProps,
  type SideExpiredBannerProps,
} from "./ComposerBanners";
export { ComposerChipsBar, type ComposerChipsBarProps } from "./ComposerChipsBar";
export { ConversationPane, type ConversationPaneProps, type MessageQuoteSelectionPayload } from "./ConversationPane";
export { ElicitationFormCard, type ElicitationFormCardProps } from "./ElicitationFormCard";
export { MediaLightbox, MessageMediaStrip, VideoLightbox, type MediaLightboxProps, type MessageMediaStripProps } from "./MediaLightbox";
export type { ComposerMetricsSnapshot, ContextWindowUsageInput } from "./ComposerFooterBar";
export {
  MessageEditInline,
  type MessageEditDraftChangePayload,
  type MessageEditInlineProps,
  type MessageEditSavePayload,
} from "./MessageEditInline";
export {
  extractEditableMessageDraft,
  serializeEditableMessageDraft,
  type EditableMessageDraft,
  type ExtractEditableMessageDraftOptions,
  type SerializedEditableMessageDraft,
} from "./messageEditDraftModel";
export {
  CompactionDivider,
  CompactionStatusBanner,
  EditedFilesSummaryCard,
  SUBAGENT_VARIANT_COLORS,
  SubagentAvatarIcon,
  SubagentCard,
  ToolCallDetailCard,
  TurnErrorNotice,
  hashSubagentVariant,
  type CompactionStatusBannerProps,
  type EditedFilesSummaryCardProps,
  type SubagentCardProps,
  type ToolCallDetailCardProps,
  type TurnErrorNoticeProps,
} from "./MessageItemViews";
export type { SubagentAvatarIconProps } from "./SubagentAvatarIcon";
export {
  PromptComposer,
  serializePromptDocSignature,
  type PromptComposerFastModeState,
  type PromptComposerProps,
  type PromptEditorBridge,
  type PromptEditorDocSnapshot,
  type PromptEditorHandle,
  type PromptEditorMountOptions,
  type PromptSubmitPayload,
} from "./PromptComposer";
export { QuestionDeckCard, type QuestionDeckCardProps } from "./QuestionDeckCard";
export { QueueSection, type QueueDisplayItem, type QueueSectionProps } from "./QueueSection";
export {
  MessageQuotesBar,
  QuoteSelectionToolbar,
  handleMessageQuotePillClick,
  type FloatingSelectionQuotePayload,
  type MessageQuotePillClickEventLike,
  type MessageQuotesBarProps,
  type QuoteSelectionToolbarProps,
} from "./QuoteSelectionToolbar";
export { StaticUserQuotesBar, type StaticUserQuotesBarProps } from "./StaticUserQuotesBar";
export {
  TURN_PLAN_STATUS_ICON_MAP,
  TurnPlanCard,
  resetTurnPlanViewMemoryForTest,
  type TurnPlanCardProps,
} from "./TurnPlanCard";
export { UserMessageNavRail, type UserMessageNavRailProps } from "./UserMessageNavRail";
export { usePromptComposerHandlers, type UsePromptComposerHandlersOptions } from "./usePromptComposerHandlers";
export * from "./conversationModel";
export {
  DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL,
  buildProseMirrorDoc,
  createProseMirrorPromptBridge,
  createProseMirrorPromptEditor,
  loadProseMirrorPromptModule,
  normalizeExtractedSnapshot,
  type ProseMirrorEditorViewLike,
  type ProseMirrorExtractedFileMention,
  type ProseMirrorExtractedInlineQuote,
  type ProseMirrorExtractedSkill,
  type ProseMirrorExtractedState,
  type ProseMirrorPromptBridgeOptions,
  type ProseMirrorPromptController,
  type ProseMirrorPromptHooks,
  type ProseMirrorPromptModule,
  type ProseMirrorPromptModuleLoader,
} from "./prosemirrorPromptBridge";
