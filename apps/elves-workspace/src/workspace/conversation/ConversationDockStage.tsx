import { Button, cn } from "@elves/ui";
import { type ComponentProps, type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { buildComposerGuardSnapshot, evaluateComposerGuards } from "../../../../../assets/harness/core/action-guards.js";
import { fitFloatingApprovalArea } from "../../protocol/composer/composer-rules";
import { enrichComposerMetricsWithTurnTimings } from "../../protocol/composer/metrics";
import { useThreadStructure } from "../../stores/threadStructure";
import { useMainComposerMetrics, useMainQuotaSummary, useMainSideMenuState, useMainSkillsState } from "../../stores/workspaceAuxStore";
import type { RelatedOperationBannerItem, RelatedOperationRecord } from "../runtime/relatedOperationController";
import { ApprovalDock } from "./ApprovalDock";
import { GoalComposerRecoveryBanner } from "./ComposerAuxBars";
import { ClaudeGoalNoticeBanner } from "./ComposerBanners";
import { type ComposerMetricsSnapshot, type ExternalQuotaSummary, resolveComposerFooterVisibility } from "./ComposerFooterBar";
import type { SlashAutocompleteItem } from "./composerAutocompleteModel";
import { resolveActiveTurnDurationInfo, resolveComposerHasBackgroundTasks } from "./conversationCoreModelHelpers";
import {
  APPROVAL_OUTSIDE_EXEMPT_SELECTOR,
  type ConversationDockStageOptionalExtras,
  DockComposerContextBar,
  type QuestionOptionDisplay,
  QuestionOptionLabelContent,
  QuestionRecBadge,
  attachApprovalComposerFocusListeners,
  createApprovalComposerFocusOverlayDescriptor,
  focusInvalidElicitationField,
  focusPromptEditorWithGuard,
  formatQuestionOptionAriaLabel,
  isApprovalOutsideClickExempt,
  resizePromptEditorInput,
  resolveDockHasBackgroundTasks,
  shouldRestoreApprovalFromMessageClick,
  splitQuestionOptionDisplay,
  useDockSlashCommands,
} from "./ConversationDockStageParts";
import type {
  ApprovalDockMode,
  ApprovalRequestItem,
  ComposerAttachmentRef,
  ElicitationRequestItem,
  QuestionRequestItem,
  TopQuoteCard,
  transitionApprovalDockMode,
} from "./conversationModel";
import type { ConversationPaneProps } from "./conversationPaneTypes";
import { CompactionStatusBanner } from "./MessageItemViews";
import { PromptComposer, type PromptSubmitPayload } from "./PromptComposer";
import type { QueueDisplayItem } from "./QueueSection";

export {
  APPROVAL_OUTSIDE_EXEMPT_SELECTOR,
  QuestionOptionLabelContent,
  QuestionRecBadge,
  attachApprovalComposerFocusListeners,
  createApprovalComposerFocusOverlayDescriptor,
  focusInvalidElicitationField,
  focusPromptEditorWithGuard,
  formatQuestionOptionAriaLabel,
  isApprovalOutsideClickExempt,
  resizePromptEditorInput,
  resolveDockHasBackgroundTasks,
  shouldRestoreApprovalFromMessageClick,
  splitQuestionOptionDisplay,
};
export type { ConversationDockStageOptionalExtras, QuestionOptionDisplay };

export interface ApprovalAreaViewportFitOptions {
  readonly containerTop?: number;
  readonly clearWhenEmpty?: boolean;
}

const EMPTY_SCHEDULED_ITEMS: NonNullable<ConversationPaneProps["scheduledMessages"]> = Object.freeze([]);
const NOOP_UNSUBSCRIBE = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUBSCRIBE;

function sameScheduledItemsList(
  prev: NonNullable<ConversationPaneProps["scheduledMessages"]>,
  next: NonNullable<ConversationPaneProps["scheduledMessages"]>,
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

/** 阶段 2-3：主面板停靠区独立订阅当前会话的定时消息，不再由根组件持有 scheduledMsgState 导致每次接口返回整页重算。 */
function useDockScheduledMessages(
  explicitItems: ConversationPaneProps["scheduledMessages"],
  controller: ConversationPaneProps["scheduledMessagesController"],
  threadId: string | null | undefined,
  creating: boolean,
): NonNullable<ConversationPaneProps["scheduledMessages"]> {
  const activeCtrl = !creating && controller ? controller : null;
  const cachedRef = useRef<NonNullable<ConversationPaneProps["scheduledMessages"]>>(EMPTY_SCHEDULED_ITEMS);
  const subscribe = useCallback((listener: () => void) => (activeCtrl ? activeCtrl.subscribe(listener) : NOOP_UNSUBSCRIBE), [activeCtrl]);
  const getSnapshot = useCallback(() => {
    if (!activeCtrl) return EMPTY_SCHEDULED_ITEMS;
    const raw = activeCtrl.getItemsForThread(threadId ?? null);
    const next = raw.length === 0 ? EMPTY_SCHEDULED_ITEMS : raw;
    if (sameScheduledItemsList(cachedRef.current, next)) return cachedRef.current;
    cachedRef.current = next;
    return next;
  }, [activeCtrl, threadId]);
  const subscribed = useSyncExternalStore(activeCtrl ? subscribe : NOOP_SUBSCRIBE, getSnapshot, () => EMPTY_SCHEDULED_ITEMS);
  return activeCtrl ? subscribed : (explicitItems ?? EMPTY_SCHEDULED_ITEMS);
}

/** 阶段 2-3：主面板停靠区独立消费技能列表、Token 指标与每秒跳秒、外部额度与后台任务指示，彻底隔绝根组件整页重算。 */
function useDockMainAuxProps(props: ConversationPaneProps & Partial<ConversationDockStageOptionalExtras>) {
  const useMainAux = props.useMainAuxStore === true && props.pane.paneKind === "main";
  const skillsState = useMainSkillsState(useMainAux);
  const rawMainMetrics = useMainComposerMetrics(props.creating ? null : props.pane.threadId, useMainAux);
  const mainQuotaSummary = useMainQuotaSummary(useMainAux);
  const mainSideMenu = useMainSideMenuState(useMainAux);
  const threadStructure = useThreadStructure(useMainAux && !props.creating ? props.pane.threadId : null);
  const isRunning = props.confirmedRunning === true || props.isStreaming === true;
  const threadCompactionLocked = Boolean(threadStructure?.compaction?.active && !threadStructure.compaction.completed);
  const mainComposerMetrics = useMemo<ComposerMetricsSnapshot | null>(() => {
    if (!useMainAux) return null;
    const turns = props.creating ? undefined : (threadStructure?.turns as readonly Readonly<Record<string, unknown>>[] | undefined);
    return enrichComposerMetricsWithTurnTimings(rawMainMetrics as Record<string, unknown> | null, turns, {
      isRunning,
      thread: (threadStructure?.thread as Record<string, unknown> | undefined) ?? null,
      compactionLocked: threadCompactionLocked,
    }) as ComposerMetricsSnapshot | null;
  }, [isRunning, props.creating, rawMainMetrics, threadCompactionLocked, threadStructure?.thread, threadStructure?.turns, useMainAux]);

  const [activeTurnDurationNowMs, setActiveTurnDurationNowMs] = useState(() => Date.now());
  const activeTurnDurationInfo = useMemo(() => {
    if (!useMainAux || !mainComposerMetrics) return null;
    const turns = props.creating ? undefined : (threadStructure?.turns as readonly Readonly<Record<string, unknown>>[] | undefined);
    return resolveActiveTurnDurationInfo(mainComposerMetrics as Readonly<Record<string, unknown>>, turns, isRunning, {
      thread: (threadStructure?.thread as Record<string, unknown> | undefined) ?? null,
      compactionLocked: threadCompactionLocked,
      now: activeTurnDurationNowMs,
    });
  }, [
    activeTurnDurationNowMs,
    isRunning,
    mainComposerMetrics,
    props.creating,
    threadCompactionLocked,
    threadStructure?.thread,
    threadStructure?.turns,
    useMainAux,
  ]);

  useEffect(() => {
    if (!useMainAux || !activeTurnDurationInfo?.live || props.connected === false) return;
    setActiveTurnDurationNowMs(Date.now());
    const timer = globalThis.setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) {
        setActiveTurnDurationNowMs(Date.now());
      }
    }, 1000);
    return () => globalThis.clearInterval(timer);
  }, [activeTurnDurationInfo?.live, props.connected, useMainAux]);

  const effectiveHasBackgroundTasks = useMemo(() => {
    if (!useMainAux || !props.mainBackgroundTasksContext) return undefined;
    const ctx = props.mainBackgroundTasksContext;
    if (!ctx.enabled) return false;
    const ownerId = ctx.sideMenuOwnerThreadId;
    const matchedSnap = ownerId && mainSideMenu.snapshot?.threadId === ownerId ? mainSideMenu.snapshot : null;
    const matchedSynced = ownerId && mainSideMenu.ownerThreadId === ownerId ? mainSideMenu.syncedBackgroundTasks : null;
    return resolveComposerHasBackgroundTasks({
      creating: props.creating === true,
      connected: props.connected !== false,
      selectedThreadId: props.pane.threadId ?? null,
      thread: ctx.thread,
      sessionCapabilities: ctx.sessionCapabilities,
      sideMenuBackgroundTasks: matchedSynced ?? matchedSnap?.backgroundTasks ?? null,
      sideMenuThreadId: matchedSnap?.threadId ?? (matchedSynced !== null ? ownerId : null),
    });
  }, [
    mainSideMenu.ownerThreadId,
    mainSideMenu.snapshot,
    mainSideMenu.syncedBackgroundTasks,
    props.connected,
    props.creating,
    props.mainBackgroundTasksContext,
    props.pane.threadId,
    useMainAux,
  ]);

  return {
    useMainAux,
    slashItems: useMainAux ? skillsState.items : props.slashItems,
    loadingSkills: useMainAux ? skillsState.loading : props.loadingSkills,
    slashErrorMessage: useMainAux ? skillsState.errorMessage : props.slashErrorMessage,
    composerMetrics: useMainAux ? mainComposerMetrics : props.composerMetrics,
    activeTurnDurationMs: useMainAux ? (activeTurnDurationInfo?.durationMs ?? null) : props.activeTurnDurationMs,
    quotaSummary: useMainAux ? (props.mainBackgroundTasksContext?.hideQuotaSummary ? null : mainQuotaSummary) : props.quotaSummary,
    hasBackgroundTasks: useMainAux && effectiveHasBackgroundTasks !== undefined ? effectiveHasBackgroundTasks : props.hasBackgroundTasks,
  };
}

// 按 6072e9be6 恢复（LP-0235 / LP-0077）：旧位置 assets/harness/features/composer/composer-rules.js:1382-1410 & 08-reconnect-side-drafts.case.mjs:5236
// 文档流 .composer-dock-stage 随 visualViewport 与 innerHeight 动态收窄 --approval-available-height（保底 120px）与 --approval-lift: 0px，
// 普通审批扣减队列高度，问答叠压（is-qa-overlap）释放队列扣减，保留正文阅读空间。
export function syncApprovalAreaViewportFit(root: unknown, options: ApprovalAreaViewportFitOptions = {}): void {
  let resolvedContainerTop = options.containerTop;
  if (resolvedContainerTop === undefined && root && typeof root === "object") {
    const el = root as { readonly closest?: (selector: string) => { readonly getBoundingClientRect?: () => { readonly top?: number } } | null };
    const host = el.closest?.(".conversation-pane, .workspace-main") ?? null;
    const top = host?.getBoundingClientRect?.().top;
    if (typeof top === "number" && Number.isFinite(top)) {
      resolvedContainerTop = top;
    }
  }
  fitFloatingApprovalArea(root, resolvedContainerTop !== undefined ? { ...options, containerTop: resolvedContainerTop } : options);
}

export function attachApprovalAreaViewportFit(root: HTMLElement | null, options: ApprovalAreaViewportFitOptions = {}): () => void {
  if (!root || typeof window === "undefined") return () => {};
  const run = () => {
    syncApprovalAreaViewportFit(root, options);
  };
  run();
  const vv = window.visualViewport;
  window.addEventListener("resize", run);
  vv?.addEventListener?.("resize", run);
  vv?.addEventListener?.("scroll", run);
  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver(() => {
      run();
    });
    const stage = root.parentElement;
    if (stage) {
      observer.observe(stage);
      const queueContext = stage.querySelector?.(".composer-context");
      if (queueContext) observer.observe(queueContext);
    }
    const composerArea = stage?.closest?.(".composer-area");
    if (composerArea && composerArea !== stage) observer.observe(composerArea);
  }
  return () => {
    window.removeEventListener("resize", run);
    vv?.removeEventListener?.("resize", run);
    vv?.removeEventListener?.("scroll", run);
    observer?.disconnect();
  };
}

/**
 * 按 6072e9be6 恢复（LP-0405）：旧位置 assets/harness/core/action-guards.js:1015；
 * 为主/侧边底部停靠区与输入区构造集中式 action-guards 门禁快照与全套裁决结果（排除 W1 定时发送）。
 */
export function resolveDockStageActionGuards(input: {
  readonly pane: ConversationPaneProps["pane"];
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly creating?: boolean;
  readonly confirmedRunning?: boolean | "unknown" | null;
  readonly compacting?: boolean;
  readonly sending?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly queuedEditState?: "starting" | "editing" | "" | null;
  readonly permissionsSaving?: boolean;
  readonly fastSaving?: boolean;
  readonly quotaLimited?: boolean;
  readonly instanceDisabled?: boolean;
  readonly externalWriter?: boolean;
  readonly sideExpiredMode?: boolean | string | null;
  readonly pendingReceipts?: readonly { readonly kind?: string }[];
  readonly goalMode?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly supportsScheduled?: boolean;
  readonly hasDraft?: boolean;
  readonly queuedCount?: number;
}) {
  const isSidePane = input.pane.paneKind === "side";
  const isTemporarySideThread = isSidePane && !input.pane.capabilities.canUseGoalAndSchedule;
  const hasRealPending = (input.pendingReceipts ?? []).some(item => item.kind !== "failed_recovery" && item.kind !== "instance_disabled");
  const validScheduledAt =
    typeof input.scheduledAtMs === "number" && Number.isFinite(input.scheduledAtMs) && input.scheduledAtMs > 0 ? input.scheduledAtMs : null;
  const effectiveSupportsScheduled =
    !isTemporarySideThread && (input.supportsScheduled !== undefined ? input.supportsScheduled === true : input.pane.capabilities.canUseGoalAndSchedule);
  const disabledReceipt = (input.pendingReceipts ?? []).find(
    (item): item is { readonly kind?: string; readonly guardReason?: string } => item.kind === "instance_disabled",
  );
  const snapshot = buildComposerGuardSnapshot({
    threadId: input.creating ? null : input.pane.threadId,
    connected: input.connected !== false,
    instanceEnabled: input.instanceDisabled !== true,
    instanceDisabledReason: disabledReceipt?.guardReason,
    readOnly: input.pane.capabilities.readOnly || !input.pane.capabilities.canSend,
    ownedElsewhere: input.externalWriter === true,
    closed: Boolean(input.sideExpiredMode),
    deleting: input.deleting === true,
    creating: input.creating === true,
    hasThread: !input.creating && Boolean(input.pane.threadId),
    backend: input.pane.backend,
    running: input.confirmedRunning === true,
    compacting: input.compacting === true,
    busySending: input.sending === true,
    pendingReceipt: hasRealPending,
    quotaLimited: input.quotaLimited === true,
    hasQueuedMessages: (input.queuedCount ?? 0) > 0,
    queuedCount: input.queuedCount ?? 0,
    goalMode: input.goalMode === true,
    scheduling: validScheduledAt !== null,
    scheduledAtMs: validScheduledAt,
    editingMessage: input.editingMessage === true,
    editingQueued: input.editingQueued === true,
    editingQueuedLoading: input.queuedEditState === "starting",
    isSideThread: isSidePane,
    isTemporarySideThread,
    // 按 6072e9be6 恢复（LP-0085 C2-0035）：旧位置 scripts/conversation-pane-dom.test.mjs:618-659；仅对临时侧边屏蔽目标模式，持久侧边放行。
    supportsGoal: !isTemporarySideThread && input.pane.capabilities.canUseGoalAndSchedule,
    // 按 6072e9be6 恢复（Wave 2：LP-0103 / LP-0123 / LP-0126 / LP-0478 / LP-0531）：聊天定时发送按服务端真实能力门控，不再硬编码关闭。
    supportsScheduled: effectiveSupportsScheduled,
    hasDraft: input.hasDraft !== false,
    permissionsSaving: input.permissionsSaving === true,
    fastSaving: input.fastSaving === true,
  });
  return evaluateComposerGuards(snapshot);
}

export interface RelatedOperationStatusBannersProps {
  readonly banners?: readonly RelatedOperationBannerItem[] | null;
  readonly onCheck?: (record: RelatedOperationRecord) => void | Promise<void>;
  readonly onClear?: (record: RelatedOperationRecord) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0683）：旧位置 assets/harness/features/session/related.js:1265-1305（renderRelatedOperationStatus）。
 * 在主会话输入区上方展示侧边会话创建/关闭待确认横幅，非终态仅允许「查回执」，仅终态 unknown 开放「已核对，解除锁定」。
 */
export function RelatedOperationStatusBanners({ banners, onCheck, onClear }: RelatedOperationStatusBannersProps) {
  if (!banners || banners.length === 0) return null;
  return (
    <>
      {banners.map(banner => (
        <div
          key={banner.key}
          role="status"
          data-role="related-operation-banner"
          className="pending-banner mb-1.5 flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-control px-3 py-1.5 text-[12px] leading-[1.45] text-fg-secondary"
        >
          <span className="min-w-0 flex-1">{banner.text}</span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="text"
              size="sm"
              compact
              aria-label={banner.checkButton.ariaLabel}
              disabled={banner.checkButton.disabled}
              onClick={() => void onCheck?.(banner.record)}
            >
              {banner.checkButton.label}
            </Button>
            {banner.clearButton ? (
              <Button
                type="button"
                variant="text"
                size="sm"
                compact
                aria-label={banner.clearButton.ariaLabel}
                disabled={banner.clearButton.disabled}
                onClick={() => onClear?.(banner.record)}
              >
                {banner.clearButton.label}
              </Button>
            ) : null}
          </div>
        </div>
      ))}
    </>
  );
}

function buildDockPromptComposerBaseProps(params: {
  readonly props: ConversationPaneProps & Partial<ConversationDockStageOptionalExtras>;
  readonly isSidePane: boolean;
  readonly compactComposerForDock: boolean;
  readonly dockGuards: ReturnType<typeof resolveDockStageActionGuards>;
  readonly effectiveGoalDisabledReason: string;
  readonly effectiveSlashItems: readonly SlashAutocompleteItem[];
  readonly handleExecuteSlashCommand: (item: SlashAutocompleteItem) => void;
  readonly hasActiveDock: boolean;
  readonly dispatchDockEvent: (event: Parameters<typeof transitionApprovalDockMode>[1]) => void;
  readonly onSubmitPrompt: (payload: PromptSubmitPayload) => void;
  readonly onPreviewAttachmentImage: (attachment: ComposerAttachmentRef) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
}): Omit<ComponentProps<typeof PromptComposer>, "onPreviewAttachmentVideo" | "onPermissionOpenIntent" | "hasBackgroundTasks"> {
  const {
    props,
    isSidePane,
    compactComposerForDock,
    dockGuards,
    effectiveGoalDisabledReason,
    effectiveSlashItems,
    handleExecuteSlashCommand,
    hasActiveDock,
    dispatchDockEvent,
    onSubmitPrompt,
    onPreviewAttachmentImage,
    onJumpToQuoteSource,
  } = params;
  const { pane } = props;
  return {
    paneId: pane.paneId,
    isSidePane,
    backend: pane.backend,
    capabilities: pane.capabilities,
    suppressTopContextBars: true,
    inlineNewChatTop:
      Boolean(props.creating) && Boolean(props.goalComposerRecovery?.model || (props.relatedOperationBanners?.length ?? 0) > 0 || props.claudeGoalNotice),
    text: props.composerText ?? "",
    onTextChange: nextText => props.onComposerTextChange?.(nextText),
    fileMentions: props.fileMentions,
    skills: props.skills,
    inlineQuotes: props.inlineQuotes,
    quotes: props.quotes,
    attachments: props.attachments,
    stagedImageDowngradeNote: props.stagedImageDowngradeNote,
    goalMode: props.goalMode,
    scheduledAtMs: props.scheduledAtMs,
    compactMode: props.compactMode,
    onRemoveFileMention: props.onRemoveFileMention,
    onRemoveSkill: props.onRemoveSkill,
    onRemoveInlineQuote: props.onRemoveInlineQuote,
    onRemoveQuote: props.onRemoveQuote,
    onClearAllQuotes: props.onClearAllQuotes,
    onJumpToQuoteSource: onJumpToQuoteSource ?? props.onJumpToQuoteSource,
    onRemoveAttachment: props.onRemoveAttachment,
    onAddAttachments: props.onAddAttachments,
    onPreviewAttachmentImage,
    onCopyImageNotice: props.onCopyImageNotice,
    onOpenSkillFile: props.onOpenSkillFile,
    onOpenFileMention: props.onOpenFileMention,
    onClearGoalMode: props.onClearGoalMode,
    onClearScheduledAt: props.onClearScheduledAt,
    onClearCompactMode: props.onClearCompactMode,
    onSetScheduledAt: props.onSetScheduledAt,
    onEditorSnapshotSync: props.onEditorSnapshotSync,
    onComposerBlur: props.onComposerBlur,
    onComposerCompositionChange: props.onComposerCompositionChange,
    editorHandleRef: props.composerEditorHandleRef,
    models: props.models,
    selectedModelId: props.selectedModelId,
    onModelChange: props.onModelChange,
    reasoningEffort: props.reasoningEffort,
    onReasoningEffortChange: props.onReasoningEffortChange,
    allowUltraEffort: props.allowUltraEffort,
    permissionMode: props.permissionMode,
    onPermissionModeChange: props.onPermissionModeChange,
    permissionPendingMode: props.permissionPendingMode,
    permissionEffectiveMode: props.permissionEffectiveMode,
    permissionPendingReason: props.permissionPendingReason,
    permissionCatalogError: props.permissionCatalogError,
    supportedPermissionModes: props.supportedPermissionModes,
    allowBypassPermission: props.allowBypassPermission,
    sessionPermissionsSupported: props.sessionPermissionsSupported,
    tokenUsage: props.tokenUsage,
    contextWindowInfo: props.contextWindowInfo,
    composerMetrics: props.composerMetrics,
    activeTurnDurationMs: props.activeTurnDurationMs,
    confirmedRunning: props.confirmedRunning,
    pendingLaunchToken: props.pendingLaunchToken,
    activeLaunchToken: props.activeLaunchToken,
    hasStaleQueueOnly: props.hasStaleQueueOnly,
    sending: props.sending,
    sendShortcut: props.sendShortcut,
    sendMode: props.sendMode,
    canSteerOnSend: props.canSteerOnSend,
    sendStatusText: props.sendStatusText,
    compactForDock: compactComposerForDock,
    mobileScrollCollapsed: props.mobileScrollCollapsed,
    placeholder: props.composerPlaceholder,
    connected: props.connected,
    deleting: props.deleting,
    compacting: props.compacting,
    compactionInProgress: props.compactionInProgress,
    compactionSendReason: props.compactionSendReason,
    editingMessage: props.editingMessage,
    editingQueued: props.editingQueued,
    editingQueuedRecord: props.editingQueuedRecord,
    queuedEditState: props.queuedEditState,
    permissionsSaving: props.permissionsSaving,
    fastSaving: props.fastSaving ?? props.fastMode?.saving === true,
    quotaLimited: props.quotaLimited,
    guards: dockGuards,
    guardSnapshot: dockGuards.snapshot,
    activeEditId: props.activeEditId,
    pendingEditRequest: props.pendingEditRequest,
    onUndoQueuedEdit: props.onUndoQueuedEdit,
    onRecallLastQueuedMessage: props.onRecallLastQueuedMessage,
    hasProject: props.hasProject,
    loadingSkills: props.loadingSkills,
    slashErrorMessage: props.slashErrorMessage,
    canCompact: props.canCompact,
    compactionDisabled: props.compactionDisabled,
    scheduledCompactionDisabled: props.scheduledCompactionDisabled,
    onTriggerCompaction: props.onTriggerCompaction,
    onToggleCompactMode: props.onToggleCompactMode,
    onToggleGoalMode: props.onToggleGoalMode,
    goalDisabledReason: effectiveGoalDisabledReason,
    onPickImages: props.onPickImages,
    onSubmit: onSubmitPrompt,
    onStop: props.onStopRun,
    onComposerFocusIntent: () => {
      if (hasActiveDock) dispatchDockEvent("composer-focus");
    },
    createPromptEditor: props.createPromptEditor,
    creating: props.creating,
    projects: props.projects,
    selectedProjectId: props.selectedProjectId,
    onProjectChange: props.onProjectChange,
    gitBranch: props.gitBranch,
    instances: props.instances,
    selectedInstanceId: props.selectedInstanceId,
    onInstanceChange: props.onInstanceChange,
    externalWriter: props.externalWriter,
    externalWriterDescription: props.externalWriterDescription,
    canReleaseExternalWriter: props.canReleaseExternalWriter,
    externalWriterReleaseConfirmDescription: props.externalWriterReleaseConfirmDescription,
    externalWriterButtonVariant: props.externalWriterButtonVariant,
    semanticIds: props.pane.paneKind === "main",
    externalWriterRetrying: props.externalWriterRetrying,
    externalWriterReleasing: props.externalWriterReleasing,
    onRetryExternalWriter: props.onRetryExternalWriter,
    onReleaseExternalWriter: props.onReleaseExternalWriter,
    sideExpiredMode: props.sideExpiredMode,
    pendingReceipts: props.pendingReceipts,
    instanceDisabled: props.instanceDisabled,
    claudeGoalNotice: props.claudeGoalNotice,
    onCheckPendingReceipt: props.onCheckPendingReceipt,
    onManualConfirmPendingReceipt: props.onManualConfirmPendingReceipt,
    onGiveUpPendingReceipt: props.onGiveUpPendingReceipt,
    slashItems: effectiveSlashItems,
    workspaceFiles: props.workspaceFiles,
    loadingWorkspaceFiles: props.loadingWorkspaceFiles,
    onSearchWorkspaceFiles: props.onSearchWorkspaceFiles,
    onRefreshAntigravityCatalog: props.onRefreshAntigravityCatalog,
    onExecuteSlashCommand: handleExecuteSlashCommand,
    onSelectSkillItem: props.onSelectSkillItem,
    onSelectFileMentionItem: props.onSelectFileMentionItem,
    scheduledMessages: props.scheduledMessages,
    supportsScheduled: props.supportsScheduled,
    hasPendingRequests: props.hasPendingRequests ?? hasActiveDock,
    onEditScheduledMessage: props.onEditScheduledMessage,
    onCancelScheduledMessage: props.onCancelScheduledMessage,
    activeGoal: props.activeGoal,
    onPauseGoal: props.onPauseGoal,
    onResumeGoal: props.onResumeGoal,
    onEditGoal: props.onEditGoal,
    onCancelGoal: props.onCancelGoal,
    promptOptimization: props.promptOptimization,
    promptOptimizationDefaultSystemPrompt: props.promptOptimizationDefaultSystemPrompt,
    onTriggerPromptOptimization: props.onTriggerPromptOptimization,
    onCancelPromptOptimization: props.onCancelPromptOptimization,
    onUndoPromptOptimization: props.onUndoPromptOptimization,
    onUpdatePromptOptimizationSettings: props.onUpdatePromptOptimizationSettings,
    onSavePromptOptimizationSettings: props.onSavePromptOptimizationSettings,
    fastMode: props.fastMode,
    onToggleFastMode: props.onToggleFastMode,
    // 用户要求：侧边会话底部不显示额度信息（桌面与手机/Android 整页侧边统一口径）。
    quotaSummary: isSidePane ? null : (props.quotaSummary as ExternalQuotaSummary | null | undefined),
    onQuotaRefresh: isSidePane ? undefined : props.onQuotaRefresh,
  };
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
  readonly onPreviewAttachmentVideo?: (attachment: ComposerAttachmentRef) => void;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  /** 按 6072e9be6 恢复（LP-0606）：主面板目标卡置于队列下方、输入框上方，与 ScheduledMessagesListBar 共存。 */
  readonly goalBannerSlot?: ReactNode;
}

/**
 * 底部文档流停靠区内部内容（C-01 + Q-01 + Q-06，对齐 6072e9be6 composer-dom.js:23-44 & conversation.css:1428-1449）：
 * - `.composer-area` 去除多余 `gap-2`，内边距 `pt-[4px] pb-[calc(20px+var(--safe-area-bottom,0px))] pl-[var(--content-padding-start,24px)] pr-[var(--content-padding-end,24px)] max-[760px]:px-3`（侧边会话实际渲染文档流底部统计栏时收敛为 `pb-[var(--safe-area-bottom,0px)]`，避免与 static min-h-[20px] 统计栏叠加顶高编辑框），
 *   主面板宽度与居中完全由外层 `--content-padding-start` / `--content-padding-end` 驱动（未开阅读器 50vw 居中，开阅读器列内对称居中）；
 * - 将 Queue / Scheduled / Goal 统一包入 `.composer-context`（`mx-[12px] max-[760px]:mx-[8px] -mb-[1px]`，与 `.composer` 顶部 1px 无缝叠合；空态零占位）；
 * - 问答态启用 `.composer-dock-stage.is-qa-overlap`（收起态附加 `.is-approval-collapsed`），与 `workspace-app.css` Grid `1 / 1` 叠压规则精确联动。
 */
export function ConversationDockStage({
  props: rawProps,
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
  onPreviewAttachmentVideo,
  onJumpToQuoteSource,
  goalBannerSlot,
}: ConversationDockStageProps) {
  const { pane } = rawProps;
  const isSidePane = pane.paneKind === "side";
  const queuedItems = (rawProps.queuedMessages ?? []) as readonly QueueDisplayItem[];
  const scheduledItems = useDockScheduledMessages(rawProps.scheduledMessages, rawProps.scheduledMessagesController, pane.threadId, rawProps.creating === true);
  // 主面板与侧边面板共用弹窗下半区指标与无障碍摘要拼接（用户要求 2026-12-10）：
  // 阶段 2-3 将主面板实时本轮耗时、指标、技能、额度与后台任务汇总在停靠区独立订阅，避免触发根组件整页重算。
  const mainAux = useDockMainAuxProps(rawProps);
  const props = useMemo(
    () =>
      mainAux.useMainAux || rawProps.scheduledMessagesController
        ? {
            ...rawProps,
            scheduledMessages: scheduledItems,
            slashItems: mainAux.slashItems,
            loadingSkills: mainAux.loadingSkills,
            slashErrorMessage: mainAux.slashErrorMessage,
            composerMetrics: mainAux.composerMetrics,
            activeTurnDurationMs: mainAux.activeTurnDurationMs,
            quotaSummary: mainAux.quotaSummary,
            hasBackgroundTasks: mainAux.hasBackgroundTasks,
          }
        : rawProps,
    [mainAux, rawProps, scheduledItems],
  );
  // 按 6072e9be6 恢复（LP-0647）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:231-232
  // editState 为 committed 或 canceled 时不隐藏恢复横幅，继续展示已完成编辑核对提醒。
  const showRecovery = Boolean(props.queuedEditRecovery);
  const hasComposerContextContent = queuedItems.length > 0 || showRecovery || scheduledItems.length > 0 || Boolean(props.activeGoal);
  const approvalReadOnly = pane.capabilities.readOnly || !pane.capabilities.canApprove;
  // 用户要求问答与审核弹窗迁移至底部文档流避免遮挡正文，且问答（展开与收起）叠在消息队列上方、审核避让消息队列；（LP-0467 按 6072e9be6 恢复）
  const hasQuestionLayer = effectiveQuestions.length > 0 || effectiveElicitations.length > 0;
  // 对齐 6072e9be6 approval-deck-render.js：仅当问答/表单层与排队/目标/定时消息栏同时存在时才启用 .is-qa-overlap 叠压与浮层阴影
  const isQaOverlap = hasQuestionLayer && hasComposerContextContent;
  const isApprovalCollapsed = currentDockMode !== "card";
  // 用户要求普通消息不能被原生当成问答答案；表单等待期间仍可编辑、删除和排序队列。（LP-0645 按 6072e9be6 恢复）
  const waitingForForm = effectiveElicitations.some(item => item.method === "item/tool/requestUserInput");
  const hasQueueRegion = queuedItems.length > 0 || showRecovery;
  // 按 6072e9be6 恢复（LP-0405）：主/侧边底部停靠区统一经 core/action-guards.js::evaluateComposerGuards 推导门禁状态并透传至 PromptComposer。
  const dockGuards = resolveDockStageActionGuards({
    pane,
    connected: props.connected,
    deleting: props.deleting,
    creating: props.creating,
    confirmedRunning: props.confirmedRunning,
    compacting: props.compacting,
    sending: props.sending,
    editingMessage: props.editingMessage,
    editingQueued: props.editingQueued,
    queuedEditState: props.queuedEditState,
    permissionsSaving: props.permissionsSaving,
    fastSaving: props.fastSaving ?? props.fastMode?.saving === true,
    quotaLimited: props.quotaLimited,
    instanceDisabled: props.instanceDisabled,
    externalWriter: props.externalWriter,
    sideExpiredMode: props.sideExpiredMode,
    pendingReceipts: props.pendingReceipts,
    goalMode: props.goalMode,
    scheduledAtMs: props.scheduledAtMs,
    supportsScheduled: props.supportsScheduled,
    queuedCount: queuedItems.length,
  });
  // 按 6072e9be6 恢复（LP-0488）：旧位置 assets/harness/features/composer/composer.js:86-165；
  // deleting 与 instanceDisabled 同步进入同源门禁禁用，目标禁用原因回落 dockGuards.startGoal.reason。
  const composerDisabled = Boolean(
    props.deleting || props.instanceDisabled || props.connected === false || pane.capabilities.readOnly || !pane.capabilities.canSend,
  );
  const effectiveGoalDisabledReason = props.goalDisabledReason || (!dockGuards.startGoal.allowed ? dockGuards.startGoal.reason : "");
  const approvalAreaRef = useRef<HTMLDivElement | null>(null);
  const { effectiveSlashItems, handleExecuteSlashCommand } = useDockSlashCommands(props, isSidePane, composerDisabled, effectiveGoalDisabledReason);
  const promptComposerBaseProps = buildDockPromptComposerBaseProps({
    props,
    isSidePane,
    compactComposerForDock,
    dockGuards,
    effectiveGoalDisabledReason,
    effectiveSlashItems,
    handleExecuteSlashCommand,
    hasActiveDock,
    dispatchDockEvent,
    onSubmitPrompt,
    onPreviewAttachmentImage,
    onJumpToQuoteSource,
  });

  useEffect(() => {
    if (!hasActiveDock) {
      if (approvalAreaRef.current) syncApprovalAreaViewportFit(approvalAreaRef.current, { clearWhenEmpty: true });
      return;
    }
    return attachApprovalAreaViewportFit(approvalAreaRef.current, { clearWhenEmpty: true });
  }, [hasActiveDock, isQaOverlap, isApprovalCollapsed, hasComposerContextContent, queuedItems.length]);

  const shouldMountPromptComposer =
    pane.paneKind !== "subagent" &&
    (pane.capabilities.canSend || pane.capabilities.readOnly || Boolean(props.sideExpiredMode) || props.externalWriter === true);
  // 与 PromptComposer / ComposerFooterBar 共用可见性判定（不依赖 :has() 以兼容旧版 Android WebView）：
  // 侧边会话不显示额度信息；仅在非过期、非外部占用且实际展示统计底栏时，将外层 20px 底边距收敛为 safe-area-bottom，避免底栏与 padding-bottom 叠加顶高编辑框。
  const sideFooterInFlow =
    isSidePane &&
    shouldMountPromptComposer &&
    !props.sideExpiredMode &&
    !props.externalWriter &&
    resolveComposerFooterVisibility({
      metrics: props.composerMetrics,
      tokenUsage: props.tokenUsage,
      activeTurnDurationMs: props.activeTurnDurationMs,
      quota: props.quotaSummary as ExternalQuotaSummary | null | undefined,
      isSidePane: true,
    }).visible;

  return (
    <div
      data-role="composer-area"
      data-side-footer-in-flow={sideFooterInFlow ? "true" : undefined}
      className={cn(
        "composer-area w-full shrink-0 pt-[4px]",
        sideFooterInFlow ? "pb-[var(--safe-area-bottom,0px)]" : "pb-[calc(20px+var(--safe-area-bottom,0px))]",
        isSidePane ? "px-3" : "pl-[var(--content-padding-start,24px)] pr-[var(--content-padding-end,24px)] max-[760px]:px-3",
      )}
    >
      <div className="flex w-full min-w-0 flex-col">
        {/* 按 6072e9be6 恢复（LP-0549）：旧位置 assets/harness/features/conversation/compaction.js:180-239；透传 online、canReload、isClaude 与 nativeCommands。 */}
        <CompactionStatusBanner
          compaction={props.compactionState}
          showInProgressBanner={props.showCompactionInProgressBanner}
          online={props.compactionOnline ?? props.connected ?? true}
          canReload={props.compactionCanReload ?? Boolean(pane.threadId)}
          isClaude={props.compactionIsClaude ?? pane.backend === "claude"}
          nativeCommands={props.compactionNativeCommands}
          onCheckReceipt={props.onCheckCompactionReceipt}
          onReload={props.onReloadCompaction}
          onManualUnlock={props.onManualUnlockCompaction}
        />

        {/* 按 6072e9be6 恢复（LP-0138 尾项）：旧位置 assets/harness/features/claude-notices.js:31-53 */}
        <ClaudeGoalNoticeBanner notice={props.claudeGoalNotice} />

        {/* 按 6072e9be6 恢复（LP-0598）：旧位置 assets/harness/features/goal/composer-submission.js:238-346 */}
        {props.goalComposerRecovery?.model ? <GoalComposerRecoveryBanner {...props.goalComposerRecovery} /> : null}

        {/* 按 6072e9be6 恢复（LP-0683）：旧位置 assets/harness/features/session/related.js:1265-1305 */}
        <RelatedOperationStatusBanners
          banners={props.relatedOperationBanners}
          onCheck={props.onCheckRelatedOperation}
          onClear={props.onClearRelatedOperation}
        />

        {/* Q-01 + Q-06 + LP-0241：.composer-dock-stage 承载 .approval-area 与统一 .composer-context，同步 has-active-approval / is-qa-overlap / is-approval-collapsed */}
        <div
          className={cn(
            "composer-dock-stage relative flex min-w-0 flex-col",
            hasActiveDock && "has-active-approval",
            isQaOverlap && "is-qa-overlap",
            hasActiveDock && isApprovalCollapsed && "is-approval-collapsed",
          )}
        >
          {/* 按 6072e9be6 恢复（LP-0452、LP-0455、LP-0241）：透传异步问答查回执/解锁回调、backendOnline、合并只读审批态及 has-active-question 标记 */}
          {hasActiveDock ? (
            <div
              ref={approvalAreaRef}
              aria-live="polite"
              aria-label="待处理审批与问答"
              className={cn("approval-area relative z-[6] min-w-0", hasQuestionLayer && "has-active-question")}
            >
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
                onCheckAsyncReceipt={props.onCheckAsyncReceipt}
                onUnlockAsyncReceipt={props.onUnlockAsyncReceipt}
                onSubmitElicitation={props.onSubmitElicitation}
                onCheckBlockingStatus={props.onCheckBlockingStatus}
                isMobileViewport={props.isMobileViewport}
                readOnly={approvalReadOnly}
                backendOnline={props.connected !== false}
              />
            </div>
          ) : null}

          {hasComposerContextContent ? (
            <DockComposerContextBar
              props={props}
              queuedItems={queuedItems}
              scheduledItems={scheduledItems}
              hasQueueRegion={hasQueueRegion}
              waitingForForm={waitingForForm}
              composerDisabled={composerDisabled}
            />
          ) : null}

          {/* 按 6072e9be6 恢复（LP-0606）：主面板目标卡（含空目标恢复行）位于队列区下方、输入框上方。 */}
          {goalBannerSlot ? <div className="goal-dock-slot mx-[12px] mb-1.5 max-[760px]:mx-[8px]">{goalBannerSlot}</div> : null}
        </div>

        {/* 按 6072e9be6 恢复（LP-0085 / LP-0508 / LP-0509）：非 subagent 只读态、过期只读态与 externalWriter 态仍挂载 PromptComposer（内部按 readOnly 禁用发送），保留只读态提示词优化右键提示与设置弹窗不卸载。 */}
        {shouldMountPromptComposer ? (
          <PromptComposer
            {...promptComposerBaseProps}
            onPreviewAttachmentVideo={props.onPreviewAttachmentVideo ?? onPreviewAttachmentVideo}
            onPermissionOpenIntent={props.onPermissionOpenIntent}
            hasBackgroundTasks={resolveDockHasBackgroundTasks(props)}
          />
        ) : null}
      </div>
    </div>
  );
}
