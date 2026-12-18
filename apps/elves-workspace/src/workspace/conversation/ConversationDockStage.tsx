import { cn } from "@elves/ui";
import { ApprovalDock } from "./ApprovalDock";
import { GoalStatusBar, ScheduledMessagesListBar } from "./ComposerAuxBars";
import type { ComposerMetricsSnapshot, ContextWindowUsageInput, ExternalQuotaSummary } from "./ComposerFooterBar";
import type {
  ApprovalDockMode,
  ApprovalRequestItem,
  ComposerAttachmentRef,
  ElicitationRequestItem,
  PromptOptimizationSettings,
  QuestionRequestItem,
  transitionApprovalDockMode,
} from "./conversationModel";
import type { ConversationPaneProps } from "./conversationPaneTypes";
import { CompactionStatusBanner } from "./MessageItemViews";
import { PromptComposer, type PromptSubmitPayload } from "./PromptComposer";
import { type QueueDisplayItem, QueueSection } from "./QueueSection";

/**
 * 预留给协调者统一在 `conversationPaneTypes.ts` / `WorkspaceRootApp.tsx` 接入的可选扩展回调与状态字段：
 * 全部声明为可选，确保未更新 `ConversationPaneProps` 时保持 100% 编译兼容。
 */
export interface ConversationDockStageOptionalExtras {
  readonly onPauseQueued?: (item: QueueDisplayItem) => void;
  readonly onResumeQueued?: (item: QueueDisplayItem) => void;
  readonly queueSendNowSupported?: boolean;
  readonly onRecallLastQueuedMessage?: () => void;
  readonly editingQueued?: boolean;
  readonly onUndoQueuedEdit?: () => void;
  readonly onPreviewAttachmentVideo?: (attachment: ComposerAttachmentRef) => void;
  readonly onCopyImageNotice?: (message: string, isError?: boolean) => void;
  readonly onClearAllQuotes?: () => void;
  readonly onOpenSkillFile?: (path: string) => void;
  readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  readonly onQuotaRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly composerMetrics?: ComposerMetricsSnapshot | null;
  readonly activeTurnDurationMs?: number | null;
  readonly hasBackgroundTasks?: boolean;
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly compacting?: boolean;
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly goalDisabledReason?: string;
  readonly onPickImages?: () => void;
  readonly sendMode?: "steer" | "queue";
  readonly canSteerOnSend?: boolean;
  readonly sendStatusText?: string;
  readonly mobileScrollCollapsed?: boolean;
  readonly hasProject?: boolean;
  readonly loadingSkills?: boolean;
  readonly permissionPendingMode?: string | null;
  readonly permissionEffectiveMode?: string | null;
  readonly supportedPermissionModes?: readonly string[] | null;
  readonly allowBypassPermission?: boolean;
  readonly sessionPermissionsSupported?: boolean;
  readonly promptOptimizationDefaultSystemPrompt?: string;
  readonly onSavePromptOptimizationSettings?: (settings: PromptOptimizationSettings) => void | Promise<void>;
}

export interface ConversationDockStageProps {
  readonly props: ConversationPaneProps & Partial<ConversationDockStageOptionalExtras>;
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

/**
 * 底部文档流停靠区内部内容（C-01 + Q-01 + Q-06，对齐 6072e9be6 composer-dom.js:23-44 & conversation.css:1428-1449）：
 * - `.composer-area` 去除多余 `gap-2`，内边距 `pt-[4px] pb-[calc(20px+var(--safe-area-bottom,0px))] pl-[var(--content-padding-start,24px)] pr-[var(--content-padding-end,24px)] max-[760px]:px-3`，
 *   主面板宽度与居中完全由外层 `--content-padding-start` / `--content-padding-end` 驱动（未开阅读器 50vw 居中，开阅读器列内对称居中）；
 * - 将 Queue / Scheduled / Goal 统一包入 `.composer-context`（`mx-[12px] max-[760px]:mx-[8px] -mb-[1px]`，与 `.composer` 顶部 1px 无缝叠合；空态零占位）；
 * - 问答态启用 `.composer-dock-stage.is-qa-overlap`（收起态附加 `.is-approval-collapsed`），与 `workspace-app.css` Grid `1 / 1` 叠压规则精确联动。
 */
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
  const isSidePane = pane.paneKind === "side";
  const queuedItems = (props.queuedMessages ?? []) as readonly QueueDisplayItem[];
  const scheduledItems = props.scheduledMessages ?? [];
  const showRecovery = Boolean(
    props.queuedEditRecovery && props.queuedEditRecovery.editState !== "committed" && props.queuedEditRecovery.editState !== "canceled",
  );
  const hasComposerContextContent = queuedItems.length > 0 || showRecovery || scheduledItems.length > 0 || Boolean(props.activeGoal);
  const hasQuestions = pane.capabilities.canApprove && effectiveQuestions.length > 0;
  // 对齐 6072e9be6 approval-deck-render.js：仅当问答层与排队/目标/定时消息栏同时存在时才启用 .is-qa-overlap 叠压与浮层阴影
  const isQaOverlap = hasQuestions && hasComposerContextContent;
  const isApprovalCollapsed = currentDockMode !== "card";
  const waitingForForm = effectiveQuestions.length > 0 || effectiveElicitations.length > 0;
  const composerDisabled = Boolean(props.deleting || props.connected === false || pane.capabilities.readOnly || !pane.capabilities.canSend);

  return (
    <div
      data-role="composer-area"
      className={cn(
        "composer-area w-full shrink-0 pt-[4px] pb-[calc(20px+var(--safe-area-bottom,0px))]",
        isSidePane ? "px-3" : "pl-[var(--content-padding-start,24px)] pr-[var(--content-padding-end,24px)] max-[760px]:px-3",
      )}
    >
      <div className="flex w-full min-w-0 flex-col">
        <CompactionStatusBanner
          compaction={props.compactionState}
          showInProgressBanner={props.showCompactionInProgressBanner}
          onCheckReceipt={props.onCheckCompactionReceipt}
          onReload={props.onReloadCompaction}
          onManualUnlock={props.onManualUnlockCompaction}
        />

        {/* Q-01 + Q-06：.composer-dock-stage 承载 .approval-area 与统一 .composer-context，问答态有队列时启用 Grid 1/1 叠压 */}
        <div
          className={cn(
            "composer-dock-stage relative flex min-w-0 flex-col",
            isQaOverlap && "is-qa-overlap",
            isQaOverlap && isApprovalCollapsed && "is-approval-collapsed",
          )}
        >
          {pane.capabilities.canApprove && hasActiveDock ? (
            <div aria-live="polite" aria-label="待处理审批与问答" className="approval-area relative z-[6] min-w-0">
              <ApprovalDock
                approvals={effectiveApprovals}
                questions={effectiveQuestions}
                elicitations={effectiveElicitations}
                requestOrder={props.dockRequestOrder}
                mode={currentDockMode}
                onModeChange={updateDockMode}
                onApproveDecision={props.onApproveDecision}
                onSubmitQuestion={props.onSubmitQuestion}
                onSkipQuestion={props.onSkipQuestion}
                onCancelQuestion={props.onCancelQuestion}
                onSubmitElicitation={props.onSubmitElicitation}
                isMobileViewport={props.isMobileViewport}
                readOnly={pane.capabilities.readOnly}
              />
            </div>
          ) : null}

          {hasComposerContextContent ? (
            <div
              data-role="composer-context"
              className="composer-context mx-[12px] -mb-[1px] flex max-h-[min(32dvh,260px)] flex-col overflow-hidden rounded-t-[14px] rounded-b-none border border-b-0 border-line bg-control max-[760px]:mx-[8px]"
            >
              <QueueSection
                items={queuedItems}
                backend={pane.backend}
                supportsRemoteQueue={props.supportsRemoteQueue}
                supportsQueueSendNow={props.queueSendNowSupported}
                active={props.confirmedRunning === true}
                compacting={props.compacting}
                waitingForForm={waitingForForm}
                readOnly={pane.capabilities.readOnly}
                busy={props.queueBusy}
                recovery={props.queuedEditRecovery}
                onReorderQueued={props.onReorderQueued}
                onEditQueued={props.onEditQueued}
                onSteerQueued={props.onSteerQueued}
                onPauseQueued={props.onPauseQueued}
                onResumeQueued={props.onResumeQueued}
                onDeleteQueued={props.onDeleteQueued}
                onCheckQueuedEdit={props.onCheckQueuedEdit}
                onCopyRecoveryDraft={props.onCopyRecoveryDraft}
                onResumeQueuedEdit={props.onResumeQueuedEdit}
                onDismissQueuedEdit={props.onDismissQueuedEdit}
                onManualUnlockQueuedEdit={props.onManualUnlockQueuedEdit}
              />

              <ScheduledMessagesListBar
                items={scheduledItems}
                disabled={composerDisabled}
                embedded
                onEditScheduled={props.onEditScheduledMessage}
                onCancelScheduled={props.onCancelScheduledMessage}
              />

              <GoalStatusBar
                goal={props.activeGoal}
                disabled={composerDisabled}
                embedded
                onPause={props.onPauseGoal}
                onResume={props.onResumeGoal}
                onEdit={props.onEditGoal}
                onCancel={props.onCancelGoal}
              />
            </div>
          ) : null}
        </div>

        {pane.capabilities.canSend ? (
          <PromptComposer
            paneId={pane.paneId}
            isSidePane={isSidePane}
            backend={pane.backend}
            capabilities={pane.capabilities}
            suppressTopContextBars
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
            onClearAllQuotes={props.onClearAllQuotes}
            onJumpToQuoteSource={props.onJumpToQuoteSource}
            onRemoveAttachment={props.onRemoveAttachment}
            onAddAttachments={props.onAddAttachments}
            onPreviewAttachmentImage={onPreviewAttachmentImage}
            onPreviewAttachmentVideo={props.onPreviewAttachmentVideo}
            onCopyImageNotice={props.onCopyImageNotice}
            onOpenSkillFile={props.onOpenSkillFile}
            onOpenFileMention={props.onOpenFileMention}
            onClearGoalMode={props.onClearGoalMode}
            onClearScheduledAt={props.onClearScheduledAt}
            onSetScheduledAt={props.onSetScheduledAt}
            onEditorSnapshotSync={props.onEditorSnapshotSync}
            editorHandleRef={props.composerEditorHandleRef}
            models={props.models}
            selectedModelId={props.selectedModelId}
            onModelChange={props.onModelChange}
            reasoningEffort={props.reasoningEffort}
            onReasoningEffortChange={props.onReasoningEffortChange}
            allowUltraEffort={props.allowUltraEffort}
            permissionMode={props.permissionMode}
            onPermissionModeChange={props.onPermissionModeChange}
            permissionPendingMode={props.permissionPendingMode}
            permissionEffectiveMode={props.permissionEffectiveMode}
            supportedPermissionModes={props.supportedPermissionModes}
            allowBypassPermission={props.allowBypassPermission}
            sessionPermissionsSupported={props.sessionPermissionsSupported}
            tokenUsage={props.tokenUsage}
            contextWindowInfo={props.contextWindowInfo}
            composerMetrics={props.composerMetrics}
            activeTurnDurationMs={props.activeTurnDurationMs}
            confirmedRunning={props.confirmedRunning}
            pendingLaunchToken={props.pendingLaunchToken}
            activeLaunchToken={props.activeLaunchToken}
            hasStaleQueueOnly={props.hasStaleQueueOnly}
            sending={props.sending}
            sendShortcut={props.sendShortcut}
            sendMode={props.sendMode}
            canSteerOnSend={props.canSteerOnSend}
            sendStatusText={props.sendStatusText}
            compactForDock={compactComposerForDock}
            mobileScrollCollapsed={props.mobileScrollCollapsed}
            placeholder={props.composerPlaceholder}
            connected={props.connected}
            deleting={props.deleting}
            compacting={props.compacting}
            editingQueued={props.editingQueued}
            onUndoQueuedEdit={props.onUndoQueuedEdit}
            onRecallLastQueuedMessage={props.onRecallLastQueuedMessage}
            hasBackgroundTasks={props.hasBackgroundTasks}
            hasProject={props.hasProject}
            loadingSkills={props.loadingSkills}
            canCompact={props.canCompact}
            compactionDisabled={props.compactionDisabled}
            onTriggerCompaction={props.onTriggerCompaction}
            onToggleGoalMode={props.onToggleGoalMode}
            goalDisabledReason={props.goalDisabledReason}
            onPickImages={props.onPickImages}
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
            externalWriterReleaseConfirmDescription={props.externalWriterReleaseConfirmDescription}
            externalWriterButtonVariant={props.externalWriterButtonVariant}
            semanticIds={props.pane.paneKind === "main"}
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
            promptOptimizationDefaultSystemPrompt={props.promptOptimizationDefaultSystemPrompt}
            onTriggerPromptOptimization={props.onTriggerPromptOptimization}
            onCancelPromptOptimization={props.onCancelPromptOptimization}
            onUndoPromptOptimization={props.onUndoPromptOptimization}
            onUpdatePromptOptimizationSettings={props.onUpdatePromptOptimizationSettings}
            onSavePromptOptimizationSettings={props.onSavePromptOptimizationSettings}
            fastMode={props.fastMode}
            onToggleFastMode={props.onToggleFastMode}
            quotaSummary={props.quotaSummary as ExternalQuotaSummary | null | undefined}
            onQuotaRefresh={props.onQuotaRefresh}
          />
        ) : null}
      </div>
    </div>
  );
}
