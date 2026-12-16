import { ApprovalDock } from "./ApprovalDock";
import type {
  ApprovalDockMode,
  ApprovalRequestItem,
  ComposerAttachmentRef,
  ElicitationRequestItem,
  QuestionRequestItem,
  transitionApprovalDockMode,
} from "./conversationModel";
import type { ConversationPaneProps } from "./conversationPaneTypes";
import { CompactionStatusBanner } from "./MessageItemViews";
import { PromptComposer, type PromptSubmitPayload } from "./PromptComposer";
import { QueueSection } from "./QueueSection";

export interface ConversationDockStageProps {
  readonly props: ConversationPaneProps;
  readonly currentDockMode: ApprovalDockMode;
  readonly updateDockMode: (nextMode: ApprovalDockMode) => void;
  readonly dispatchDockEvent: (event: Parameters<typeof transitionApprovalDockMode>[1]) => void;
  readonly effectiveApprovals: readonly ApprovalRequestItem[];
  readonly effectiveQuestions: readonly QuestionRequestItem[];
  readonly effectiveElicitations: readonly ElicitationRequestItem[];
  readonly hasActiveDock: boolean;
  readonly compactComposerForDock: boolean;
  readonly onSubmitPrompt: (payload: PromptSubmitPayload) => void;
  readonly onPreviewAttachmentImage: (attachment: ComposerAttachmentRef) => void;
}

/** 底部文档流停靠区内部内容：上下文压缩状态横幅、排队消息区、三态审批/提问/MCP Elicitation 停靠卡片与输入区。 */
export function ConversationDockStage({
  props,
  currentDockMode,
  updateDockMode,
  dispatchDockEvent,
  effectiveApprovals,
  effectiveQuestions,
  effectiveElicitations,
  hasActiveDock,
  compactComposerForDock,
  onSubmitPrompt,
  onPreviewAttachmentImage,
}: ConversationDockStageProps) {
  const { pane } = props;

  return (
    <>
      <CompactionStatusBanner
        compaction={props.compactionState}
        showInProgressBanner={props.showCompactionInProgressBanner}
        onCheckReceipt={props.onCheckCompactionReceipt}
        onReload={props.onReloadCompaction}
        onManualUnlock={props.onManualUnlockCompaction}
      />

      <QueueSection
        items={props.queuedMessages ?? []}
        backend={pane.backend}
        supportsRemoteQueue={props.supportsRemoteQueue}
        readOnly={pane.capabilities.readOnly}
        busy={props.queueBusy}
        recovery={props.queuedEditRecovery}
        onReorderQueued={props.onReorderQueued}
        onEditQueued={props.onEditQueued}
        onSteerQueued={props.onSteerQueued}
        onDeleteQueued={props.onDeleteQueued}
        onCheckQueuedEdit={props.onCheckQueuedEdit}
        onCopyRecoveryDraft={props.onCopyRecoveryDraft}
        onResumeQueuedEdit={props.onResumeQueuedEdit}
        onDismissQueuedEdit={props.onDismissQueuedEdit}
        onManualUnlockQueuedEdit={props.onManualUnlockQueuedEdit}
      />

      {pane.capabilities.canApprove ? (
        <ApprovalDock
          approvals={effectiveApprovals}
          questions={effectiveQuestions}
          elicitations={effectiveElicitations}
          mode={currentDockMode}
          onModeChange={updateDockMode}
          onApproveDecision={props.onApproveDecision}
          onSubmitQuestion={props.onSubmitQuestion}
          onCancelQuestion={props.onCancelQuestion}
          onSubmitElicitation={props.onSubmitElicitation}
          isMobileViewport={props.isMobileViewport}
          readOnly={pane.capabilities.readOnly}
        />
      ) : null}

      {pane.capabilities.canSend ? (
        <PromptComposer
          backend={pane.backend}
          capabilities={pane.capabilities}
          text={props.composerText ?? ""}
          onTextChange={nextText => props.onComposerTextChange?.(nextText)}
          fileMentions={props.fileMentions}
          skills={props.skills}
          inlineQuotes={props.inlineQuotes}
          quotes={props.quotes}
          attachments={props.attachments}
          stagedImageDowngradeNote={props.stagedImageDowngradeNote}
          goalMode={props.goalMode}
          scheduledAtMs={props.scheduledAtMs}
          onRemoveFileMention={props.onRemoveFileMention}
          onRemoveSkill={props.onRemoveSkill}
          onRemoveInlineQuote={props.onRemoveInlineQuote}
          onRemoveQuote={props.onRemoveQuote}
          onJumpToQuoteSource={props.onJumpToQuoteSource}
          onRemoveAttachment={props.onRemoveAttachment}
          onAddAttachments={props.onAddAttachments}
          onPreviewAttachmentImage={onPreviewAttachmentImage}
          onClearGoalMode={props.onClearGoalMode}
          onClearScheduledAt={props.onClearScheduledAt}
          onSetScheduledAt={props.onSetScheduledAt}
          onEditorSnapshotSync={props.onEditorSnapshotSync}
          models={props.models}
          selectedModelId={props.selectedModelId}
          onModelChange={props.onModelChange}
          reasoningEffort={props.reasoningEffort}
          onReasoningEffortChange={props.onReasoningEffortChange}
          allowUltraEffort={props.allowUltraEffort}
          permissionMode={props.permissionMode}
          onPermissionModeChange={props.onPermissionModeChange}
          tokenUsage={props.tokenUsage}
          confirmedRunning={props.confirmedRunning}
          pendingLaunchToken={props.pendingLaunchToken}
          activeLaunchToken={props.activeLaunchToken}
          hasStaleQueueOnly={props.hasStaleQueueOnly}
          sending={props.sending}
          sendShortcut={props.sendShortcut}
          compactForDock={compactComposerForDock}
          placeholder={props.composerPlaceholder}
          onSubmit={onSubmitPrompt}
          onStop={props.onStopRun}
          onComposerFocusIntent={() => {
            if (hasActiveDock) dispatchDockEvent("composer-focus");
          }}
          createPromptEditor={props.createPromptEditor}
          creating={props.creating}
          projects={props.projects}
          selectedProjectId={props.selectedProjectId}
          onProjectChange={props.onProjectChange}
          gitBranch={props.gitBranch}
          instances={props.instances}
          selectedInstanceId={props.selectedInstanceId}
          onInstanceChange={props.onInstanceChange}
          externalWriter={props.externalWriter}
          externalWriterDescription={props.externalWriterDescription}
          canReleaseExternalWriter={props.canReleaseExternalWriter}
          externalWriterRetrying={props.externalWriterRetrying}
          externalWriterReleasing={props.externalWriterReleasing}
          onRetryExternalWriter={props.onRetryExternalWriter}
          onReleaseExternalWriter={props.onReleaseExternalWriter}
          sideExpiredMode={props.sideExpiredMode}
          pendingReceipts={props.pendingReceipts}
          onCheckPendingReceipt={props.onCheckPendingReceipt}
          onManualConfirmPendingReceipt={props.onManualConfirmPendingReceipt}
          onGiveUpPendingReceipt={props.onGiveUpPendingReceipt}
          slashItems={props.slashItems}
          workspaceFiles={props.workspaceFiles}
          loadingWorkspaceFiles={props.loadingWorkspaceFiles}
          onSearchWorkspaceFiles={props.onSearchWorkspaceFiles}
          onExecuteSlashCommand={props.onExecuteSlashCommand}
          onSelectSkillItem={props.onSelectSkillItem}
          onSelectFileMentionItem={props.onSelectFileMentionItem}
          scheduledMessages={props.scheduledMessages}
          onEditScheduledMessage={props.onEditScheduledMessage}
          onCancelScheduledMessage={props.onCancelScheduledMessage}
          activeGoal={props.activeGoal}
          onPauseGoal={props.onPauseGoal}
          onResumeGoal={props.onResumeGoal}
          onEditGoal={props.onEditGoal}
          onCancelGoal={props.onCancelGoal}
          promptOptimization={props.promptOptimization}
          onTriggerPromptOptimization={props.onTriggerPromptOptimization}
          onCancelPromptOptimization={props.onCancelPromptOptimization}
          onUndoPromptOptimization={props.onUndoPromptOptimization}
          onUpdatePromptOptimizationSettings={props.onUpdatePromptOptimizationSettings}
          fastMode={props.fastMode}
          onToggleFastMode={props.onToggleFastMode}
          quotaSummary={props.quotaSummary}
        />
      ) : null}
    </>
  );
}
