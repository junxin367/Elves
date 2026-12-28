import { Button, ConfirmDialog, ContainerDialog, Input, MobileScreen, Spinner, copyRichContent, copyText as copyTextToClipboard } from "@elves/ui";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { remoteChannelRoutes } from "../../../../assets/harness/channels.js";
import { buildComposerGuardSnapshot, evaluateComposerGuards, resolveInstanceEnabledFlag } from "../../../../assets/harness/core/action-guards.js";
import { openAndroidBrowser } from "../../../../assets/harness/platform.js";
import type { MarkdownViewProps } from "../engines/markdown";
import type { ScrollAnchorController } from "../engines/virtual/index";
import {
  REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE,
  type RemoteAccessApiAdapter,
  RemoteAccessPermissionError,
  buildLocalRemoteAccessEndpoint,
  createRemoteAccessApiAdapterFromCommand,
} from "../pages/remote-access/index";
import { extractInstanceDisplayPreferences } from "../pages/settings/adapter/instanceAdapter";
import { normalizeSendShortcut, normalizeSessionSendMode, resolveEffectiveSessionSendMode, resolveTypedGoalPrefix } from "../protocol/composer/composer-rules";
import { pendingFeedbackReady } from "../protocol/composer/send-state";
import { reportSendSubmitBlocked } from "../protocol/composer/send-timing";
import {
  compactionInProgress as isProtocolCompactionInProgress,
  compactionLocked as isProtocolCompactionLocked,
  compactionQueueSendReason,
  resolveCompactionQueueBlockReason,
} from "../protocol/conversation/compaction";
import { threadInlineError } from "../protocol/conversation/history-state";
import {
  type GoalComposerReasonInput,
  dismissGoalComposerRecovery,
  getPendingHostHooks,
  goalComposerReason,
  persistGoalComposerRecoveries,
  syncScheduledMessageDraft,
} from "../protocol/conversation/pending";
import { syncReceiptSelection } from "../protocol/conversation/receipt-registry";
import { closeOverlaysForOwner, handleOverlayEscape } from "../protocol/core/overlay-coordinator";
import { getMainConversationPane } from "../protocol/core/pane-registry";
import { setActiveRoute as setCoreActiveRoute } from "../protocol/core/state";
import {
  antigravityUnsupportedGoalControl,
  goalComposerRecoveries,
  goalEditDraftFor,
  goalEditPendingFor,
  goalEditReceiptRequestFor,
  goalRecordThreadId,
  setGoalEditDraftFor,
  unfinishedGoal,
} from "../protocol/goal/state";
import {
  type GoalEditDraft,
  type GoalEditPendingRecord,
  type GoalOperationRuntimeDeps,
  beginGoalEdit,
  cancelGoalEdit,
  changeGoalState,
  confirmUnlockGoalEditPending,
  maybeResumePendingGoalEditReceipt,
  resolveGoalEditReceipt,
  submitGoalEdit,
} from "../protocol/goal/status";
import type { MessageEditCapabilities, MessageEditOnboardingState } from "../protocol/messages/message-edit";
import { queueDrag, queuedActionBusy, setQueueDrag } from "../protocol/queue/state";
import { claudeCommandSupported, claudeCompactMenuVisible } from "../protocol/session/action-capabilities";
import { threadDisplayKey, threadDisplays } from "../protocol/session/thread-cache";
import { threadReadOnly as isProtocolThreadReadOnly, threadReadOnlyMessage } from "../protocol/session/capabilities";
import { recordRuntimeDiagnostic } from "../protocol/session/connection-state";
import { threadLocation } from "../protocol/session/instances";
import { SESSION_STORE_SYNCING_ERROR_CODE, isSessionStoreSyncingError } from "../protocol/core/store";
import { isMissingThreadError, returnToParentSession as protocolReturnToParentSession } from "../protocol/session/related";
import { relatedNavigationOwner, relatedSessionView, setRelatedSessionView, setSideCreationView, sideCreationView } from "../protocol/session/related-state";
import { type RuntimeMainPaneStateSnapshot, applyForkTurnOutcome, registerRuntimeMainPaneAdapter } from "../protocol/session/session-lifecycle-hooks";
import { consumeRestoredReadingPositionThread, rememberReadingPosition } from "../protocol/session/thread-cache";
import { hasUnsentDraftPayload, readStoredThreadHasUnsentDraft } from "../protocol/sidebar/list";
import { resolveConfirmDialogTone, syncNoticeOwner } from "../protocol/ui/host-hooks";
import { MAIN_RECEIPT_OWNER_KEY, type SidebarStoreHook, isThreadSliceActive, workspaceStores } from "../stores";
import {
  selectMainComposerCompactMode,
  selectMainComposerGoalMode,
  selectMainComposerQuoteCount,
  selectMainComposerScheduledAtMs,
  useComposerDraftStore,
  useMainComposerDraftHandleRef,
} from "../stores/composerDraftStore";
import { type ReceiptTargetViewSlice, buildReceiptTargetKey, buildReceiptTargetViewSlice, isReceiptSending, useReceiptStore } from "../stores/receiptStore";
import { type SidebarState, useSessionStore } from "../stores/sessionStore";
import { resolveMainPaneHistoryInitialized } from "../stores/streamPacerStore";
import { useSidebarStore } from "../stores/sidebarStore";
import { type ThreadTurnRecord } from "../stores/threadLiveStore";
import { useThreadStructure } from "../stores/threadStructure";
import { useWorkspaceAuxStore } from "../stores/workspaceAuxStore";
import type { ApprovalDecisionExtra } from "./conversation/ApprovalDock";
import { ComposerFileMentionStateContext, type FileMentionMenuPhase } from "./conversation/ComposerAutocompleteMenu";
import { type GoalComposerRecoveryBannerProps, type GoalComposerRecoveryRecord, resolveGoalComposerRecoveryModel } from "./conversation/ComposerAuxBars";
import type { GoalRecoveryNotice } from "./conversation/GoalBannerCard";
import { GoalEditDialog } from "./conversation/GoalEditDialog";
import {
  type MergeableOrdinaryDraftLike,
  mergeOrdinaryDrafts,
  selectRecallableLastQueuedMessage,
  withdrawQueuedMessageToOrdinaryDraft,
} from "./conversation/queuedWithdrawModel";
import {
  applyScheduledPromptSpacing,
  createPromptEndFocusController,
  focusPromptEditorAtEnd,
  registerPromptEndFocusSyncListener,
} from "./conversation/prosemirrorPromptBridge";
import { useSyncAcceptedQueueMessages } from "./conversation/useSyncAcceptedQueueMessages";
import { mapTurnIndexResponseToNavEntries, mapTurnJumpOutcomeToNavResult, useUserMessageNavRemote } from "./conversation/useUserMessageNavRemote";
import { scheduleNavIdleTask } from "./conversation/UserMessageNavRail";
import {
  evaluateComposerBusinessReadOnly,
  resolveComposerHasBackgroundTasks,
  resolveDockModeOnNavLeave,
  resolveDockModeOnSessionChange,
  resolveMainSideThreadsEnabled,
  resolveMainSubagentsEnabled,
  resolveSideSessionMenuOwnerThreadId,
} from "./conversation/conversationCoreModel";
import type { ForkSourceInfo } from "./conversation/conversationPaneTypes";
import { resolveThreadCompactionControlState } from "./conversation/compactionControl";
import { isGoalSlashPrompt, reconcileInlineQuotesForPlainEdit, serializeQuotesPayload } from "./conversation/composerFileMentions";
import {
  NEW_CHAT_DRAFT_KEY,
  type ActiveGoalSnapshot,
  type ApprovalDecision,
  type ApprovalDockMode,
  type CompactionStateSnapshot,
  type ComposerModelCapability,
  type ContextWindowUsageInput,
  type ConversationBackend,
  type FileMentionChip,
  type InlineQuoteChip,
  type PendingReceiptItem,
  type PromptEditorHandle,
  type PromptSubmitPayload,
  type QueueDisplayItem,
  type SkillChip,
  type TopQuoteCard,
  type WorkspaceFileCandidate,
  createConversationPaneIdentity,
  extractEditableQuotesFromMessage,
  formatReasoningEffortLabel,
  resolveComposerReasoningEffortOptions,
} from "./conversation/index";
import { isMentionOwnedByInlineFileMentions, isMentionOwnedByWorkspaceQuotes } from "./conversation/composerFileMentions";
import {
  type ComposerSendTarget,
  areDraftContentsEqual,
  buildNewChatInstanceSwitchDraftPatch,
  createDebouncedDraftSaver,
  deriveCreatedThreadTransitionTitle,
  isSameComposerSendTarget,
  planNewChatInstanceSwitch,
  planNewChatProjectSwitch,
  resolveRememberedNewChatChoice,
  resolveSelectionHeaderText,
  shouldAutoSelectCreatedThread,
  shouldReloadDraftOnSessionSwitch,
  stripPersistedDraftMeta,
  syncProtocolCreationTarget,
} from "./conversation/composerModel";
import { subscribeStandalonePreviewOpenTab } from "./FilePreviewStandaloneApp";
import { BOOT_OVERLAY_EXIT_MS, BOOT_SLOW_RECOVERY_DELAY_MS, ColdStartBootOverlay, LoginScreen } from "./LoginScreen";
import { independentWindowAvailable, openLocalFileInBrowser, useLocalFileContextMenu } from "./localFileMenuController";
import {
  type ReaderBackgroundTaskItem,
  type ReaderSideSessionData,
  type ReaderSubagentItem,
  type SideSessionMenuSnapshot,
  isValidReaderThreadId,
  useEffectiveMobile,
  useReaderStore,
} from "./reader/index";
import { clearTopQuotesOnlyFromDraft, openSideFullPageWithFocusPolicy, type SidePaneRuntimeHandle, SideSessionView } from "./reader/SideSessionView";
import { SubagentSessionView } from "./reader/SubagentSessionView";
import type { ComposerCatalogController } from "./runtime/composerCatalogController";
import {
  type ComposerController,
  type ComposerDraftPayload,
  type ExtendedFailedInputRecoveryRecord,
  type SubmitMessageInput,
  type SubmitMessageOutcome,
  buildConfirmedUserContent,
  canEditMessagesForActivity,
  canRestoreFailedRecovery,
  clearLocalThreadUnreadAfterSend,
  decoratePendingReceiptItems,
  isComposerDraftEmpty,
  isMatchingSubmittedPendingDraft,
  matchingDraft,
  resolveCreationPermissionModePayload,
  resolveRevertedEditComposerBackfill,
} from "./runtime/composerController";
import {
  type MessageEditOriginalAttachments,
  type MessageEditOutcome,
  isMessageEditStale,
  subscribeThreadDisplayCacheRevision,
  syncNewChatHash,
  syncThreadHash,
} from "./runtime/conversationController";
import {
  type SideCreationOperationRecord,
  createBackgroundTaskWatcher,
  createSideCreationTransactionController,
  executeThreadContextOpenIn,
  openDesktopSideCreationTab,
  openDesktopSideThreadTab,
  openDesktopSubagentTab,
  openSideMenuAndroidBrowser,
} from "./runtime/readerController";
import { type RelatedOperationRecord, createRelatedOperationController } from "./runtime/relatedOperationController";
import { type RuntimeTransport, generateIdempotencyKey } from "./runtime/runtimeTransport";
import {
  type MobileSideCreationState,
  type SideCreationHandle,
  createSideCreationHandle,
  dispatchOpenSideSession,
  resolveMobileSideCreationViewModel,
  runRelatedEnterAnimationLifecycle,
  runRelatedExitAnimationLifecycle,
} from "./runtime/sidePresenceManager";
import { type ColdStartBootRestoreState, type WorkspaceHostDeps, useWorkspaceRuntime } from "./runtime/useWorkspaceRuntime";
import {
  OPEN_IN_INSTANCE_CLI_IDS,
  type MainNavRouteId,
  type RelatedSessionHeaderState,
  type ShellGlobalInputOptions,
  type SidebarProjectEntry,
  type SidebarThreadEntry,
  copySessionId,
  isWslExecutionInstance,
} from "./shell/index";
import { canShowThreadAutoNamingActions, normalizeInstanceFilter, resolvePriorityFocusedThreadId } from "./shell/shellModel";
import {
  type CodexCreationDefaultsSnapshot,
  type ComposerModelCatalogMeta,
  type RememberedNewChatChoice,
  canSelectRelatedView,
  createSideThreadCreationWaitQueue,
  executeScheduledMessageWithdrawToDraft,
  insertWorkspaceFileMentionFromMenu,
  parseCodexCreationDefaults,
  resolveMainThreadSentMessageEditAllowed,
  shouldBlockClaudeGoalAddingAttachments,
  shouldBlockClaudeGoalToggleWithAttachments,
  ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT,
  type InstancePermissionCatalogUpdatedDetail,
  isPromptOptimizationThreadReadOnly,
  useExternalOwnershipActions,
  useWorkspaceRootAux,
} from "./useWorkspaceRootAux";
import { mainSessionRevealGate, runAfterMainFirstReveal } from "./sessionSwitchCoordinator";
import { type TranscriptProjectionCache, createTranscriptProjectionCache } from "./transcriptProjectionCache";
import { WorkspaceApp } from "./WorkspaceApp";
import { readLiveProjectedSidebarData, useSelectedSidebarThreadMeta, useSidebarProjectsList } from "./workspaceSidebarSelectors";
import {
  type BackendCapabilitySessionSnapshot,
  type BackendCapabilityTarget,
  EMPTY_COMPOSER_DRAFT,
  buildPreviewWindowTarget,
  buildQuestionAnswerMap,
  computeAntigravityForkCapabilityPatch,
  createWorkspaceReaderLoaders,
  inferConversationBackend,
  projectClaudeGoalNoticeBanner,
  projectDockEntries,
  projectPendingReceipts,
  projectQueuedMessages,
  projectSidebarData,
  readNonEmptyString,
  resolveAnyBackendConnected,
  resolveApprovalsAllowed,
  resolveBackendConnected,
  resolveReaderTargetIdentity,
  installSessionWindowTitleObserver,
  resolveSessionWindowDocumentTitle,
} from "./workspaceViewProjectors";

// 按 6072e9be6 恢复（LP-0088）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:484-580 & assets/harness/features/conversation/session-reader.js:1884-2026
// 手机/Android 整页查看临时侧边会话（ephemeral !== false）过期或空闲释放时向主面板 <ConversationPane> 透传 sideExpiredMode，
// 隐藏输入表单并展示过期只读横幅；持久侧边（ephemeral === false）遇到 503 notLoaded 或空闲时绝不误判为临时过期。
export function resolveMainSideExpiredMode(params: {
  readonly isViewingSideThread: boolean;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
}): "expired" | "idle_released" | null {
  if (!params.isViewingSideThread || !params.thread) return null;
  if (params.thread.ephemeral === false) return null;
  if (params.thread.sideIdleReleased === true) return "idle_released";
  if (params.thread.sideThreadExpired === true) return "expired";
  return null;
}

export function isPendingReceiptVisibleInBanner(
  entry: Parameters<typeof projectPendingReceipts>[0],
  options: { readonly currentDeviceId?: string | null; readonly backend?: ConversationBackend },
): boolean {
  return (
    Boolean(entry && entry.state !== "failed") &&
    projectPendingReceipts(entry, {
      currentDeviceId: options.currentDeviceId ?? null,
      backend: options.backend,
      instanceDisabled: false,
    }).some(item => item.kind !== "instance_disabled" && item.kind !== "failed_recovery")
  );
}

// 用户要求当前会话再次点击也能立即清除蓝点（含 OPT-017 手动标记未读的会话）；
// 同一会话的快速路径不会重新读取详情，因此详情已完整且无历史报错时直接走快路径解除手动未读保护并提交已读。（LP-0576 / LP-0039 按 6072e9be6 恢复）
export function shouldUseActiveThreadFastPath(params: {
  readonly isReclickingActiveThread: boolean;
  readonly sameRelatedView: boolean;
  readonly threadId: string;
  readonly slice:
    | { readonly thread?: { readonly id?: string } | null; readonly turns?: readonly unknown[]; readonly historyError?: string | null }
    | null
    | undefined;
}): boolean {
  if (!params.isReclickingActiveThread || !params.sameRelatedView || !params.threadId) return false;
  if (params.slice?.historyError) return false;
  return params.slice?.thread?.id === params.threadId;
}

export interface ComposerDiagnosticStateInput {
  readonly scope: string;
  readonly threadId: string | null;
  readonly creating: boolean;
  readonly threadLoaded: boolean;
  readonly connected: boolean;
  readonly readOnly: boolean;
  readonly deleting: boolean;
  readonly pendingReceipt: unknown;
  readonly compactionState?: { readonly state?: string; readonly nativeConfirmed?: boolean } | null;
  readonly compactionSendReason?: string;
  readonly backend: ConversationBackend;
  readonly active: boolean;
  readonly modelsLoaded: boolean;
  readonly threadModelKnown: boolean;
  readonly draftText: string;
  readonly attachmentCount: number;
  readonly pageLeaving?: boolean;
  readonly streamReadyState?: number;
}

// 按 6072e9be6 恢复（LP-0039 C2-0698）：旧位置 assets/harness/features/composer/composer-view-model.js:799-816 & 08-reconnect-side-drafts.case.mjs:3628-3681
// 精确区分未读完整（thread-not-loaded）、回执锁定（pending-receipt）、压缩未知（compaction-unknown）与 Claude 目录未就绪（claude-models），
// 仅在诊断状态变化时记数且绝不泄露用户输入正文。
export function computeComposerDiagnosticBlockedBy(input: ComposerDiagnosticStateInput): string {
  if (input.readOnly) return "readonly";
  if (input.deleting) return "delete";
  if (!input.connected) return "offline";
  if (!input.creating && input.threadId && !input.threadLoaded) return "thread-not-loaded";
  if (input.pendingReceipt) return "pending-receipt";
  if (input.compactionSendReason || input.compactionState?.state === "unknown") return "compaction-unknown";
  if (input.backend === "claude" && !input.active && !input.modelsLoaded && !input.threadModelKnown) return "claude-models";
  return "ready";
}

export function createComposerDiagnosticTracker(emit: (name: string, fields: Record<string, unknown>) => void) {
  let lastStateSig = "";
  return {
    report(input: ComposerDiagnosticStateInput) {
      const blockedBy = computeComposerDiagnosticBlockedBy(input);
      const stateSig = JSON.stringify([
        input.scope || "",
        input.threadId || null,
        blockedBy,
        Boolean(input.pageLeaving),
        Boolean(input.connected),
        input.streamReadyState ?? null,
      ]);
      if (stateSig !== lastStateSig) {
        lastStateSig = stateSig;
        emit("composer.state", {
          blockedBy,
          draftChars: typeof input.draftText === "string" ? input.draftText.length : 0,
          attachmentCount: Number.isInteger(input.attachmentCount) ? input.attachmentCount : 0,
        });
      }
      return { blockedBy };
    },
  };
}

// 按 6072e9be6 恢复（LP-0242）：旧位置 assets/harness/features/session/capabilities.js:82-93
// 按目标会话所属后端独立判定审批与问答权限，避免主面板与侧边面板跨后端双开时串用权限标记。
export function resolvePaneApprovalsAllowed(
  target: BackendCapabilityTarget,
  sessionSnapshot: BackendCapabilitySessionSnapshot | null | undefined,
  readOnly: boolean,
): boolean {
  if (readOnly) return false;
  return resolveApprovalsAllowed(target, { session: sessionSnapshot ?? null });
}

// 业务只读（不含短暂/持续断网）：用户要求手机端 Wi-Fi 切换和断线波动不能直接踢焦收起软键盘
// 或将断线误显示为“当前会话仅支持只读查看”；发送、停止、审批及联机写入仍由 isReadOnly() 与 !connected 严格保护。（LP-0525 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0228 / LP-0189 / LP-0525）：旧位置 assets/harness/features/composer/session-composer.js:39-66 & features/session/capabilities.js:386
// 主面板业务只读态统一委托 evaluateComposerBusinessReadOnly 单源裁决（不含 !connected，保证断网不踢焦软键盘）。
export function resolveMainPaneReadOnly(params: {
  readonly authenticated?: boolean;
  readonly authReadOnly: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly externalWriter: boolean;
  readonly missingThread: boolean;
  readonly session?: { readonly readOnly?: boolean } | null;
  readonly isProtocolThreadReadOnly?: (threadId: string) => boolean;
}): boolean {
  const effectiveSession = params.session !== undefined ? params.session : params.authenticated === false ? null : { readOnly: params.authReadOnly };
  return evaluateComposerBusinessReadOnly({
    isCreating: () => params.creating,
    getSession: () => effectiveSession,
    getThreadId: () => params.selectedThreadId,
    getActiveThread: () => params.thread,
    isMissing: () => params.missingThread,
    isThreadOwnedElsewhere: thread => params.externalWriter || thread?.externalWriter === true || thread?.ownedElsewhere === true,
    isThreadReadOnly: tid => Boolean(params.isProtocolThreadReadOnly?.(tid)),
  });
}

// 按 6072e9be6 恢复（LP-0063）：旧位置 assets/harness/features/queue/queued-edit.js & 05-goal-queue-compaction.case.mjs:2159-2330
// 清空输入框可见内容、附件、引用、文件提及与技能时，同步清零排队取回位置锚点 queueInsertBeforeIds。
export function clearQueueAnchorWhenDraftEmpty(draft: ComposerDraftPayload): ComposerDraftPayload {
  if (!Array.isArray(draft.queueInsertBeforeIds) || draft.queueInsertBeforeIds.length === 0) return draft;
  if (!isComposerDraftEmpty(draft)) return draft;
  const { queueInsertBeforeIds: _dropped, ...rest } = draft;
  return rest;
}

export interface MainSendPreferencesResult {
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly preferredSendMode: "queue" | "steer";
  readonly effectiveSendMode: "idle" | "queue" | "steer";
  readonly sendMode: "queue" | "steer";
  readonly canSteerOnSend: boolean;
  readonly restricted: boolean;
  readonly restrictedReason: string;
}

// 按 6072e9be6 恢复（LP-0082）：旧位置 scripts/send-preferences.test.mjs:560-760 & features/composer/composer-rules.js:1765
// 消费共享设置 sendShortcut / sessionSendMode（校验 scope 一致，失配回落默认），执行中经 resolveEffectiveSessionSendMode 单源计算引导与静默降级。
export function resolveMainSendPreferences(params: {
  readonly sharedSettingsSnap: {
    readonly scope?: string | null;
    readonly ready?: boolean;
    readonly settings?: { readonly sendShortcut?: unknown; readonly sessionSendMode?: unknown };
  };
  readonly currentScope: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly backend: ConversationBackend;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly creating: boolean;
  readonly isRunning: boolean;
  readonly compacting: boolean;
  readonly hasPendingRequests: boolean;
}): MainSendPreferencesResult {
  const scopeMatched = !params.sharedSettingsSnap.scope || !params.currentScope || params.sharedSettingsSnap.scope === params.currentScope;
  const sendShortcut = normalizeSendShortcut(scopeMatched ? params.sharedSettingsSnap.settings?.sendShortcut : "ctrl_enter") as "enter" | "ctrl_enter";
  const preferredSendMode = normalizeSessionSendMode(scopeMatched ? params.sharedSettingsSnap.settings?.sessionSendMode : "queue") as "queue" | "steer";
  const threadCaps = (params.thread?.capabilities as Readonly<Record<string, unknown>> | null | undefined) ?? null;
  const evaluated = params.creating
    ? { preferred: preferredSendMode, effective: "idle" as const, restricted: false, restrictedReason: "" }
    : (resolveEffectiveSessionSendMode({
        preference: preferredSendMode,
        backend: params.backend,
        thread: params.thread ?? null,
        active: params.isRunning,
        compacting: params.compacting,
        claudeNativeQueue: threadCaps?.claudeNativeQueue !== false,
        hasPendingRequests: params.hasPendingRequests,
        serviceSupported: params.capabilities.sessionSendMode === true,
      }) as {
        readonly preferred: "queue" | "steer";
        readonly effective: "idle" | "queue" | "steer";
        readonly restricted: boolean;
        readonly restrictedReason: string;
      });
  const canSteerOnSend = evaluated.effective === "steer";
  return {
    sendShortcut,
    preferredSendMode,
    effectiveSendMode: evaluated.effective,
    sendMode: canSteerOnSend ? "steer" : preferredSendMode,
    canSteerOnSend,
    restricted: evaluated.restricted,
    restrictedReason: evaluated.restrictedReason,
  };
}

// 用户拍板（OPT-003，2026-12-08）：仅普通 send（非新建/目标/定时/压缩排队）且服务端宣告能力时显式透传 sendMode；（LP-0082 按 6072e9be6 恢复）
// 用户要求（2026-12-10）：排队取回的普通草稿在普通发送重新进入队列时按锚点插回原队列位置，
// 仅对普通 send 生效，不影响空闲直发、目标模式、定时发送或新建会话。（LP-0063 按 6072e9be6 恢复）
export function buildMainSubmitDraftPayload(params: {
  readonly payload: PromptSubmitPayload;
  readonly creating: boolean;
  readonly activeBackend: ConversationBackend;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly explicitPermissionMode?: string | null;
  readonly queueInsertBeforeIds?: readonly string[] | null;
  readonly preferredSendMode?: "queue" | "steer";
  readonly editingQueued?: boolean;
  readonly fastModeEnabled: boolean;
  readonly compacting: boolean;
}): SubmitMessageInput["draft"] {
  const isGoal = Boolean(params.payload.goalMode);
  const isScheduled = Boolean(params.payload.scheduledAtMs);
  const queueOnly = !params.creating && !isGoal && !isScheduled && params.activeBackend === "codex" && params.compacting;
  const canSpecifySendMode = !params.creating && !isGoal && !isScheduled && !queueOnly && params.capabilities.sessionSendMode === true;
  // 用户要求（2026-12-22）：Ctrl/⌘ + Shift + Enter 单次触发强制引导（受限态仍由服务端静默降级入队），不改写全局共享设置且不用于排队编辑。
  const steerByShortcut = !params.editingQueued && params.payload.sendModeOverride === "steer";
  const requestedSendMode = canSpecifySendMode ? (steerByShortcut || params.preferredSendMode === "steer" ? "steer" : "queue") : undefined;
  const anchors = Array.isArray(params.queueInsertBeforeIds)
    ? params.queueInsertBeforeIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const includeQueueAnchors = !params.creating && !isGoal && !isScheduled && params.capabilities.queueInsertAnchor === true && anchors.length > 0;
  return {
    ...params.payload,
    model: params.payload.modelId,
    ...(params.creating && params.explicitPermissionMode ? { explicitPermissionMode: params.explicitPermissionMode } : {}),
    ...(requestedSendMode ? { sendMode: requestedSendMode } : {}),
    ...(includeQueueAnchors ? { queueInsertBeforeIds: [...anchors] } : {}),
    ...(params.creating && params.activeBackend === "codex" && params.capabilities.fastMode === true ? { fastMode: params.fastModeEnabled } : {}),
  };
}

// 按 6072e9be6 恢复（LP-0070 / C2-0896）：旧位置 assets/harness/features/conversation/selection.js:213,397-399,479,544；
// 用户要求切换会话后有内容就从末尾续写；普通草稿与排队编辑都恢复完成后再定位，同会话刷新不重置选区。（LP-0070 按 6072e9be6 恢复）
// 新建会话沿用跨端焦点策略：仅在 focus !== false 且允许主输入区获焦时调用 focusNewChatEnd({ allowEmpty: true })。
export async function orchestrateSessionSwitchPromptFocus(params: {
  readonly switchedThread: boolean;
  readonly force?: boolean;
  readonly isCreating: boolean;
  readonly focus?: boolean;
  readonly canTakeFocus?: () => boolean;
  readonly restoreDraft?: () => Promise<void> | void;
  readonly restoreQueuedEdit?: () => Promise<void> | void;
  readonly requestPromptEndFocus?: () => void;
  readonly focusNewChatEnd?: (opts: { readonly allowEmpty: true }) => void;
}): Promise<void> {
  if (params.isCreating) {
    await params.restoreDraft?.();
    if (params.focus !== false && (params.canTakeFocus ? params.canTakeFocus() : true)) {
      params.focusNewChatEnd?.({ allowEmpty: true });
    }
    return;
  }
  if (!params.switchedThread) {
    // 同一会话刷新或 force 强制补读不重置光标，也不新增末尾定位请求。
    return;
  }
  await params.restoreDraft?.();
  await params.restoreQueuedEdit?.();
  params.requestPromptEndFocus?.();
}

export function orchestrateSessionSwitchPromptFocusSync(params: {
  readonly switchedThread: boolean;
  readonly isCreating: boolean;
  readonly focus?: boolean;
  readonly canTakeFocus?: () => boolean;
  readonly restoreQueuedEdit?: () => void;
  readonly requestPromptEndFocus?: () => void;
  readonly focusNewChatEnd?: (opts: { readonly allowEmpty: true }) => void;
}): void {
  if (params.isCreating) {
    if (params.focus !== false && (params.canTakeFocus ? params.canTakeFocus() : true)) {
      params.focusNewChatEnd?.({ allowEmpty: true });
    }
    return;
  }
  if (!params.switchedThread) return;
  params.restoreQueuedEdit?.();
  // 用户要求手机版打开侧边会话时焦点不要在编辑区内：显式传入 focus: false 时跳过切会话聚焦，仍保留排队编辑恢复。
  if (params.focus !== false && (params.canTakeFocus ? params.canTakeFocus() : true)) {
    params.requestPromptEndFocus?.();
  }
}

// 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/draft-restore.js:133-174 & scripts/conversation-pane-parity-lifecycle.test.mjs:401-480；
// 授权失效（authenticated=false）或授权代次（authEpoch）变更时彻底清零主面板草稿（含 draft.attachments），防止重登后残留旧授权私有输入。
export function shouldResetMainDraftForAuthChange(
  prev: { readonly authenticated: boolean; readonly authEpoch: number },
  next: { readonly authenticated: boolean; readonly authEpoch: number },
): boolean {
  return !next.authenticated || prev.authEpoch !== next.authEpoch;
}

// 按 6072e9be6 恢复（LP-0266）：绑定认证态/授权代次/设备 ID/选择代次/当前会话 ID，供 MessageMediaStrip 丢弃迟到图片重读结果。
export function buildMediaRetryOwnerKey(params: {
  readonly authenticated: boolean;
  readonly authEpoch: number;
  readonly deviceId: string | null | undefined;
  readonly selectionEpoch: number;
  readonly threadId: string | null | undefined;
}): string {
  return `${params.authenticated ? params.authEpoch : "anon"}:${params.deviceId || ""}:${params.selectionEpoch}:${params.threadId || ""}`;
}

// 按 6072e9be6 恢复（LP-0303）：旧位置 assets/harness/features/local-files.js & 18-skills-effort-approval-deck.case.mjs:4260-4341
// 仅在服务端宣告 workspacePathsExist 且非新建会话有选定会话时开启正文隐式文件引用批量校验与原位升级。
export function buildImplicitFileRefProps(params: {
  readonly workspacePathsExistSupported: boolean;
  readonly canVerifyPaths: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly authEpoch: number;
  readonly scopeKey: string | null;
  readonly workspaceCwd: string;
  readonly pathsOwnerKey?: string | null;
  readonly peekPathExists: MarkdownViewProps["resolveImplicitFileRef"];
  readonly probePaths: MarkdownViewProps["probeImplicitFileRefs"];
}): Pick<
  MarkdownViewProps,
  "verifyImplicitFileRefs" | "resolveImplicitFileRef" | "probeImplicitFileRefs" | "implicitFileRefOwnerKey" | "implicitFileRefCacheKey"
> {
  const verifyImplicitFileRefs = Boolean(
    params.workspacePathsExistSupported && params.canVerifyPaths && !params.creating && params.selectedThreadId && params.scopeKey,
  );
  return {
    verifyImplicitFileRefs,
    resolveImplicitFileRef: params.peekPathExists,
    probeImplicitFileRefs: params.probePaths,
    implicitFileRefOwnerKey: params.scopeKey ? `${params.authEpoch}:${params.scopeKey}:${params.workspaceCwd || ""}` : null,
    ...(params.pathsOwnerKey !== undefined ? { implicitFileRefCacheKey: params.pathsOwnerKey } : {}),
  };
}

// 按 6072e9be6 恢复（LP-0838 / LP-0743）：旧位置 assets/harness/features/sidebar/thread-deletion.js:194-216
// 打开删除确认弹窗前先核对登录态、只读、在线、并发写冲突（hasDeletionConflict）与 nativePermanentDeletion 能力，任一命中直接拦截且绝不残留 confirming 锁。
export function beginGuardedThreadDeletionConfirm(params: {
  readonly authenticated: boolean;
  readonly readOnly: boolean;
  readonly anyBackendConnected: boolean;
  readonly nativePermanentDeletionSupported?: boolean;
  readonly hasDeletionConflict: (threadId: string) => boolean;
  readonly sidebarStore: SidebarStoreHook;
  readonly deviceId: string | undefined;
  readonly thread: { readonly id: string; readonly title?: string | null; readonly backend?: string | null };
  readonly openConfirm: () => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): boolean {
  const id = typeof params.thread?.id === "string" ? params.thread.id.trim() : "";
  if (!id || !params.authenticated || params.readOnly || !params.anyBackendConnected) return false;
  if (params.hasDeletionConflict(id)) return false;
  const sb = params.sidebarStore.getState();
  if (sb.getThreadDeletion(id, params.deviceId)) return false;
  const inferredBackend = inferConversationBackend(params.thread.backend, id);
  const nativePermanent = inferredBackend === "claude" || inferredBackend === "antigravity";
  // 用户要求所有实例均永久删除原生历史；旧服务不能把仅移出列表的成功回执冒充永久删除。（LP-0743 按 6072e9be6 恢复）
  if (nativePermanent && params.nativePermanentDeletionSupported !== true) {
    params.onNotice?.("当前服务尚不支持该实例的永久删除，请更新 Elves 后重试。", true);
    return false;
  }
  if (!sb.beginDeletionConfirm(id, params.thread.title || "未命名会话", `confirm-${id}`, params.deviceId)) return false;
  params.openConfirm();
  return true;
}

// 按 6072e9be6 恢复（LP-0030）：旧位置 scripts/conversation-pane-dom.test.mjs:1445-1493；
// 切会话期间捕获当前 selectionEpoch 世代守卫，loadDraft 异步返回或 selectAndLoadThread 失败时若已切至新会话则立即丢弃旧结果，防止慢会话草稿覆盖新会话或二次触发拉取。
export async function runGuardedSessionSwitch<TDraft>(params: {
  readonly getEpoch: () => number;
  readonly switchEpoch: number;
  readonly loadDraft?: (() => Promise<TDraft | null>) | null;
  readonly applyDraft?: (draft: TDraft | null) => void;
  readonly afterDraftFocus?: () => Promise<void> | void;
  readonly selectAndLoadThread?: (() => Promise<void>) | null;
  readonly onLoadError?: (err: unknown) => void;
  readonly throwOnLoadError?: boolean;
  readonly onFinally?: () => void;
}): Promise<boolean> {
  const isCurrent = () => params.getEpoch() === params.switchEpoch;
  if (params.loadDraft) {
    const loaded = await params.loadDraft();
    if (!isCurrent()) return false;
    params.applyDraft?.(loaded);
  }
  if (!isCurrent()) return false;
  if (params.afterDraftFocus) {
    const focusOutcome = params.afterDraftFocus();
    if (focusOutcome && typeof (focusOutcome as PromiseLike<unknown>).then === "function") {
      await focusOutcome;
    }
  }
  if (!isCurrent()) return false;
  if (!params.selectAndLoadThread) return true;
  try {
    await params.selectAndLoadThread();
  } catch (err) {
    if (isCurrent()) {
      params.onLoadError?.(err);
      if (params.throwOnLoadError === true) throw err;
    }
  } finally {
    params.onFinally?.();
  }
  return isCurrent();
}

export interface MainMessageEditValidationInput {
  readonly threadId: string | null;
  readonly selectedThreadId: string | null;
  readonly turnId: string | null | undefined;
  readonly messageId: string;
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly originalText: string;
  readonly quotes: readonly TopQuoteCard[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly skills?: readonly { readonly name: string; readonly path: string }[];
  readonly draftText?: string;
  readonly draftSkills?: readonly SkillChip[];
  readonly draftFileMentions?: readonly FileMentionChip[];
  readonly draftInlineQuotes?: readonly InlineQuoteChip[];
  readonly preservedAttachments?: {
    readonly content?: readonly unknown[];
    readonly fileAttachments?: readonly unknown[];
    readonly remoteImages?: readonly unknown[];
    readonly remoteVideos?: readonly unknown[];
  } | null;
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly hasPending: boolean;
  readonly submitting: boolean;
  readonly onboardingLaunching: boolean;
  readonly readOnly: boolean;
  readonly sentMessageEditAllowed: boolean;
  readonly connected: boolean;
  readonly compactionLocked: boolean;
  readonly isActiveThread: boolean;
  readonly stale: boolean;
  readonly messageEditHistory: boolean;
  readonly quotedReferencesSupported: boolean;
  readonly messageEditModelSettingsSupported: boolean;
  readonly selectedModelId: string;
  readonly reasoningEffort: string;
  readonly threadModelId: string | null | undefined;
  readonly threadReasoningEffort: string | null | undefined;
}

export type MainMessageEditValidationResult =
  | { readonly kind: "blocked" }
  | { readonly kind: "notice"; readonly message: string }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ok";
      readonly threadId: string;
      readonly turnId: string;
      readonly prompt: string;
      readonly reconciledInlineQuotes: readonly InlineQuoteChip[];
      readonly combinedQuotes: readonly (TopQuoteCard | InlineQuoteChip)[];
      readonly quotesPayload: readonly Record<string, unknown>[];
      readonly model: string;
      readonly reasoningEffort: string;
      readonly modelSettingsSupported: boolean;
    };

// 按 6072e9be6 恢复（LP-0630）：旧位置 assets/harness/features/messages/message-edit.js:1148-1215
// 行内历史消息编辑提交前全量校验：并发/离线/只读/权限/压缩/运行中、陈旧目标区分文案、空内容含保留附件判定、
// /goal+引用互斥、quotedReferences 能力、AGY /goal 子命令与 messageEditModelSettings 保护。
export function validateMainMessageEditBeforeSubmit(input: MainMessageEditValidationInput): MainMessageEditValidationResult {
  if (
    !input.threadId ||
    !input.turnId ||
    input.busy ||
    input.stopping ||
    input.hasPending ||
    input.submitting ||
    input.onboardingLaunching ||
    input.readOnly ||
    !input.sentMessageEditAllowed ||
    !input.connected ||
    input.threadId !== input.selectedThreadId ||
    input.compactionLocked ||
    input.isActiveThread
  ) {
    return { kind: "blocked" };
  }
  if (input.stale) {
    return {
      kind: "error",
      message: input.messageEditHistory ? "会话历史已变化，请取消后重新编辑。" : "最后一条消息已变化，请取消后重新编辑。",
    };
  }
  const prompt = input.text.trim();
  const reconciledInlineQuotes = reconcileInlineQuotesForPlainEdit(
    input.text,
    input.originalText || "",
    input.inlineQuotes || [],
  ) as readonly InlineQuoteChip[];
  const combinedQuotes: readonly (TopQuoteCard | InlineQuoteChip)[] = [...(input.quotes || []), ...reconciledInlineQuotes];
  const quotesPayload = serializeQuotesPayload(combinedQuotes) as readonly Record<string, unknown>[];
  const preserved = input.preservedAttachments;
  const hasPreservedAttachments = Boolean(
    preserved &&
      (input.backend === "claude"
        ? Array.isArray(preserved.fileAttachments) && preserved.fileAttachments.length > 0
        : (Array.isArray(preserved.content) && preserved.content.length > 0) ||
          (Array.isArray(preserved.fileAttachments) && preserved.fileAttachments.length > 0) ||
          (Array.isArray(preserved.remoteImages) && preserved.remoteImages.length > 0) ||
          (Array.isArray(preserved.remoteVideos) && preserved.remoteVideos.length > 0)),
  );
  if (!prompt && quotesPayload.length === 0 && !hasPreservedAttachments) {
    return { kind: "notice", message: "请输入修改后的消息" };
  }
  if (quotesPayload.length > 0 && isGoalSlashPrompt(prompt)) {
    return { kind: "error", message: "目标模式暂不支持附带引用，请先移除引用或取消目标前缀。" };
  }
  if (quotesPayload.length > 0 && !input.quotedReferencesSupported) {
    return { kind: "error", message: "当前运行的服务尚不支持编辑包含引用的消息，请更新程序后再发送。" };
  }
  const agyGoalControlError = input.backend === "antigravity" ? String(antigravityUnsupportedGoalControl(prompt, { backend: "antigravity" }) ?? "") : "";
  if (agyGoalControlError) {
    return { kind: "error", message: agyGoalControlError };
  }
  const chosenModel = input.selectedModelId || "";
  const chosenEffort = input.reasoningEffort || "";
  const model = chosenModel || (chosenEffort ? input.threadModelId || "" : "");
  const reasoningEffort = chosenEffort;
  const modelSettingsSupported = input.messageEditModelSettingsSupported;
  if (
    !modelSettingsSupported &&
    ((chosenModel && chosenModel !== (input.threadModelId || "")) || (chosenEffort && chosenEffort !== (input.threadReasoningEffort || "")))
  ) {
    return { kind: "blocked" };
  }
  return {
    kind: "ok",
    threadId: input.threadId,
    turnId: input.turnId,
    prompt,
    reconciledInlineQuotes,
    combinedQuotes,
    quotesPayload,
    model,
    reasoningEffort,
    modelSettingsSupported,
  };
}

// 按 6072e9be6 恢复（LP-0630）：旧位置 assets/harness/features/messages/message-edit.js:1301-1350
// 历史已回退但发送失败时，仅在主输入框为空（无文本/无技能/文件/行内引用/顶部引用/目标/定时）时，
// 将修改后的正文、顶部引用和行内短引用（按精确 Unicode 码点 promptRange 剥离还原为原子芯片与 _offset）安全回填至主输入框。
export function restoreRevertedMessageEditToDraft(params: {
  readonly currentDraft: ComposerDraftPayload;
  readonly preservedText: string;
  readonly originalText: string;
  readonly preservedQuotes: readonly TopQuoteCard[];
  readonly preservedInlineQuotes: readonly InlineQuoteChip[];
  readonly draftText?: string;
  readonly draftSkills?: readonly SkillChip[];
  readonly draftFileMentions?: readonly FileMentionChip[];
  readonly draftInlineQuotes?: readonly InlineQuoteChip[];
}): ComposerDraftPayload | null {
  const cur = params.currentDraft;
  if (cur.attachments.length > 0) return null;
  // 按 6072e9be6 恢复（LP-0093 C2-0191 / LP-0630）：旧位置 assets/harness/features/messages/message-edit.js:1301-1351；
  // 历史已回退但后续发送失败时单源委托 composerController.resolveRevertedEditComposerBackfill 安全回填正文与行内/顶部引用；
  // 若来自 ProseMirror 富文本编辑且不含跨项目绝对路径文件芯片，额外无损恢复技能、工作区文件与行内短引用芯片。
  const hasRichDraft =
    typeof params.draftText === "string" &&
    ((params.draftSkills?.length ?? 0) > 0 || (params.draftFileMentions?.length ?? 0) > 0 || (params.draftInlineQuotes?.length ?? 0) > 0);
  const hasAbsoluteFileMention = Boolean(params.draftFileMentions?.some(m => m?.isAbsolute === true));
  const backfill = resolveRevertedEditComposerBackfill({
    editText: params.preservedText,
    originalText: params.originalText,
    editQuotes: params.preservedQuotes as unknown as readonly Record<string, unknown>[],
    editInlineQuotes: params.preservedInlineQuotes as unknown as readonly Record<string, unknown>[],
    currentDraft: cur,
  });
  if (!backfill) return null;
  if (hasRichDraft && !hasAbsoluteFileMention) {
    return {
      ...cur,
      text: params.draftText!,
      skills: [...(params.draftSkills ?? [])],
      fileMentions: [...(params.draftFileMentions ?? [])],
      inlineQuotes: [...(params.draftInlineQuotes ?? [])],
      quotes: backfill.quotes as unknown as readonly TopQuoteCard[],
    };
  }
  return {
    ...cur,
    text: backfill.text,
    quotes: backfill.quotes as unknown as readonly TopQuoteCard[],
    inlineQuotes: backfill.inlineQuotes as unknown as readonly InlineQuoteChip[],
  };
}

// 按 6072e9be6 恢复（LP-0630）：旧位置 assets/harness/features/messages/message-edit.js:1148-1382
// 主面板历史消息编辑提交流程编排：前置全量校验 -> submitMessageEdit -> 成功清未读/原位静默刷新或强刷/后台侧栏 ->
// 失败按已回退退出回填主框强刷 / AGY 首次引导区 / 编辑框内错误 / 切走切回已回退强刷分流。
export async function executeMainMessageEditSubmit(params: {
  readonly validationInput: MainMessageEditValidationInput;
  readonly historyHead?: string | null;
  readonly submitMessageEdit: (payload: {
    readonly threadId: string;
    readonly turnId: string;
    readonly messageId: string;
    readonly prompt: string;
    readonly quotes?: readonly Record<string, unknown>[];
    readonly skills?: readonly { readonly name: string; readonly path: string }[];
    readonly originalAttachments?: MessageEditOriginalAttachments | null;
    readonly historyHead?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  }) => Promise<MessageEditOutcome>;
  readonly clearUnread: (threadId: string) => void;
  readonly reloadThread: (threadId: string) => Promise<unknown>;
  readonly forceSelectThread: (threadId: string) => Promise<unknown>;
  readonly loadSidebar: () => Promise<unknown>;
  readonly isStillSameSelection: () => boolean;
  readonly isStillSameScope: () => boolean;
  readonly isStillEditingThis: () => boolean;
  readonly getCurrentDraft: () => ComposerDraftPayload;
  readonly applyRestoredDraft: (draft: ComposerDraftPayload) => void;
  readonly focusPromptEditor?: () => void;
  readonly onStartSubmitting: () => void;
  readonly onClearEdit: () => void;
  readonly onEditError: (message: string | null) => void;
  readonly onEditOnboarding: (onboarding: MessageEditOnboardingState) => void;
  readonly onNotice: (message: string, isError?: boolean) => void;
  readonly onFinishSubmitting: (opts?: { readonly keepProgressStage?: boolean }) => void;
}): Promise<void> {
  const checked = validateMainMessageEditBeforeSubmit(params.validationInput);
  if (checked.kind === "blocked") return;
  if (checked.kind === "notice") {
    params.onNotice(checked.message, false);
    return;
  }
  if (checked.kind === "error") {
    params.onEditError(checked.message);
    return;
  }
  params.onStartSubmitting();
  let keepProgressStage = false;
  try {
    const out = await params.submitMessageEdit({
      threadId: checked.threadId,
      turnId: checked.turnId,
      messageId: params.validationInput.messageId,
      prompt: checked.prompt,
      ...(checked.quotesPayload.length > 0 ? { quotes: checked.quotesPayload } : {}),
      ...(Array.isArray(params.validationInput.skills) ? { skills: params.validationInput.skills } : {}),
      ...(params.historyHead ? { historyHead: params.historyHead } : {}),
      ...(checked.modelSettingsSupported && checked.model ? { model: checked.model } : {}),
      ...(checked.modelSettingsSupported && checked.reasoningEffort ? { reasoningEffort: checked.reasoningEffort } : {}),
    });
    if (out.status === "completed") {
      params.clearUnread(checked.threadId);
      params.onClearEdit();
      // 用户要求（2026-12-03）：编辑消息确认送达后不走 selectThread(force: true) 清屏，
      // 而是原位保留编辑前历史与新发送气泡，随后用静默 reloadThread 对齐服务端元数据与分页游标。（LP-0630 按 6072e9be6 恢复）
      if (params.isStillSameScope()) {
        if (out.needsFullSelect) {
          void Promise.resolve(params.forceSelectThread(checked.threadId)).catch(() => {});
        } else {
          void Promise.resolve(params.reloadThread(checked.threadId)).catch(() => {});
        }
      }
      // 用户要求（2026-12-03）优化历史消息编辑响应速度：
      // 主会话详情同步完成后立即结束活动锁与编辑态，侧栏列表改为后台异步刷新，不再阻塞用户继续操作。（LP-0630 按 6072e9be6 恢复）
      void Promise.resolve(params.loadSidebar()).catch(() => {});
      return;
    }
    if (out.status === "pending") {
      // 8s Fast-Ack 返回 pending 属于正常后台继续执行：保持分阶段进度文案，交由实时流或 2s 轮询结案。
      keepProgressStage = true;
      return;
    }
    const stillEditing = params.isStillEditingThis();
    if (out.status === "failed" && out.revertedBeforeFail) {
      if (stillEditing) {
        params.onClearEdit();
        if (params.isStillSameSelection()) {
          const restored = restoreRevertedMessageEditToDraft({
            currentDraft: params.getCurrentDraft(),
            preservedText: params.validationInput.text,
            originalText: params.validationInput.originalText,
            preservedQuotes: params.validationInput.quotes,
            preservedInlineQuotes: params.validationInput.inlineQuotes,
            draftText: params.validationInput.draftText,
            draftSkills: params.validationInput.draftSkills,
            draftFileMentions: params.validationInput.draftFileMentions,
            draftInlineQuotes: params.validationInput.draftInlineQuotes,
          });
          if (restored) {
            params.applyRestoredDraft(restored);
            // 按 6072e9be6 恢复（LP-0093 C2-0191）：旧位置 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:1147-1165；
            // 安全回填正文后聚焦主输入区 #prompt 便于用户直接重新发送。
            params.focusPromptEditor?.();
          }
        }
      }
      params.onNotice(out.error || "历史已回退，修改后的消息未发送，可直接重新发送", true);
      if (params.isStillSameScope()) {
        void Promise.resolve(params.forceSelectThread(checked.threadId)).catch(() => {});
      }
      return;
    }
    if (stillEditing && out.status === "failed" && !out.revertedBeforeFail && out.errorCode === "agyOnboardingRequired") {
      params.onEditOnboarding({
        message: out.error ?? "",
        command: out.onboardingCommand ?? "",
        instanceLabel: out.instanceLabel ?? "",
        launching: false,
        launched: false,
        launchError: "",
        revealCommand: false,
      });
      return;
    }
    if (out.error) {
      if (stillEditing) params.onEditError(out.error);
      else params.onNotice(out.error, true);
    }
  } catch (rawError) {
    const err = rawError as { readonly message?: string } | null;
    const msg = err?.message || "编辑重发失败";
    if (params.isStillEditingThis()) {
      params.onEditError(msg);
    } else {
      params.onNotice(msg, true);
    }
  } finally {
    params.onFinishSubmitting({ keepProgressStage });
  }
}

// 按 6072e9be6 恢复（LP-0228）：主面板提交审批/提问/表单前统一核对只读态与按后端独立的审批权限。
export function canSubmitMainPaneApproval(params: {
  readonly target: BackendCapabilityTarget;
  readonly sessionSnapshot: BackendCapabilitySessionSnapshot | null | undefined;
  readonly readOnly: boolean;
}): boolean {
  return resolvePaneApprovalsAllowed(params.target, params.sessionSnapshot, params.readOnly);
}

// 按 6072e9be6 恢复（LP-0562）：旧位置 assets/harness/features/conversation/history-view.js:736-740
// 消息复制文本为空时明确提示「这条消息没有可复制的文字」，绝不静默忽略。
export function dispatchMessageCopyText(
  value: string,
  handlers: {
    readonly copyText: (text: string, richHtml?: string) => void;
    readonly showNotice: (message: string, isError?: boolean) => void;
  },
  richHtml?: string,
): boolean {
  if (!value || !value.trim()) {
    handlers.showNotice("这条消息没有可复制的文字");
    return false;
  }
  handlers.copyText(value, richHtml);
  return true;
}

export { type ComposerSendTarget, isSameComposerSendTarget, mapTurnIndexResponseToNavEntries, mapTurnJumpOutcomeToNavResult };

// 按 6072e9be6 恢复（LP-0456）：旧位置 assets/harness/features/approvals.js:398-470
// 完整透传 optionId / optionIndex / feedback，确保 Claude 计划审批原生批准编号与修改意见送达 approvalController。
export function buildApprovalSubmitOptions(decision: ApprovalDecision, extra?: ApprovalDecisionExtra) {
  return {
    decision,
    optionId: extra?.optionId,
    optionIndex: extra?.optionIndex,
    feedback: extra?.feedback,
  };
}

// LP-0845-PURE-START
// 按 6072e9be6 恢复（LP-0845）：旧位置 assets/harness/features/global-input.js:71-160 与 assets/harness/features/session/related.js:734
const ACTIVE_COMPUTER_USE_STATUSES = new Set(["active", "inProgress", "running", "pending"]);

function isComputerUseTurnItem(item: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!item || typeof item !== "object") return false;
  const meta = item._meta as Readonly<Record<string, unknown>> | undefined;
  const result = item.result as Readonly<Record<string, unknown>> | undefined;
  const resultMeta = result?._meta as Readonly<Record<string, unknown>> | undefined;
  const surfaces = [item.toolSurface, meta?.["codex/toolSurface"], resultMeta?.["codex/toolSurface"]];
  if (
    surfaces.some(surface => Boolean(surface && typeof surface === "object" && (surface as { readonly kind?: unknown }).kind === "browserUse")) ||
    item.pluginId === "unified-computer-use@openai-bundled"
  ) {
    return true;
  }
  const args = item.arguments as Readonly<Record<string, unknown>> | undefined;
  const names = [item.tool, item.name, item.server, item.pluginId, item.type, args?.name, args?.tool, result?.name]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return /(?:computer|browser)[\s_-]*use/i.test(names);
}

function isTurnsComputerUseActive(turns: readonly Readonly<Record<string, unknown>>[] | null | undefined): boolean {
  if (!Array.isArray(turns) || turns.length === 0) return false;
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t];
    const rawStatus = turn?.status;
    const turnStatus =
      typeof rawStatus === "string"
        ? rawStatus
        : rawStatus && typeof rawStatus === "object"
          ? String((rawStatus as { readonly status?: unknown; readonly type?: unknown }).status ?? (rawStatus as { readonly type?: unknown }).type ?? "")
          : "";
    if (!ACTIVE_COMPUTER_USE_STATUSES.has(turnStatus)) continue;
    const items = Array.isArray(turn?.items) ? (turn.items as readonly Readonly<Record<string, unknown>>[]) : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (!isComputerUseTurnItem(item)) continue;
      const rawItemStatus = item?.status;
      const itemStatus =
        typeof rawItemStatus === "string"
          ? rawItemStatus
          : rawItemStatus && typeof rawItemStatus === "object"
            ? String((rawItemStatus as { readonly status?: unknown }).status ?? "")
            : "";
      if (ACTIVE_COMPUTER_USE_STATUSES.has(itemStatus) || (!itemStatus && i === items.length - 1)) return true;
    }
  }
  return false;
}

export interface WorkspaceGlobalInputHooksInput {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly readOnly: boolean;
  readonly connected: boolean;
  readonly sideThreadsEnabled?: boolean;
  readonly createSidePending: boolean;
  readonly onCreateSideThread: () => void;
  readonly turns?: readonly Readonly<Record<string, unknown>>[];
  readonly isProtocolComputerUseActive?: () => boolean;
  readonly stopComputerUse: () => Promise<unknown> | void;
  readonly isQueueDragging: () => boolean;
  readonly finishQueueDrag: () => void;
  readonly isRelatedSessionOpen: () => boolean;
  readonly returnToParentSession: () => Promise<unknown> | void;
  readonly isSideCreationOpen: () => boolean;
  readonly requestSideCreationBack: () => void;
  readonly dismissQuoteSelectionToolbar: () => boolean;
  readonly onSyncMobileSubagentPopstate: (state: unknown) => void;
  readonly onPassiveRestoreFocus?: () => void;
  readonly closeTopReactOverlay: (reason: string) => boolean;
  readonly onError: (message: string) => void;
}

export function createWorkspaceGlobalInputHooks(
  input: WorkspaceGlobalInputHooksInput,
): Partial<Omit<ShellGlobalInputOptions, "isSessionsRoute" | "mobileSidebarOpen" | "closeMobileSidebar" | "isSessionWindow" | "sessionTitle">> {
  return {
    canCreateSideThread: () =>
      !input.creating &&
      Boolean(input.selectedThreadId) &&
      input.sideThreadsEnabled !== false &&
      !input.readOnly &&
      input.connected &&
      !input.createSidePending,
    onCreateSideThread: input.onCreateSideThread,
    isComputerUseRunning: () => isTurnsComputerUseActive(input.turns) || input.isProtocolComputerUseActive?.() === true,
    stopComputerUse: input.stopComputerUse,
    isQueueDragging: input.isQueueDragging,
    finishQueueDrag: input.finishQueueDrag,
    isRelatedSessionOpen: input.isRelatedSessionOpen,
    returnToParentSession: input.returnToParentSession,
    isSideCreationOpen: input.isSideCreationOpen,
    requestSideCreationBack: input.requestSideCreationBack,
    dismissQuoteSelectionToolbar: input.dismissQuoteSelectionToolbar,
    onSyncMobileSubagentPopstate: input.onSyncMobileSubagentPopstate,
    onPassiveRestoreFocus: input.onPassiveRestoreFocus,
    closeTopReactOverlay: input.closeTopReactOverlay,
    onError: input.onError,
  };
}

export function resolveRelatedSessionHeaderState(params: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly relatedView?: { readonly kind?: string; readonly threadId?: string; readonly parentThreadId?: string } | null;
  readonly models: readonly { readonly id: string; readonly model?: string; readonly label?: string; readonly displayName?: string }[];
  readonly onBack?: () => void;
}): RelatedSessionHeaderState | null {
  if (params.creating || !params.selectedThreadId) return null;
  const viewKindRaw = readNonEmptyString(params.thread?.viewKind);
  const relatedMatch = params.relatedView && params.relatedView.threadId === params.selectedThreadId ? params.relatedView : null;
  const kind: "side" | "subagent" | null =
    viewKindRaw === "side" || viewKindRaw === "subagent"
      ? viewKindRaw
      : relatedMatch?.kind === "side" || relatedMatch?.kind === "subagent"
        ? relatedMatch.kind
        : null;
  if (!kind) return null;
  // 用户要求（2026-12-20）并按 6072e9be6 基线还原（thread-display.js:49-53）：
  // 仅只读子智能体（kind === "subagent"）在关联整页顶栏显示模型与思考深度标签；
  // 侧边会话（kind === "side"）底部输入区已有模型与思考深度选择器，顶栏不展示该标签信息。
  const showModelMeta = kind === "subagent";
  const rawModel = showModelMeta ? readNonEmptyString(params.thread?.model) : null;
  const matchedModel = rawModel ? params.models.find(m => m.id === rawModel || m.model === rawModel) : undefined;
  const modelLabel = matchedModel?.label || matchedModel?.displayName || rawModel || undefined;
  const rawEffort = showModelMeta ? readNonEmptyString(params.thread?.reasoningEffort) : null;
  const effortLabel = rawEffort ? formatReasoningEffortLabel(rawEffort) : undefined;
  return {
    kind,
    title: readNonEmptyString(params.thread?.title) ?? undefined,
    modelLabel,
    effortLabel,
    readOnly: kind === "subagent" || params.thread?.readOnly === true,
    onBack: params.onBack,
  };
}

// 按 6072e9be6 恢复（LP-0726）：旧位置 assets/harness/features/shell.js:161,181；
// 透传异步 onReturnToParent Promise 给 WorkspaceApp，不得用 void 吞掉异常，确保返回主会话失败弹出 danger toast。
export function buildWorkspaceRelatedHeader(params: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly relatedView?: { readonly kind?: string; readonly threadId?: string; readonly parentThreadId?: string } | null;
  readonly models: readonly { readonly id: string; readonly model?: string; readonly label?: string; readonly displayName?: string }[];
  readonly onReturnToParent: () => Promise<unknown> | void;
}): RelatedSessionHeaderState | null {
  return resolveRelatedSessionHeaderState({
    creating: params.creating,
    selectedThreadId: params.selectedThreadId,
    thread: params.thread,
    relatedView: params.relatedView,
    models: params.models,
    onBack: () => params.onReturnToParent(),
  });
}
// LP-0845-PURE-END

/**
 * 按 6072e9be6 恢复（LP-0661）：旧位置 assets/harness/features/remote-access.js:300,951-1006
 * 远程会话页统一经 RuntimeTransport 发起 /api/desktop/remote-access/* 请求，遇 401 自动走本机授权恢复管道，遇 403 转为权限受阻态。
 */
export function createWorkspaceRemoteAccessAdapter(transport: Pick<RuntimeTransport, "request">, isDesktopClient: () => boolean): RemoteAccessApiAdapter {
  return createRemoteAccessApiAdapterFromCommand(
    async (action, payload = {}, signal) => {
      const endpoint = buildLocalRemoteAccessEndpoint(action);
      try {
        return await transport.request(endpoint, { method: "POST", body: payload, signal });
      } catch (error) {
        const err = error as { readonly status?: number; readonly code?: number; readonly message?: string } | null | undefined;
        if (err?.status === 403 || err?.code === 403) {
          throw new RemoteAccessPermissionError(err.message || REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE);
        }
        throw error;
      }
    },
    { isDesktopClient },
  );
}

/**
 * 按 6072e9be6 恢复（LP-0769）：旧位置 assets/harness/session-menu.js:869
 * 推导顶栏会话主菜单的侧边整页视图态（驱动禁用「N 完成」入口）；底部授权不可用与离线提示已按用户要求移除。
 */
export function resolveSideSessionMenuAccess(params: {
  readonly creating: boolean;
  readonly selectedThreadId?: string | null;
  readonly relatedHeader?: RelatedSessionHeaderState | null;
  readonly threadViewKind?: string | null;
  readonly relatedViewKind?: string | null;
}): { readonly sideThreadView: boolean } {
  const hasThread = !params.creating && Boolean(params.selectedThreadId);
  const sideThreadView = Boolean(hasThread && (params.relatedHeader?.kind === "side" || params.threadViewKind === "side" || params.relatedViewKind === "side"));
  return { sideThreadView };
}

/**
 * 按 6072e9be6 恢复（LP-0062 C2-0460）：旧位置 assets/harness/features/composer/session-send-controller.js:1805-1837。
 * 压缩锁定期间普通提交前经 compactionQueueSendReason 校验未知回执、旧设备授权与服务端排队能力。
 */
export function resolveCompactionSubmitBlockReason(params: {
  readonly creating: boolean;
  readonly threadId: string | null | undefined;
  readonly goalMode?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly compactionLocked: boolean;
}): string {
  if (params.creating || !params.threadId || !params.compactionLocked || params.goalMode || params.scheduledAtMs) return "";
  return String(compactionQueueSendReason(params.threadId) || "");
}

/**
 * 按 6072e9be6 恢复（LP-0031）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:584-620 & core/pane-registry.js:427-448；
 * PC 桌面细指针点击侧栏切换至另一会话时自动聚焦主输入框（M2-P0-5：不拦截侧栏按钮 .thread-row），
 * 同会话重点击、被动 replaceHistory、外部可编辑控件聚焦以及手机/Android/粗指针环境均不强切焦点。
 */
export function shouldAutoFocusComposerOnSessionSwitch(params: {
  readonly isReclickingActiveThread: boolean;
  readonly replaceHistory?: boolean;
  readonly isMobileLayout: boolean;
  readonly isAndroidContainer: boolean;
  readonly coarsePointer: boolean;
  readonly documentHidden: boolean;
  readonly hasOpenDialog: boolean;
  readonly activeElementTag: string;
  readonly activeElementEditable: boolean;
  readonly activeElementInsideMainPane: boolean;
  readonly promptDisabled: boolean;
  readonly promptInertOrHidden: boolean;
}): boolean {
  if (params.isReclickingActiveThread || params.replaceHistory === true) return false;
  if (params.isMobileLayout || params.isAndroidContainer || params.coarsePointer) return false;
  if (params.documentHidden || params.hasOpenDialog || params.promptDisabled || params.promptInertOrHidden) return false;
  if (!params.activeElementInsideMainPane) {
    const tag = params.activeElementTag.toUpperCase();
    if (params.activeElementEditable || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return false;
    }
  }
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0031）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:734-760；
 * 管理 Ctrl+Alt+S 新建侧边会话的延迟聚焦令牌；加载期间用户点回主区或取消创建即撤销令牌，杜绝迟到抢焦。
 */
export function createPendingSideFocusController() {
  let armedRequestId: string | null = null;
  return {
    arm(requestId: string) {
      armedRequestId = requestId;
    },
    cancel(requestId?: string) {
      if (!requestId || armedRequestId === requestId) armedRequestId = null;
    },
    consume(requestId: string, onFocus: () => void): boolean {
      if (!requestId || armedRequestId !== requestId) return false;
      armedRequestId = null;
      onFocus();
      return true;
    },
    getArmedRequestId: () => armedRequestId,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0127）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5339-5364；
 * 统一草稿脏标记对比与 pagehide/visibilitychange(hidden)/切会话同步冲刷：仅实际改动标脏并落盘，未改动离开零写入。
 */
export function createDraftFlushController<TDraft extends Parameters<typeof areDraftContentsEqual>[0]>(params: {
  readonly isAuthenticated: () => boolean;
  readonly getTargetThreadId: () => string | null;
  readonly getCurrentDraft: () => TDraft;
  readonly saveDraft: (threadId: string | null, draft: TDraft) => void;
}) {
  let dirty = false;
  return {
    isDirty: () => dirty,
    markDirty() {
      dirty = true;
    },
    clearDirty() {
      dirty = false;
    },
    markIfChanged(prev: TDraft, next: TDraft): boolean {
      if (areDraftContentsEqual(prev, next)) return false;
      dirty = true;
      return true;
    },
    flushIfDirty(): boolean {
      if (!dirty || !params.isAuthenticated()) return false;
      dirty = false;
      params.saveDraft(params.getTargetThreadId(), params.getCurrentDraft());
      return true;
    },
    bindLifecycleFlush(
      win: Pick<Window, "addEventListener" | "removeEventListener"> | null | undefined,
      doc: (Pick<Document, "addEventListener" | "removeEventListener"> & { readonly hidden?: boolean }) | null | undefined,
    ): () => void {
      const onPageHide = () => {
        if (!dirty || !params.isAuthenticated()) return;
        dirty = false;
        params.saveDraft(params.getTargetThreadId(), params.getCurrentDraft());
      };
      const onVisibilityChange = () => {
        if (doc?.hidden) onPageHide();
      };
      win?.addEventListener("pagehide", onPageHide);
      doc?.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        win?.removeEventListener("pagehide", onPageHide);
        doc?.removeEventListener("visibilitychange", onVisibilityChange);
      };
    },
  };
}

/**
 * 按 6072e9be6 恢复（LP-0168）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:1486-1567 & session-menu.js:1102；
 * 关联整页覆盖或移动端/Android 全屏阅读器/侧边创建覆盖下层会话主菜单时返回 true（PC 三列分栏阅读器不算覆盖）。
 */
export function resolveSideSessionMenuCovered(params: {
  readonly relatedHeader: unknown;
  readonly hasRelatedSessionView: boolean;
  readonly isMobileLayout: boolean;
  readonly isAndroidContainer: boolean;
  readonly readerOpen: boolean;
  readonly mobileSideCreationOpen: boolean;
}): boolean {
  if (Boolean(params.relatedHeader) || params.hasRelatedSessionView) return true;
  return Boolean((params.isMobileLayout || params.isAndroidContainer) && (params.readerOpen || params.mobileSideCreationOpen));
}

export interface WorkspaceFileMentionSearchState {
  readonly list: readonly WorkspaceFileCandidate[];
  readonly loading: boolean;
  readonly phase: FileMentionMenuPhase;
  readonly errorMessage: string;
}

export interface WorkspaceFileMentionTarget {
  readonly threadId?: string;
  readonly projectId?: string;
}

function normalizeMentionPath(rawPath: string): { readonly path: string; readonly isDirHint: boolean } {
  const trimmed = String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/");
  const isDirHint = trimmed.endsWith("/");
  const clean = trimmed.replace(/^\/+|\/+$/g, "");
  return { path: clean, isDirHint };
}

/** 按 6072e9be6 恢复（LP-0530）：旧位置 session-menu-controller.js:1260-1293，空查询本地已打开文件与缓存变更零延迟兜底列表。 */
export function buildLocalEmptyQueryMentionItems(
  openPaths: readonly string[],
  cachedChanges: readonly { readonly path?: string; readonly status?: string }[],
): WorkspaceFileCandidate[] {
  const changeStatusByPath = new Map<string, string>();
  for (const entry of cachedChanges) {
    const norm = normalizeMentionPath(entry?.path ?? "").path;
    if (!norm || changeStatusByPath.has(norm)) continue;
    changeStatusByPath.set(norm, String(entry?.status || "M").trim() || "M");
  }
  const seen = new Set<string>();
  const list: WorkspaceFileCandidate[] = [];
  for (const raw of openPaths) {
    const parsed = normalizeMentionPath(raw);
    if (!parsed.path || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    const status = changeStatusByPath.get(parsed.path) || "";
    list.push({
      path: parsed.path,
      isDir: parsed.isDirHint,
      modified: Boolean(status),
      changeStatus: status || undefined,
    });
  }
  for (const [filePath, status] of changeStatusByPath) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    list.push({
      path: filePath,
      isDir: false,
      modified: true,
      changeStatus: status,
    });
  }
  return list.slice(0, 60);
}

/** 按 6072e9be6 恢复（LP-0530）：旧位置 session-menu-controller.js:1295-1340，将本地打开文件置顶并合并去重远端工作区文件。 */
export function mergeEmptyQueryMentionItems(
  openPaths: readonly string[],
  cachedChanges: readonly { readonly path?: string; readonly status?: string }[],
  remoteItems: readonly WorkspaceFileCandidate[],
): WorkspaceFileCandidate[] {
  const remoteByPath = new Map<string, WorkspaceFileCandidate>();
  for (const item of remoteItems) {
    const norm = normalizeMentionPath(item.path).path;
    if (norm && !remoteByPath.has(norm)) remoteByPath.set(norm, { ...item, path: norm });
  }
  const cachedStatusByPath = new Map<string, string>();
  for (const entry of cachedChanges) {
    const norm = normalizeMentionPath(entry?.path ?? "").path;
    if (norm && !cachedStatusByPath.has(norm)) cachedStatusByPath.set(norm, String(entry?.status || "M").trim() || "M");
  }
  const seen = new Set<string>();
  const merged: WorkspaceFileCandidate[] = [];
  for (const raw of openPaths) {
    const parsed = normalizeMentionPath(raw);
    if (!parsed.path || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    const hit = remoteByPath.get(parsed.path);
    if (hit) {
      merged.push(hit);
    } else {
      const status = cachedStatusByPath.get(parsed.path) || "";
      merged.push({ path: parsed.path, isDir: parsed.isDirHint, modified: Boolean(status), changeStatus: status || undefined });
    }
  }
  for (const item of remoteByPath.values()) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    merged.push(item);
  }
  return merged.slice(0, 60);
}

/**
 * 按 6072e9be6 恢复（LP-0530）：旧位置 assets/harness/features/composer/session-menu-controller.js:1342-1763；
 * 统一管理 @ 文件检索的 TTL 缓存、本地空查询兜底、离线错误态、80/100ms 防抖、AbortController 中止与 workspaceMentionSearch 能力降级文案。
 */
export function createWorkspaceFileMentionSearchController(params: {
  readonly isOnline: () => boolean;
  readonly getSupportsMentionSearch: () => boolean;
  readonly getScopeKey: () => string;
  readonly readLocalOpenFilePaths: () => readonly string[];
  readonly readLocalCachedChanges: () => readonly { readonly path?: string; readonly status?: string }[];
  readonly searchRemote: (
    target: WorkspaceFileMentionTarget,
    query: string,
    opts: { readonly supportsMentionSearch: boolean; readonly signal: AbortSignal },
  ) => Promise<
    readonly { readonly path: string; readonly name?: string; readonly isDir?: boolean; readonly changed?: boolean; readonly changeStatus?: string }[]
  >;
  readonly onStateChange: (next: WorkspaceFileMentionSearchState) => void;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  readonly now?: () => number;
}) {
  const CACHE_TTL_MS = 15_000;
  const CACHE_MAX = 40;
  const setTimer = params.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = params.clearTimer ?? (id => clearTimeout(id));
  const now = params.now ?? (() => Date.now());
  const cache = new Map<string, { readonly ts: number; readonly items: readonly WorkspaceFileCandidate[] }>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;
  let reqSeq = 0;

  const cancel = () => {
    reqSeq += 1;
    if (debounceTimer !== null) {
      clearTimer(debounceTimer);
      debounceTimer = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  const toCandidate = (raw: {
    readonly path: string;
    readonly isDir?: boolean;
    readonly changed?: boolean;
    readonly changeStatus?: string;
  }): WorkspaceFileCandidate => ({
    path: raw.path,
    isDir: raw.isDir === true,
    modified: raw.changed === true || Boolean(raw.changeStatus),
    changeStatus: raw.changeStatus || undefined,
  });

  const search = (target: WorkspaceFileMentionTarget | null, rawQuery: string) => {
    const qStr = String(rawQuery ?? "").trim();
    if (!target || (!target.threadId && !target.projectId)) {
      cancel();
      params.onStateChange({ list: [], loading: false, phase: "no-project", errorMessage: "" });
      return;
    }
    const scope = params.getScopeKey();
    const cacheKey = JSON.stringify([scope, target.threadId ?? "", target.projectId ?? "", qStr.toLowerCase()]);
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.ts <= CACHE_TTL_MS) {
      cancel();
      const items = qStr ? hit.items : mergeEmptyQueryMentionItems(params.readLocalOpenFilePaths(), params.readLocalCachedChanges(), hit.items);
      params.onStateChange({ list: items, loading: false, phase: "ready", errorMessage: "" });
      return;
    }
    if (hit) cache.delete(cacheKey);

    const localItems = qStr ? [] : buildLocalEmptyQueryMentionItems(params.readLocalOpenFilePaths(), params.readLocalCachedChanges());
    if (!params.isOnline()) {
      cancel();
      if (localItems.length > 0) {
        params.onStateChange({ list: localItems, loading: false, phase: "ready", errorMessage: "" });
      } else {
        params.onStateChange({ list: [], loading: false, phase: "error", errorMessage: "连接已中断，暂时无法搜索工作区文件" });
      }
      return;
    }

    if (localItems.length > 0) {
      params.onStateChange({ list: localItems, loading: false, phase: "ready", errorMessage: "" });
    } else {
      params.onStateChange({ list: [], loading: true, phase: "loading", errorMessage: "" });
    }

    cancel();
    const currentSeq = ++reqSeq;
    const delayMs = qStr ? 100 : 80;
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      if (currentSeq !== reqSeq || params.getScopeKey() !== scope) return;
      const controller = new AbortController();
      activeAbort = controller;
      const supportsMentionSearch = params.getSupportsMentionSearch();
      void params
        .searchRemote(target, qStr, { supportsMentionSearch, signal: controller.signal })
        .then(remoteRaw => {
          if (activeAbort === controller) activeAbort = null;
          if (controller.signal.aborted || currentSeq !== reqSeq || params.getScopeKey() !== scope) return;
          const normalized = remoteRaw.map(toCandidate);
          if (cache.has(cacheKey)) cache.delete(cacheKey);
          cache.set(cacheKey, { ts: now(), items: normalized });
          if (cache.size > CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          const finalItems = qStr ? normalized : mergeEmptyQueryMentionItems(params.readLocalOpenFilePaths(), params.readLocalCachedChanges(), normalized);
          params.onStateChange({ list: finalItems, loading: false, phase: "ready", errorMessage: "" });
        })
        .catch(error => {
          if (activeAbort === controller) activeAbort = null;
          const errObj = error as { readonly name?: string; readonly message?: string } | null | undefined;
          if (controller.signal.aborted || errObj?.name === "AbortError" || currentSeq !== reqSeq || params.getScopeKey() !== scope) return;
          if (!qStr && localItems.length > 0) return;
          const rawMsg = typeof errObj?.message === "string" ? errObj.message.trim() : "";
          const isGenericHttpFallback = !rawMsg || /^HTTP\s+\d+$/i.test(rawMsg) || /^请求\s+\/api\/workspace\/files\s+失败$/i.test(rawMsg);
          const msg = supportsMentionSearch ? rawMsg || "读取工作区文件失败" : isGenericHttpFallback ? "当前服务暂不支持工作区 @ 文件检索，请更新服务" : rawMsg;
          params.onStateChange({ list: [], loading: false, phase: "error", errorMessage: msg });
        });
    }, delayMs);
  };

  return {
    search,
    cancel,
    clearCache() {
      cache.clear();
    },
  };
}

/**
 * 按 6072e9be6 恢复（LP-0627）：旧位置 assets/harness/features/messages/message-edit.js:749-759；
 * 精准分离 submitting / locked / unavailable：仅 busy/pending/submitting 进入 locked 禁用取消按钮并置 aria-busy，
 * 断线/只读/停止/压缩/运行中/目标陈旧归入 unavailable，允许用户取消退出编辑并在状态行展示“会话状态已变化”提示。
 */
export function resolveInlineMessageEditLocks(params: {
  readonly editBusy: boolean;
  readonly editThreadId: string | null;
  readonly pendingAction: string | null;
  readonly pendingThreadId: string | null;
  readonly hasAnyPending: boolean;
  readonly busy: boolean;
  readonly connected: boolean;
  readonly threadReadOnly: boolean;
  readonly sentMessageEditAllowed: boolean;
  readonly stopping: boolean;
  readonly compactionLocked: boolean;
  readonly isActiveThread: boolean;
  readonly stale: boolean;
}): {
  readonly submitting: boolean;
  readonly locked: boolean;
  readonly unavailable: boolean;
} {
  const submitting = Boolean(
    params.editBusy || (params.pendingAction === "editMessage" && params.editThreadId && params.pendingThreadId === params.editThreadId),
  );
  const locked = Boolean(params.busy || params.hasAnyPending || submitting);
  const unavailable = Boolean(
    !params.connected ||
      params.threadReadOnly ||
      !params.sentMessageEditAllowed ||
      params.stopping ||
      params.compactionLocked ||
      params.isActiveThread ||
      params.stale,
  );
  return { submitting, locked, unavailable };
}

/**
 * 按 6072e9be6 恢复（LP-0653）：旧位置 assets/harness/features/quotes/render.js:236-267
 * 向 ConversationPane 提供 Diff 引用打开变更详情桥接；变更已提交/撤销返回 false 供 locateQuoteTarget 降级打开当前文件。
 */
export async function openWorkspaceQuoteChangeLink(params: {
  readonly hasReaderTarget: boolean;
  readonly activeScopeKey: string | null;
  readonly reader: {
    readonly openChange: (
      target: { readonly scopeKey?: string; readonly threadId?: string | null; readonly projectId?: string | null; readonly sourceProjectId?: string | null },
      change: { readonly path: string; readonly section: "staged" | "unstaged" | "untracked"; readonly repository?: string },
      opts?: { readonly line?: number | null; readonly singleInstance?: boolean; readonly mobileParentTabId?: string | null },
    ) => Promise<boolean>;
    readonly getLastOpenChangeOutcome?: () => "opened" | "missing" | "aborted";
  };
  readonly readerIdentity: { readonly scopeKey?: string; readonly threadId?: string | null; readonly projectId?: string | null };
  readonly isMobile: boolean;
  readonly path: string;
  readonly options?: { readonly section?: string; readonly repository?: string; readonly line?: number; readonly projectId?: string | null };
}): Promise<boolean> {
  const crossProjectId = params.options?.projectId?.trim() || "";
  if ((!params.hasReaderTarget && !crossProjectId) || !params.activeScopeKey || !params.path) return false;
  const rawSection = params.options?.section;
  const section: "staged" | "unstaged" | "untracked" =
    rawSection === "staged" || rawSection === "untracked" || rawSection === "unstaged" ? rawSection : "unstaged";
  // 按 6072e9be6 恢复（LP-0773）：跨项目 diff 引用显式携带 sourceProjectId/projectId 并剥离主会话 threadId，确保后端按跨项目读取变更。
  const targetIdentity = crossProjectId
    ? { scopeKey: params.readerIdentity.scopeKey || params.activeScopeKey, projectId: crossProjectId, sourceProjectId: crossProjectId }
    : params.readerIdentity;
  const opened = await params.reader.openChange(
    targetIdentity,
    { path: params.path, section, ...(params.options?.repository ? { repository: params.options.repository } : {}) },
    { line: params.options?.line ?? null, singleInstance: params.isMobile, mobileParentTabId: null },
  );
  // 退场/并发切换主动中止本次 openChange 时返回 true，防止 locateQuoteTarget 误把用户返回当成变更消失而降级重开文件页。
  if (!opened && params.reader.getLastOpenChangeOutcome?.() === "aborted") return true;
  return opened;
}

function projectThreadActiveGoal(rawGoal: unknown): ActiveGoalSnapshot | null {
  if (!rawGoal || typeof rawGoal !== "object" || Array.isArray(rawGoal)) return null;
  const rec = rawGoal as Record<string, unknown>;
  const objective = typeof rec.objective === "string" ? rec.objective.trim() : "";
  const rawStatus = typeof rec.status === "string" ? rec.status.trim() : "";
  if (!objective || !rawStatus || rawStatus === "complete" || rawStatus === "completed") return null;
  const mappedStatus = (rawStatus === "active" ? "running" : rawStatus) as ActiveGoalSnapshot["status"];
  return {
    ...(rec as unknown as ActiveGoalSnapshot),
    prompt: objective,
    status: mappedStatus,
  };
}

export interface WorkspaceRootAppProps {
  readonly hostDeps?: WorkspaceHostDeps;
  readonly className?: string;
}

type ConfirmActionState =
  | { readonly kind: "delete"; readonly thread: SidebarThreadEntry; readonly expectedDeviceId?: string }
  | { readonly kind: "remove-project"; readonly project: SidebarProjectEntry }
  | { readonly kind: "logout"; readonly expectedDeviceId?: string }
  | { readonly kind: "claude-project-trust"; readonly instanceLabel: string; readonly trustPath: string }
  | {
      readonly kind: "protocol";
      readonly title: string;
      readonly body: string;
      readonly confirmLabel: string;
      readonly danger: boolean;
      readonly className?: string;
    }
  | null;

interface ConfirmDialogState {
  readonly open: boolean;
  readonly payload: ConfirmActionState;
}

// 显式按 kind 映射根确认弹窗内容，关闭退场期（165ms）继续沿用上次 payload，禁止落入无条件「退出」兜底分支（DESIGN.md 第 99.4 条）。
export function resolveRootConfirmDialogContent(confirmState: ConfirmActionState): {
  readonly className?: string;
  readonly tone: "danger" | "warning" | "info";
  readonly title: string;
  readonly description: ReactNode;
  readonly confirmLabel: string;
} {
  if (!confirmState) {
    return { tone: "info", title: "", description: null, confirmLabel: "" };
  }
  switch (confirmState.kind) {
    case "protocol":
      return {
        className: confirmState.className,
        tone: resolveConfirmDialogTone(confirmState.danger),
        title: confirmState.title,
        description: <span className="whitespace-pre-line [overflow-wrap:anywhere]">{confirmState.body}</span>,
        confirmLabel: confirmState.confirmLabel,
      };
    case "remove-project":
      return {
        tone: "danger",
        title: "移除项目",
        description: (
          <span className="[overflow-wrap:anywhere]">
            移除「{confirmState.project.name || confirmState.project.id}」后，所有设备的项目列表和最近会话都会隐藏该项目及关联会话。不删除磁盘文件或会话历史。
            {confirmState.project.path ? <span className="mt-2 block">{confirmState.project.path}</span> : null}
          </span>
        ),
        confirmLabel: "移除",
      };
    case "delete":
      return {
        tone: "danger",
        title: "删除会话",
        // 用户要求简化删除说明，同时保留目标名称、永久删除原生会话历史、不可恢复与项目文件不受影响等核心边界。（LP-0198 按 6072e9be6 恢复）
        description: `将永久删除「${confirmState.thread.title || "未命名会话"}」及其原生会话历史与草稿，不可恢复；项目文件不受影响。`,
        confirmLabel: "删除会话",
      };
    case "claude-project-trust":
      return {
        tone: "warning",
        title: "信任 Claude 项目目录",
        description: (
          <span className="whitespace-pre-line [overflow-wrap:anywhere]">
            {`实例：${confirmState.instanceLabel}\n目录：${confirmState.trustPath}\n允许 Claude 加载此项目的规则和工具配置。仅确认你信任的项目；确认后继续发送当前消息。`}
          </span>
        ),
        confirmLabel: "信任并继续",
      };
    case "logout":
      return {
        tone: "danger",
        title: "退出",
        description: "将撤销当前浏览器的访问授权；再次进入需要重新输入访问密钥。",
        confirmLabel: "退出",
      };
  }
}
type ModelCatalogState = {
  readonly owner: string;
  readonly list: readonly ComposerModelCapability[];
  readonly defaultModel: string;
  readonly defaultReasoningEffort: string;
  readonly allowUltra: boolean;
  readonly loadedAt: number;
  readonly ready: boolean;
  readonly fastModeAvailability: unknown;
  readonly fastModelAliases: Readonly<Record<string, string>> | null;
  readonly nativeCapabilities: Readonly<Record<string, unknown>> | null;
  readonly error: string;
};
const EMPTY_MODEL_CATALOG: ModelCatalogState = {
  owner: "",
  list: [],
  defaultModel: "",
  defaultReasoningEffort: "",
  allowUltra: true,
  loadedAt: 0,
  ready: false,
  fastModeAvailability: null,
  fastModelAliases: null,
  nativeCapabilities: null,
  error: "",
};

function findModelEntry(list: readonly ComposerModelCapability[], id: string | undefined, backend: ConversationBackend): ComposerModelCapability | undefined {
  if (!id) return undefined;
  const direct = list.find(m => m.id === id || m.model === id);
  if (direct || backend !== "claude") return direct;
  return list.find(m => {
    const rec = m as unknown as Record<string, unknown>;
    return rec.resolvedModel === id || (Array.isArray(rec.equivalentModels) && rec.equivalentModels.includes(id));
  });
}

function modelIdsMatch(left: string | undefined, right: string | undefined, list: readonly ComposerModelCapability[], backend: ConversationBackend): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const matched = findModelEntry(list, left, backend);
  return Boolean(matched && matched === findModelEntry(list, right, backend));
}

function defaultEffortForModel(model: ComposerModelCapability | undefined, allowUltra: boolean, preferred = ""): string {
  const efforts = resolveComposerReasoningEffortOptions(model, { allowUltra }).map(opt => opt.value);
  if (preferred && efforts.includes(preferred)) return preferred;
  if (model?.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort)) return model.defaultReasoningEffort;
  return efforts.includes("medium") ? "medium" : (efforts[0] ?? "");
}

// 按 v0.1.3 基线还原（UIP-0107 / UIP-0108 / new-chat-settings.js:93-138）：
// 新建 Codex 会话经 POST /api/read/newSessionDefaults 同步生效默认模型、思考深度与权限模式，按授权域/实例/项目/目录版本隔离缓存。
/**
 * 按 6072e9be6 恢复（LP-0078 C2-1315）：旧位置 assets/harness/features/composer/new-chat.js。
 * 新建会话切换项目或后端实例时严格保证顺序：先 bumpBinding 推进绑定代次，再 syncReceiptSelection 并清空旧默认设置。
 */
export function runNewChatTargetSwitch(steps: {
  readonly bumpBinding: () => void;
  readonly syncReceiptSelection: () => void;
  readonly clearCreationDefaults: () => void;
  readonly applyTarget: () => void;
}): void {
  steps.bumpBinding();
  steps.syncReceiptSelection();
  steps.clearCreationDefaults();
  steps.applyTarget();
}

/**
 * 按 6072e9be6 恢复（LP-0065 C2-0588 / LP-0078 C2-1318,C2-1320）：旧位置 features/conversation/receipt-context.js & 06-sidebar:5048。
 * 按会话归属分发提示：静默忽略 AbortError，已删除/退役会话丢弃旧错误，后台会话错误暂存待切回补显，仅当前会话立即提示。
 */
export function dispatchThreadScopedNotice(params: {
  readonly targetThreadId: string | null | undefined;
  readonly activeThreadId: string | null | undefined;
  readonly isRetired?: (threadId: string) => boolean;
  readonly error?: unknown;
  readonly message: string;
  readonly isError?: boolean;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly pushDeferred: (threadId: string, message: string) => void;
}): "ignored" | "retired" | "deferred" | "shown" {
  const errObj = params.error as { readonly name?: string } | null | undefined;
  if (errObj?.name === "AbortError") return "ignored";
  const text = params.message.trim();
  if (!text) return "ignored";
  const targetId = typeof params.targetThreadId === "string" ? params.targetThreadId.trim() : "";
  if (targetId && params.isRetired?.(targetId)) return "retired";
  const activeId = typeof params.activeThreadId === "string" ? params.activeThreadId.trim() : "";
  if (targetId && activeId && activeId !== targetId) {
    params.pushDeferred(targetId, text);
    return "deferred";
  }
  params.showNotice(text, params.isError ?? true);
  return "shown";
}

function useCodexCreationDefaults(
  activeKey: string,
  connected: boolean,
  instanceId: string,
  projectId: string | null,
  transport: {
    readonly request: <T = unknown>(
      path: string,
      init?: { readonly method?: "GET" | "POST"; readonly body?: unknown; readonly signal?: AbortSignal },
    ) => Promise<T>;
  },
  showNotice: (message: string, isError?: boolean) => void,
): { readonly defaults: CodexCreationDefaultsSnapshot | null; readonly loadDefaults: (force?: boolean) => Promise<CodexCreationDefaultsSnapshot | null> } {
  const cacheRef = useRef<Map<string, CodexCreationDefaultsSnapshot>>(new Map());
  const [state, setState] = useState<CodexCreationDefaultsSnapshot | null>(null);

  const loadDefaults = useCallback(
    async (force = false): Promise<CodexCreationDefaultsSnapshot | null> => {
      if (!activeKey) return null;
      if (!force) {
        const cached = cacheRef.current.get(activeKey);
        if (cached) {
          setState(cached);
          return cached;
        }
      }
      const res = await transport.request<Record<string, unknown>>("/api/read/newSessionDefaults", {
        method: "POST",
        body: { backend: "codex", instanceId, projectId: projectId ?? "" },
      });
      const parsed = parseCodexCreationDefaults(res, activeKey);
      if (!parsed) throw new Error("Codex 新会话默认设置返回无效，请重新读取");
      cacheRef.current.set(activeKey, parsed);
      setState(parsed);
      return parsed;
    },
    [activeKey, instanceId, projectId, transport],
  );

  useEffect(() => {
    if (!activeKey) {
      setState(null);
      return;
    }
    if (!connected) return;
    const cached = cacheRef.current.get(activeKey);
    if (cached) {
      setState(cached);
      return;
    }
    setState(null);
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let cancelled = false;
    void transport
      .request<Record<string, unknown>>("/api/read/newSessionDefaults", {
        method: "POST",
        body: { backend: "codex", instanceId, projectId: projectId ?? "" },
        signal: controller?.signal,
      })
      .then(res => {
        if (cancelled || controller?.signal.aborted) return;
        const parsed = parseCodexCreationDefaults(res, activeKey);
        if (!parsed) throw new Error("Codex 新会话默认设置返回无效，请重新读取");
        cacheRef.current.set(activeKey, parsed);
        setState(parsed);
      })
      .catch(error => {
        if (cancelled || controller?.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
        // 用户要求：后台自动读取 Codex 新会话默认设置失败时静默保留缓存或回落默认值，不弹强提示。
      });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [activeKey, connected, instanceId, projectId, transport]);

  const defaults = !activeKey ? null : state?.key === activeKey ? state : (cacheRef.current.get(activeKey) ?? null);
  return { defaults, loadDefaults };
}

// ARCH-003 / UI-010 主会话输入区集中式操作门禁与实例启用态解析（LP-0488 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/composer.js:86-173）
// 回归防护（P1-2）：新建会话时 thread 与 selectedId 均为空，须优先按新建态目标实例解析 backend、instanceId 与 instanceEnabled，
// 避免先回落默认 codex:local 导致停用 codex:local 后新建 Claude/Antigravity 会话被误判为实例停用。
export interface MainComposerInstanceCatalogEntry {
  readonly id: string;
  readonly backend?: string;
  readonly enabled?: boolean;
  readonly connected?: boolean;
  readonly ready?: boolean;
  readonly label?: string;
  readonly name?: string;
  readonly connectionMode?: string;
}

export interface ResolvedMainComposerInstanceState {
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly instanceEnabled: boolean;
  readonly instanceDisabled: boolean;
  readonly noInstalledInstances?: boolean;
  readonly creationInstanceReady: boolean;
}

export interface PendingCreatedThreadHandover {
  readonly threadId: string;
  readonly authEpoch?: number;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly fastMode?: boolean;
  /** 用户要求（P0-3）：新建会话切入至首个 /api/read/thread 回包期间的临时权限交接值，防左下角权限按钮闪回默认。 */
  readonly permissionMode?: string;
  readonly transitionTitle?: string;
  readonly projectId?: string | null;
  readonly projectName?: string | null;
  readonly cwd?: string | null;
  readonly wslDistribution?: string | null;
  readonly acceptedAtMs?: number;
  readonly seedTurn?: ThreadTurnRecord | null;
}

export function resolveCurrentCreatedHandover(params: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly pendingCreatedThread: PendingCreatedThreadHandover | null;
  readonly authEpoch: number;
}): PendingCreatedThreadHandover | null {
  const { creating, selectedThreadId, pendingCreatedThread, authEpoch } = params;
  if (creating || !selectedThreadId || pendingCreatedThread?.threadId !== selectedThreadId) {
    return null;
  }
  if (pendingCreatedThread.authEpoch !== undefined && pendingCreatedThread.authEpoch !== authEpoch) {
    return null;
  }
  return pendingCreatedThread;
}

/**
 * 解析新建切入 handover 的初始权限模式（覆盖三端）：
 * 优先采纳 create 回包服务端已确认的具体权限模式（排除纯继承占位 "configured"），
 * 若回包为 "configured" 或缺失，在 Claude 默认配置继承场景优先回退新建页当前已加载的具体展示模式。
 */
export function resolveHandoverInitialPermissionMode(params: {
  readonly backend: ConversationBackend;
  readonly acceptedPermissionMode?: string | null;
  readonly capabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly explicitDraftPermission?: string | null;
  readonly resolvedRememberedPermission?: string | null;
  readonly displayPermissionMode?: string | null;
}): string | undefined {
  const accepted = readNonEmptyString(params.acceptedPermissionMode);
  if (accepted && !(params.backend === "claude" && accepted === "configured")) {
    return accepted;
  }
  const resolvedPayload = resolveCreationPermissionModePayload({
    backend: params.backend,
    capabilities: params.capabilities,
    explicitDraftPermission: params.explicitDraftPermission,
    resolvedRememberedPermission: params.resolvedRememberedPermission,
    displayPermissionMode: params.displayPermissionMode,
  });
  if (params.backend === "claude" && (!resolvedPayload || resolvedPayload === "configured")) {
    const concreteDisplay = readNonEmptyString(params.displayPermissionMode);
    if (concreteDisplay && concreteDisplay !== "configured") {
      return concreteDisplay;
    }
  }
  return resolvedPayload ?? accepted ?? undefined;
}

export function buildPendingCreatedThreadHandover(input: {
  readonly threadId: string;
  readonly authEpoch?: number;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly projectId?: string | null;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly fastMode?: boolean;
  readonly permissionMode?: string;
  readonly submittedDraft: ComposerDraftPayload;
  readonly submittedText?: string;
  readonly projects: readonly { readonly id: string; readonly name?: string; readonly cwd?: string; readonly path?: string }[];
  readonly instances: readonly { readonly id: string; readonly wslDistribution?: string; readonly distribution?: string }[];
  readonly acceptedAtMs?: number;
}): PendingCreatedThreadHandover {
  const now = input.acceptedAtMs ?? Date.now();
  const promptText = input.submittedText ?? input.submittedDraft.text ?? "";
  const transitionTitle = deriveCreatedThreadTransitionTitle(promptText);
  const cleanProjectId = readNonEmptyString(input.projectId) ?? null;
  const matchedProject = cleanProjectId ? input.projects.find(item => item.id === cleanProjectId) : null;
  const projectCwd = readNonEmptyString(matchedProject?.cwd) ?? readNonEmptyString(matchedProject?.path) ?? null;
  const projectName = readNonEmptyString(matchedProject?.name) ?? null;
  const matchedInstance = input.instances.find(item => item.id === input.instanceId);
  const wslDistribution = readNonEmptyString(matchedInstance?.wslDistribution) ?? readNonEmptyString(matchedInstance?.distribution) ?? null;
  const content = buildConfirmedUserContent(input.submittedDraft, promptText);
  const quotes = Array.isArray(input.submittedDraft.quotes) ? input.submittedDraft.quotes : [];
  const seedTurn: ThreadTurnRecord | null =
    content.length > 0 || quotes.length > 0
      ? ({
          id: `seed-created-turn:${input.threadId}`,
          status: "inProgress",
          turnStartedAtMs: now,
          createdHandoverSeed: true,
          items: [
            {
              id: `seed-created-user:${input.threadId}`,
              type: "userMessage",
              remoteConfirmedInput: true,
              content,
              ...(quotes.length > 0 ? { quotes } : {}),
            },
          ],
        } as unknown as ThreadTurnRecord)
      : null;
  return {
    threadId: input.threadId,
    authEpoch: input.authEpoch,
    backend: input.backend,
    instanceId: input.instanceId,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    fastMode: input.fastMode,
    permissionMode: readNonEmptyString(input.permissionMode),
    transitionTitle,
    projectId: cleanProjectId,
    projectName,
    cwd: projectCwd,
    wslDistribution,
    acceptedAtMs: now,
    seedTurn,
  };
}

function mergePendingCreatedSidebarData(
  base: ReturnType<typeof projectSidebarData>,
  handover: PendingCreatedThreadHandover | null,
  running: boolean,
): ReturnType<typeof projectSidebarData> {
  if (!handover) return base;
  const tid = handover.threadId;
  const fallbackTitle = handover.transitionTitle || "新会话";
  const existsInRecent = base.recent.some(item => item.id === tid);
  const existsInPinned = base.pinned.some(item => item.id === tid);
  const existsInGroups = base.groups.some(group => group.threads?.some(item => item.id === tid));
  if (existsInRecent || existsInPinned || existsInGroups) {
    const patchTitle = <T extends { readonly id: string; readonly title?: string }>(entry: T): T =>
      entry.id === tid && !readNonEmptyString(entry.title) ? { ...entry, title: fallbackTitle } : entry;
    return {
      ...base,
      recent: base.recent.map(patchTitle),
      pinned: base.pinned.map(patchTitle),
      groups: base.groups.map(group => (group.threads?.some(item => item.id === tid) ? { ...group, threads: group.threads.map(patchTitle) } : group)),
    };
  }
  const acceptedMs = handover.acceptedAtMs ?? Date.now();
  const syntheticEntry: SidebarThreadEntry = {
    id: tid,
    title: fallbackTitle,
    backend: handover.backend,
    instanceId: handover.instanceId,
    ...(handover.projectId ? { projectId: handover.projectId } : {}),
    ...(handover.projectName ? { projectName: handover.projectName } : {}),
    ...(handover.cwd ? { cwd: handover.cwd } : {}),
    ...(handover.wslDistribution ? { wslDistribution: handover.wslDistribution } : {}),
    status: running ? "inProgress" : "idle",
    updatedAt: Math.floor(acceptedMs / 1000),
    recencyAt: acceptedMs,
  };
  const nextGroups =
    handover.projectId && base.groups.some(group => group.id === handover.projectId)
      ? base.groups.map(group => (group.id === handover.projectId ? { ...group, threads: [syntheticEntry, ...(group.threads ?? [])] } : group))
      : base.groups;
  return {
    ...base,
    recent: [syntheticEntry, ...base.recent],
    groups: nextGroups,
  };
}

export function resolveMainComposerInstanceState(input: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly thread?: Readonly<{ readonly id?: string; readonly backend?: string; readonly instanceId?: string }> | null;
  readonly selectedInstanceId?: string;
  readonly pendingCreatedThread?: Pick<PendingCreatedThreadHandover, "threadId" | "backend" | "instanceId"> | null;
  readonly instances: readonly MainComposerInstanceCatalogEntry[];
  readonly instancesLoaded?: boolean;
  readonly sharedSettings?: Readonly<{ readonly ready?: boolean; readonly scope?: string | null; readonly settings?: unknown }> | null;
  readonly currentScope?: string | null;
  readonly checkInstanceEnabled?: (instanceId: string) => unknown;
}): ResolvedMainComposerInstanceState {
  const allInstances = Array.isArray(input.instances) ? input.instances : [];
  const enabledList = allInstances.filter(item => item.enabled !== false);
  const selectedId = typeof input.selectedInstanceId === "string" ? input.selectedInstanceId.trim() : "";
  const catalogPending = input.instancesLoaded === false && allInstances.length === 0;
  const noInstalledCatalog = input.instancesLoaded === true && allInstances.length === 0;

  const isEnabledFromSharedSettings = (targetId: string): boolean => {
    const snap = input.sharedSettings;
    const scopeMatched = !snap?.scope || !input.currentScope || snap.scope === input.currentScope;
    if (!snap?.ready || !scopeMatched) return true;
    const prefs = extractInstanceDisplayPreferences(snap.settings);
    if (prefs.sessionInstances && typeof prefs.sessionInstances === "object") {
      return prefs.sessionInstances[targetId] === true;
    }
    if (prefs.sessionTypes && typeof prefs.sessionTypes === "object") {
      const targetBackend = inferConversationBackend(undefined, targetId);
      if (targetBackend === "codex") return prefs.sessionTypes.codex !== false;
      return prefs.sessionTypes[targetBackend] === true;
    }
    return true;
  };

  const isKnownEnabled = (targetId: string): boolean => {
    if (!targetId) return enabledList.length > 0 || catalogPending;
    const matched = allInstances.find(item => item.id === targetId);
    if (matched) {
      if (matched.enabled === false) return false;
      if (typeof input.checkInstanceEnabled === "function") {
        return resolveInstanceEnabledFlag(targetId, input.checkInstanceEnabled);
      }
      return true;
    }
    if (typeof input.checkInstanceEnabled === "function") {
      return resolveInstanceEnabledFlag(targetId, input.checkInstanceEnabled);
    }
    // 冷启动 /api/settings/environments 尚未返回（或中止后等待恢复）且实例目录仍为空时，
    // 按 /api/session 带回的共享设置裁决，避免将已启用的历史会话实例误判为“此会话实例尚未启用”。
    if (catalogPending) {
      return isEnabledFromSharedSettings(targetId);
    }
    return enabledList.some(item => item.id === targetId);
  };

  if (input.creating) {
    const exactEnabledMatch = selectedId ? enabledList.find(item => item.id === selectedId) : undefined;
    const exactCatalogMatch = selectedId && enabledList.length === 0 ? allInstances.find(item => item.id === selectedId) : undefined;
    const fallbackEnabled = enabledList.find(item => item.connected !== false && item.ready !== false) ?? enabledList[0];
    const targetEntry = exactEnabledMatch ?? fallbackEnabled ?? exactCatalogMatch ?? allInstances.find(item => item.ready !== false) ?? allInstances[0];
    const backend: ConversationBackend = targetEntry
      ? inferConversationBackend(targetEntry.backend, targetEntry.id)
      : selectedId
        ? inferConversationBackend(undefined, selectedId)
        : "codex";
    const instanceId = targetEntry?.id ?? selectedId;
    const instanceEnabled = instanceId ? isKnownEnabled(instanceId) : enabledList.length > 0 || catalogPending;
    const noInstalled = noInstalledCatalog && !instanceEnabled;
    return {
      backend,
      instanceId,
      instanceEnabled,
      instanceDisabled: !instanceEnabled,
      ...(noInstalled ? { noInstalledInstances: true } : {}),
      creationInstanceReady: Boolean(targetEntry && targetEntry.enabled !== false && targetEntry.connected !== false && targetEntry.ready !== false),
    };
  }

  const tid = typeof input.selectedThreadId === "string" ? input.selectedThreadId.trim() : "";
  const threadInst = readNonEmptyString(input.thread?.instanceId);
  // 用户要求（UI-012）：新建会话发送成功切入正式会话后，在 thread 详情回包前保留原新建所选实例，
  // 避免回退到同后端首个冷实例而触发底部模型区与 Fast 按钮多余加载态；仅严格匹配当前 threadId，防止串用到其他会话。
  const createdHandover = !threadInst && tid && input.pendingCreatedThread && input.pendingCreatedThread.threadId === tid ? input.pendingCreatedThread : null;
  const backend: ConversationBackend = tid ? inferConversationBackend(readNonEmptyString(input.thread?.backend) ?? createdHandover?.backend, tid) : "codex";
  const matchedByBackend =
    enabledList.find(item => inferConversationBackend(item.backend, item.id) === backend) ??
    allInstances.find(item => inferConversationBackend(item.backend, item.id) === backend);
  const instanceId = threadInst ?? readNonEmptyString(createdHandover?.instanceId) ?? matchedByBackend?.id ?? "";
  const instanceEnabled = instanceId ? isKnownEnabled(instanceId) : true;
  return {
    backend,
    instanceId,
    instanceEnabled,
    instanceDisabled: Boolean(instanceId) && !instanceEnabled,
    creationInstanceReady: true,
  };
}

export function evaluateMainComposerGuards(input: Readonly<Record<string, unknown>>) {
  return evaluateComposerGuards(buildComposerGuardSnapshot(input));
}

// 按 6072e9be6 恢复（LP-0540 / LP-0488）：旧位置 assets/harness/features/composer/session-send-controller.js:1517-1689 & composer.js:86-165；
// 统一向 composer.submitMessage 透传发前门禁（含 instanceEnabled/删除锁定/编辑态/排队编辑/Fast与权限保存中/待确认回执/附件读取中/额度受限/在线态）与新建会话预读依赖。
export function buildMainSubmitMessageInput(params: {
  readonly ownerKey: SubmitMessageInput["ownerKey"];
  readonly creating: boolean;
  readonly threadId: string | null;
  readonly projectId?: string;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly instanceEnabled?: boolean;
  readonly capabilities: Readonly<Record<string, boolean | undefined>>;
  readonly confirmClaudeProjectTrust?: SubmitMessageInput["confirmClaudeProjectTrust"];
  readonly draft: SubmitMessageInput["draft"];
  readonly connected: boolean;
  readonly deleting: boolean;
  readonly editingMessage: boolean;
  readonly editingQueued: boolean;
  readonly fastSaving: boolean;
  readonly permissionsSaving?: boolean;
  readonly hasPendingReceipt: boolean;
  readonly attachmentsLoading: boolean;
  readonly quotaLimited: boolean;
  readonly rememberedNewChat?: SubmitMessageInput["rememberedNewChat"];
  readonly loadCodexCreationDefaults?: SubmitMessageInput["loadCodexCreationDefaults"];
  readonly isCreationContextCurrent?: () => boolean;
  readonly configuredSendMode?: "queue" | "steer";
  readonly goalSupported?: boolean;
  readonly goalBlockReason?: string;
  readonly onAccepted?: SubmitMessageInput["onAccepted"];
}): SubmitMessageInput {
  return {
    ownerKey: params.ownerKey,
    creating: params.creating,
    threadId: params.threadId,
    projectId: params.projectId,
    backend: params.backend,
    instanceId: params.instanceId,
    ...(params.instanceEnabled !== undefined ? { instanceEnabled: params.instanceEnabled } : {}),
    requireClaudeProjectTrust: params.creating && params.backend === "claude" && params.capabilities.claudeProjectTrust === true,
    confirmClaudeProjectTrust: params.confirmClaudeProjectTrust,
    draft: params.draft,
    capabilities: params.capabilities,
    connected: params.connected,
    deleting: params.deleting,
    editingMessage: params.editingMessage,
    editingQueued: params.editingQueued,
    fastSaving: params.fastSaving,
    ...(params.permissionsSaving !== undefined ? { permissionsSaving: params.permissionsSaving } : {}),
    hasPendingReceipt: params.hasPendingReceipt,
    attachmentsLoading: params.attachmentsLoading,
    quotaLimited: params.quotaLimited,
    rememberedNewChat: params.rememberedNewChat ?? null,
    ...(params.loadCodexCreationDefaults ? { loadCodexCreationDefaults: params.loadCodexCreationDefaults } : {}),
    ...(params.isCreationContextCurrent ? { isCreationContextCurrent: params.isCreationContextCurrent } : {}),
    ...(params.configuredSendMode ? { configuredSendMode: params.configuredSendMode } : {}),
    ...(params.goalSupported !== undefined ? { goalSupported: params.goalSupported } : {}),
    ...(params.goalBlockReason !== undefined ? { goalBlockReason: params.goalBlockReason } : {}),
    ...(params.onAccepted ? { onAccepted: params.onAccepted } : {}),
  };
}

/**
 * 按 6072e9be6 恢复（LP-0087 C2-0038 / C2-0045）：旧位置 scripts/conversation-pane-parity-composer.test.mjs:139,324；
 * 统一提交返包后的草稿收敛判定：
 * - 切走会话或切换授权（!sameTarget）时，无论旧请求成功、入队还是 400 失败，绝不清空或覆盖当前会话草稿；
 * - 同目标成功/入队时清空草稿；同目标失败时若输入框已被清空则回填原提交草稿，否则保留当前草稿。
 */
export function reconcileSubmitOutcomeDraftUpdate(params: {
  readonly sentTarget: ComposerSendTarget;
  readonly currentTarget: ComposerSendTarget;
  readonly outcome: { readonly status: string; readonly submittedPayload?: Readonly<Record<string, unknown>> };
  readonly currentDraft: ComposerDraftPayload;
  readonly submittedDraft: ComposerDraftPayload;
}): { readonly action: "clear" | "restore" | "keep"; readonly draft: ComposerDraftPayload } {
  const sameTarget = isSameComposerSendTarget(params.sentTarget, params.currentTarget);
  if (!sameTarget) {
    return { action: "keep", draft: params.currentDraft };
  }
  if (params.outcome.status === "completed" || params.outcome.status === "queued") {
    // 按 6072e9be6 恢复（LP-0177 / C2-0657）：旧位置 assets/harness/features/composer/drafts.js:551-607；
    // 回执结案时通过 matchingDraft 核对当前草稿与原始提交快照，发送后用户显式改权限或改文字绝不误清。
    if (params.outcome.submittedPayload) {
      if (
        !matchingDraft(
          params.currentDraft as unknown as Record<string, unknown>,
          params.outcome.submittedPayload,
          params.submittedDraft as unknown as Record<string, unknown>,
        )
      ) {
        return { action: "keep", draft: params.currentDraft };
      }
    }
    return { action: "clear", draft: EMPTY_COMPOSER_DRAFT };
  }
  if (params.outcome.status === "failed" && isComposerDraftEmpty(params.currentDraft) && !isComposerDraftEmpty(params.submittedDraft)) {
    return { action: "restore", draft: params.submittedDraft };
  }
  return { action: "keep", draft: params.currentDraft };
}

// 按 6072e9be6 恢复（LP-0213）：旧位置 scripts/harness-ui-state/13-context-menu-live-store.case.mjs:2676 & composerCatalogController.ts:564；
// 通过 composer.catalog.antigravityCommandSupported 按当前会话/项目工作区隔离判定 AGY 原生目标能力，避免静态兜底丢弃 skillRecord。
export function resolveMainAntigravityGoalSupported(params: {
  readonly backend: ConversationBackend;
  readonly catalog: Pick<ComposerCatalogController, "antigravityCommandSupported">;
  readonly creating: boolean;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly instanceId: string;
  readonly cwd?: string | null;
  readonly thread?: Readonly<Record<string, unknown>> | null;
}): boolean {
  if (params.backend !== "antigravity") return true;
  return Boolean(
    params.catalog.antigravityCommandSupported("goal", {
      creating: params.creating,
      threadId: params.creating ? null : (params.threadId ?? null),
      projectId: params.creating ? (params.projectId ?? null) : null,
      instanceId: params.instanceId,
      cwd: params.cwd ?? undefined,
      thread: params.creating
        ? null
        : ((params.thread ?? null) as {
            readonly id?: string;
            readonly ephemeral?: boolean;
            readonly cwd?: string;
            readonly nativeCapabilities?: Readonly<Record<string, unknown>> | null;
          } | null),
    }),
  );
}

// 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/features/session/thread-display.js & 08-reconnect-side-drafts.case.mjs:5390-6021；
// 会话网络尚未返回或详情省略 goal/queuedMessages 字段时回退读取持久化展示缓存，且来自展示缓存时标记只读不伪装实时会话。
export function resolveMainThreadDisplayFallback(params: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly threadRec: Readonly<Record<string, unknown>> | null | undefined;
  readonly liveQueueMessages: readonly Record<string, unknown>[];
  readonly hasLiveThread: boolean;
}): {
  readonly goal: unknown;
  readonly queuedMessages: readonly Record<string, unknown>[];
  readonly fromDisplayCache: boolean;
} {
  if (params.creating || !params.selectedThreadId) {
    return { goal: null, queuedMessages: [], fromDisplayCache: false };
  }
  const cached = threadDisplays.get(threadDisplayKey(params.selectedThreadId)) as
    | { readonly goal?: unknown; readonly queuedMessages?: readonly Record<string, unknown>[] }
    | null
    | undefined;
  const cachedQueue = Array.isArray(cached?.queuedMessages) ? cached.queuedMessages : [];
  if (params.hasLiveThread && params.threadRec) {
    const hasGoalField = Object.hasOwn(params.threadRec, "goal");
    const hasQueueField = params.liveQueueMessages.length > 0 || Object.hasOwn(params.threadRec, "queuedMessages");
    return {
      goal: hasGoalField ? (params.threadRec.goal ?? null) : (cached?.goal ?? null),
      queuedMessages: hasQueueField ? params.liveQueueMessages : cachedQueue,
      fromDisplayCache: false,
    };
  }
  const cachedGoal = cached?.goal ?? null;
  return {
    goal: cachedGoal,
    queuedMessages: cachedQueue,
    fromDisplayCache: Boolean(cachedGoal || cachedQueue.length > 0),
  };
}

// 用户要求（OPT-001）：新建会话与切换实例首帧优先同步命中内存热缓存，0ms 展示模型名且不闪现空态。（LP-0257 按 6072e9be6 恢复）
export function resolveActiveModelCatalogState(params: {
  readonly catalog: ModelCatalogState;
  readonly catalogOwner: string;
  readonly scope: string | null;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly composerCatalog: Pick<ComposerCatalogController, "peekCachedModels">;
}): ModelCatalogState {
  if (params.catalog.owner === params.catalogOwner) return params.catalog;
  if (params.scope && params.instanceId) {
    const hot = params.composerCatalog.peekCachedModels(params.instanceId, params.backend, { notifyHydrated: true });
    if (hot) {
      return {
        owner: params.catalogOwner,
        list: hot.models,
        defaultModel: hot.defaultModel,
        defaultReasoningEffort: hot.defaultReasoningEffort,
        allowUltra: hot.ultraReasoningEnabled,
        loadedAt: hot.loadedAt,
        ready: true,
        fastModeAvailability: hot.fastModeAvailability ?? null,
        fastModelAliases: hot.fastModelAliases ?? null,
        nativeCapabilities: (hot.nativeCapabilities as Readonly<Record<string, unknown>> | null | undefined) ?? null,
        error: "",
      };
    }
  }
  return EMPTY_MODEL_CATALOG;
}

// 按 6072e9be6 恢复（LP-0096）：旧位置 assets/harness/features/composer/models.js:350-370 & scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:6146；
// 普通目录加载失败时若当前实例已有已确认模型目录，保留最后已确认的模型与 Fast 能力（ready/list/fastModeAvailability），仅记录错误信息。
export function applyModelCatalogLoadError(prev: ModelCatalogState, catalogOwner: string, message: string): ModelCatalogState {
  if (prev.owner === catalogOwner && prev.loadedAt > 0 && prev.list.length > 0) {
    return { ...prev, error: message };
  }
  return { ...(prev.owner === catalogOwner ? prev : { ...EMPTY_MODEL_CATALOG, owner: catalogOwner }), ready: false, error: message };
}

// 按 6072e9be6 恢复（LP-0096）：旧位置 assets/harness/features/session/related.js:1223-1226；
// 创建时冻结当前模型和深度，包括下拉菜单已选但尚未发送的值；不写回主会话或新建会话默认值。
export function resolveSideCreationModelSettings(params: { readonly selectedModelId?: string | null; readonly selectedEffort?: string | null }): {
  readonly model?: string;
  readonly reasoningEffort?: string | null;
} {
  const model = typeof params.selectedModelId === "string" ? params.selectedModelId.trim() : "";
  if (!model) return {};
  const effort = typeof params.selectedEffort === "string" ? params.selectedEffort.trim() : "";
  return { model, reasoningEffort: effort || null };
}

// 用户要求压缩与发送消息、/goal 一样触发所选模型切换：菜单里选的模型和思考深度只是本地选择，
// 不随压缩请求带上就不会切到 CLI，压缩会沿用旧模型而界面仍显示新选择。
// Claude 与 Antigravity 均支持服务端压缩前先应用所选模型/思考深度（分别对应 claude_controls.rs 与 antigravity/mod.rs::start_compaction），
// 仅在选择与会话当前设置不同时带上（同值切换是空操作，不应因模型目录暂不可用而阻断压缩）；
// 切换了模型时思考深度一并带上，避免服务端按“换模型即清空深度”处理而与界面显示不一致。（LP-0269 按 6072e9be6 恢复）
export function resolveCompactionModelChoice(params: {
  readonly backend: ConversationBackend;
  readonly threadModel?: string | null;
  readonly threadReasoningEffort?: string | null;
  readonly selectedModel?: string | null;
  readonly selectedEffort?: string | null;
  readonly models?: readonly ComposerModelCapability[];
}): { readonly model?: string; readonly reasoningEffort?: string } | null {
  if (params.backend !== "claude" && params.backend !== "antigravity") return null;
  const selModel = typeof params.selectedModel === "string" ? params.selectedModel.trim() : "";
  const selEffort = typeof params.selectedEffort === "string" ? params.selectedEffort.trim() : "";
  const model = selModel && !modelIdsMatch(selModel, params.threadModel ?? undefined, params.models ?? [], params.backend) ? selModel : "";
  const reasoningEffort = selEffort && (model || selEffort !== (params.threadReasoningEffort || "")) ? selEffort : "";
  if (!model && !reasoningEffort) return null;
  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

// 按 6072e9be6 恢复（LP-0269）：旧位置 assets/harness/features/composer/session-send-controller.js:1350-1372；
// 压缩受理后按 modelChoiceVersion 安全清除本地模型/深度覆盖；Antigravity 空闲受理时同步 thread.model 与深度，入队（queued）不提前改写活跃轮模型。
export function applyAcceptedCompactionChoice(params: {
  readonly backend: ConversationBackend;
  readonly threadId: string;
  readonly currentThreadId: string | null | undefined;
  readonly choice: { readonly model?: string; readonly reasoningEffort?: string } | null;
  readonly choiceModel: string;
  readonly choiceEffort: string;
  readonly choiceVersion: number;
  readonly currentChoiceVersion: number;
  readonly currentSelectedModel: string;
  readonly currentSelectedEffort: string;
  readonly currentThread: Readonly<{ readonly id?: string; readonly model?: string; readonly reasoningEffort?: string }> | null | undefined;
  readonly receipt: Readonly<{ readonly result?: Readonly<Record<string, unknown>> }> | null | undefined;
  readonly patchThread: (threadId: string, patch: { readonly model?: string; readonly reasoningEffort?: string }) => void;
  readonly clearChoice: (opts: { readonly clearModel: boolean; readonly clearEffort: boolean }) => void;
}): void {
  if (params.currentThreadId !== params.threadId || params.currentChoiceVersion !== params.choiceVersion) return;
  if (!params.choice) return;
  const result = params.receipt?.result;
  if (result?.deliveryState !== "queued" && params.backend === "antigravity" && params.currentThread?.id === params.threadId) {
    const nextModel = typeof result?.model === "string" && result.model ? result.model : params.choice.model || params.currentThread.model;
    const nextEffort =
      typeof result?.reasoningEffort === "string" ? result.reasoningEffort : params.choice.reasoningEffort || params.currentThread.reasoningEffort;
    params.patchThread(params.threadId, {
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
    });
  }
  const clearModel = Boolean(params.choiceModel && params.currentSelectedModel === params.choiceModel);
  const clearEffort = Boolean(params.choiceEffort && params.currentSelectedEffort === params.choiceEffort);
  if (clearModel || clearEffort) {
    params.clearChoice({ clearModel, clearEffort });
  }
}

// 阶段 2-3：模型目录按实例维度归属，同实例会话切换命中热缓存且快照内容一致时保持原对象引用，避免整页重算。
function mergeModelCatalogSnapshot(
  prev: ModelCatalogState,
  catalogOwner: string,
  snap: Awaited<ReturnType<ComposerController["loadModels"]>>,
): ModelCatalogState {
  const nextFastAvail = snap.fastModeAvailability ?? null;
  const nextFastAliases = snap.fastModelAliases ?? null;
  const nextNativeCaps = (snap.nativeCapabilities as Readonly<Record<string, unknown>> | null | undefined) ?? null;
  if (
    prev.owner === catalogOwner &&
    prev.ready === true &&
    prev.error === "" &&
    prev.list === snap.models &&
    prev.defaultModel === snap.defaultModel &&
    prev.defaultReasoningEffort === snap.defaultReasoningEffort &&
    prev.allowUltra === snap.ultraReasoningEnabled &&
    prev.loadedAt === snap.loadedAt &&
    prev.fastModeAvailability === nextFastAvail &&
    prev.fastModelAliases === nextFastAliases &&
    prev.nativeCapabilities === nextNativeCaps
  ) {
    return prev;
  }
  return {
    owner: catalogOwner,
    list: snap.models,
    defaultModel: snap.defaultModel,
    defaultReasoningEffort: snap.defaultReasoningEffort,
    allowUltra: snap.ultraReasoningEnabled,
    loadedAt: snap.loadedAt,
    ready: true,
    fastModeAvailability: nextFastAvail,
    fastModelAliases: nextFastAliases,
    nativeCapabilities: nextNativeCaps,
    error: "",
  };
}

// 按 v0.1.3 基线还原（UIP-0108 / UIP-0109 / model-choice.js:13-52）：
// 合并模型目录加载、Fast 目录就绪元信息、共享 settings.newChat 记忆与 Codex /api/read/newSessionDefaults 默认值解析（桌面与手机共用）。
function useComposerModels(params: {
  readonly composer: ComposerController;
  readonly scope: string | null;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly creating: boolean;
  readonly threadId: string | undefined;
  readonly threadModel: string | undefined;
  readonly threadEffort: string | undefined;
  readonly rememberedNewChat: RememberedNewChatChoice;
  readonly codexCreationDefaults: CodexCreationDefaultsSnapshot | null;
  readonly codexSessionDefaultsEnabled: boolean;
  readonly creationResetToken: number;
  readonly onCatalogInvalidated: () => void;
}) {
  const {
    composer,
    scope,
    backend,
    instanceId,
    creating,
    threadId,
    threadModel,
    threadEffort,
    rememberedNewChat,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creationResetToken,
    onCatalogInvalidated,
  } = params;
  // 阶段 2-3：模型目录按实例维度归属，同实例会话切换命中热缓存且快照内容一致时不触发整页 setCatalog 重算。
  const catalogOwner = JSON.stringify([scope, backend, instanceId]);
  const choiceOwner = creating
    ? JSON.stringify([scope, "new", instanceId, creationResetToken])
    : JSON.stringify([scope, "thread", instanceId, threadId ?? "", threadModel ?? ""]);
  const [catalog, setCatalog] = useState<ModelCatalogState>(EMPTY_MODEL_CATALOG);
  const [manualChoice, setManualChoice] = useState<{ readonly owner: string; readonly selectedId: string; readonly effort: string; readonly version: number }>({
    owner: "",
    selectedId: "",
    effort: "",
    version: 0,
  });
  const manualChoiceRef = useRef(manualChoice);
  manualChoiceRef.current = manualChoice;

  useEffect(() => {
    if (!scope || !instanceId) return;
    let generation = 0;
    let disposed = false;
    const commitSnapshot = (snap: Awaited<ReturnType<ComposerController["loadModels"]>>) => {
      if (disposed) return;
      setCatalog(prev => mergeModelCatalogSnapshot(prev, catalogOwner, snap));
      // 按 6072e9be6 恢复（LP-0237）：旧位置 assets/harness/features/composer/models.js:168 & capabilities.js:274-305；
      // 模型目录返回 Antigravity 实例级 nativeCapabilities.fork / forkHistory 时，按实例隔离同步到当前主会话。
      if (backend === "antigravity" && threadId && snap.nativeCapabilities && typeof snap.nativeCapabilities === "object") {
        const nc = snap.nativeCapabilities as Record<string, unknown>;
        const currentThread = workspaceStores.threadLive.getState().byThreadId[threadId]?.thread as Record<string, unknown> | null | undefined;
        const patch = computeAntigravityForkCapabilityPatch(
          currentThread,
          instanceId,
          typeof nc.fork === "boolean" ? nc.fork : undefined,
          typeof nc.forkHistory === "boolean" ? nc.forkHistory : undefined,
        );
        if (patch) {
          workspaceStores.threadLive.getState().ingestThreadMeta(threadId, patch);
        }
      }
    };
    const load = (hard: boolean) => {
      const request = ++generation;
      if (hard)
        setCatalog(prev => ({
          ...prev,
          owner: catalogOwner,
          list: [],
          allowUltra: false,
          loadedAt: 0,
          ready: false,
          fastModeAvailability: null,
          fastModelAliases: null,
          nativeCapabilities: null,
          error: "",
        }));
      const applySnapshot = (snap: Awaited<ReturnType<ComposerController["loadModels"]>>) => {
        if (request !== generation) return;
        commitSnapshot(snap);
      };
      const handleLoadError = (error: unknown) => {
        if (request !== generation) return;
        const message = error instanceof Error ? error.message : "读取模型目录失败";
        setCatalog(prev => applyModelCatalogLoadError(prev, catalogOwner, message));
      };
      if (!hard) {
        // 按 6072e9be6 恢复（LP-0257）：旧位置 scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:3666；
        // 优先经 syncBackendModels 同步命中内存热缓存并在未命中时同步登记在途占位，避免首帧闪现“模型信息暂不可用”。
        const synced = composer.catalog.syncBackendModels({ backend, instanceId, threadId, creating });
        if (synced.snapshot) {
          applySnapshot(synced.snapshot);
          return;
        }
        if (synced.promise) {
          void synced.promise.then(applySnapshot).catch(handleLoadError);
          return;
        }
      }
      void composer.loadModels({ backend, instanceId, threadId }).then(applySnapshot).catch(handleLoadError);
    };
    const unsubscribe = composer.subscribeModelCatalog((id, hard) => {
      if (!id || id === instanceId) {
        onCatalogInvalidated();
        load(hard);
      }
    });
    // 按 6072e9be6 恢复（LP-0085 C2-0016/C2-0017）：旧位置 assets/harness/features/composer/models.js:206-215,379-382；
    // 订阅磁盘水合与超 55 分钟软陈旧后台静默刷新完成事件，确保新目录到达后实时同步至当前实例输入区。
    const unsubscribeHydrated = composer.catalog.subscribeModelHydrated(event => {
      if (event.instanceId === instanceId && event.backend === backend) {
        commitSnapshot(event.snapshot);
      }
    });
    load(false);
    return () => {
      disposed = true;
      generation++;
      unsubscribe();
      unsubscribeHydrated();
    };
  }, [backend, catalogOwner, composer, creating, instanceId, onCatalogInvalidated, scope, threadId]);

  // 按 6072e9be6 恢复（LP-0257）：旧位置 assets/harness/features/composer/model-catalog.js:96-105；
  // 切换实例首帧同步查询 composer.catalog.peekCachedModels，命中热缓存 0ms 展示模型名，绝不先回退 EMPTY_MODEL_CATALOG。
  const activeCatalog = resolveActiveModelCatalogState({
    catalog,
    catalogOwner,
    scope,
    backend,
    instanceId,
    composerCatalog: composer.catalog,
  });
  const activeManual = manualChoice.owner === choiceOwner ? manualChoice : null;

  const resolved = useMemo(() => {
    const { list, allowUltra } = activeCatalog;
    const visible = (id: string | undefined) => {
      const hit = findModelEntry(list, id, backend);
      return hit && !hit.hidden ? hit : undefined;
    };
    if (!creating) {
      // API 保存只替换可选目录。已有会话即使正在使用隐藏或刚移除的模型，也不能被切到第一项。
      const selected = activeManual?.selectedId || threadModel;
      const current = findModelEntry(list, selected, backend);
      const first = visible(activeCatalog.defaultModel) ?? list.find(m => !m.hidden);
      return {
        selectedId: threadId && selected ? (current?.id ?? selected) : current && !current.hidden ? current.id : (first?.id ?? ""),
        effort: activeManual?.effort || threadEffort || activeCatalog.defaultReasoningEffort || "",
      };
    }

    const rememberedModel = visible(rememberedNewChat.model);
    const defaultsModel = backend === "codex" ? visible(codexCreationDefaults?.model) : undefined;
    const selectedId =
      visible(activeManual?.selectedId)?.id ??
      (list.length === 0 ? activeManual?.selectedId : undefined) ??
      rememberedModel?.id ??
      (list.length === 0 ? rememberedNewChat.model : undefined) ??
      defaultsModel?.id ??
      (backend === "codex" && list.length === 0 ? codexCreationDefaults?.model : undefined) ??
      visible(activeCatalog.defaultModel)?.id ??
      list.find(m => !m.hidden)?.id ??
      "";
    const activeModel = findModelEntry(list, selectedId, backend);
    const efforts = activeModel ? resolveComposerReasoningEffortOptions(activeModel, { allowUltra }).map(opt => opt.value) : [];
    const okEffort = (value: string | undefined): value is string => Boolean(value && (efforts.length === 0 || efforts.includes(value)));
    let effort = "";
    if (okEffort(activeManual?.effort)) {
      effort = activeManual!.effort;
    } else if (okEffort(rememberedNewChat.reasoningEffort) && modelIdsMatch(selectedId, rememberedNewChat.model, list, backend)) {
      // 用户要求深度和模型成对记忆；旧模型失效、能力变化或切换模型后不能套用另一模型的等级。
      effort = rememberedNewChat.reasoningEffort;
    } else if (backend === "claude" || backend === "antigravity") {
      effort = okEffort(activeCatalog.defaultReasoningEffort) ? activeCatalog.defaultReasoningEffort : defaultEffortForModel(activeModel, allowUltra);
    } else if (codexCreationDefaults && modelIdsMatch(selectedId, codexCreationDefaults.model, list, backend)) {
      effort = okEffort(codexCreationDefaults.reasoningEffort) ? codexCreationDefaults.reasoningEffort : defaultEffortForModel(activeModel, allowUltra);
    } else if (codexSessionDefaultsEnabled) {
      effort = codexCreationDefaults || rememberedModel ? defaultEffortForModel(activeModel, allowUltra) : "";
    } else {
      effort =
        okEffort(activeCatalog.defaultReasoningEffort) && modelIdsMatch(selectedId, activeCatalog.defaultModel, list, backend)
          ? activeCatalog.defaultReasoningEffort
          : defaultEffortForModel(activeModel, allowUltra);
    }
    return { selectedId, effort };
  }, [
    activeCatalog,
    activeManual,
    backend,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creating,
    rememberedNewChat,
    threadEffort,
    threadId,
    threadModel,
  ]);

  const latestSelectedIdRef = useRef(resolved.selectedId);
  latestSelectedIdRef.current = resolved.selectedId;

  const catalogMeta = useMemo<ComposerModelCatalogMeta>(
    () => ({
      models: activeCatalog.list,
      loadedAt: activeCatalog.loadedAt,
      ready: activeCatalog.ready,
      fastModeAvailability: activeCatalog.fastModeAvailability,
      fastModelAliases: activeCatalog.fastModelAliases,
      error: activeCatalog.error,
    }),
    [activeCatalog],
  );
  const selectModel = useCallback(
    (nextModelId: string) => {
      const nextEffort = defaultEffortForModel(findModelEntry(activeCatalog.list, nextModelId, backend), activeCatalog.allowUltra, resolved.effort);
      latestSelectedIdRef.current = nextModelId;
      setManualChoice(prev => ({ owner: choiceOwner, selectedId: nextModelId, effort: nextEffort, version: prev.version + 1 }));
      return { modelId: nextModelId, effort: nextEffort };
    },
    [activeCatalog.allowUltra, activeCatalog.list, backend, choiceOwner, resolved.effort],
  );
  const selectEffort = useCallback(
    (nextEffort: string) => {
      const currentModelId = latestSelectedIdRef.current || resolved.selectedId;
      setManualChoice(prev => ({
        owner: choiceOwner,
        selectedId: prev.owner === choiceOwner && prev.selectedId ? prev.selectedId : currentModelId,
        effort: nextEffort,
        version: prev.version + 1,
      }));
      return { modelId: currentModelId, effort: nextEffort };
    },
    [choiceOwner, resolved.selectedId],
  );
  const clearManualChoice = useCallback(
    (opts: { readonly expectedOwner: string; readonly expectedVersion: number; readonly clearModel: boolean; readonly clearEffort: boolean }) => {
      setManualChoice(prev => {
        if (prev.owner !== opts.expectedOwner || prev.version !== opts.expectedVersion) return prev;
        return {
          ...prev,
          selectedId: opts.clearModel ? "" : prev.selectedId,
          effort: opts.clearEffort ? "" : prev.effort,
        };
      });
    },
    [],
  );
  const readManualChoiceSnapshot = useCallback(() => manualChoiceRef.current, []);

  return {
    list: activeCatalog.list,
    selectedId: resolved.selectedId,
    effort: resolved.effort,
    choiceOwner,
    manualSelectedId: activeManual?.selectedId ?? "",
    manualEffort: activeManual?.effort ?? "",
    choiceVersion: activeManual?.version ?? manualChoice.version,
    allowUltra: activeCatalog.allowUltra,
    nativeCapabilities: activeCatalog.nativeCapabilities,
    catalogMeta,
    selectModel,
    selectEffort,
    clearManualChoice,
    readManualChoiceSnapshot,
  };
}
export { resolveSideSessionMenuOwnerThreadId, resolveThreadCompactionControlState };

// 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:31-60, page-lifecycle.js:577-595）：
// 同步地址栏 #thread=<id> 并在浏览器前进/后退时切换对应会话或新建页；手机端阅读器返回栈保留当前 #thread=<id> 不误触发切换。
function useThreadHashHistorySync(params: {
  readonly active: boolean;
  readonly authScope: string;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly activeTargetRef?: { readonly current: { readonly creating: boolean; readonly threadId: string | null } };
  readonly getLiveSelectedThreadId?: () => string | null;
  readonly onSwitchSessionView: (opts: {
    readonly thread?: SidebarThreadEntry;
    readonly projectId?: string | null;
    readonly replaceHistory?: boolean;
  }) => Promise<void>;
}) {
  const { active, authScope, creating, selectedThreadId, selectedProjectId, activeTargetRef, getLiveSelectedThreadId, onSwitchSessionView } = params;
  const prevSelectedThreadIdRef = useRef<string | null>(selectedThreadId);
  const prevAuthScopeRef = useRef<string>(authScope);

  useEffect(() => {
    const prevId = prevSelectedThreadIdRef.current;
    const prevScope = prevAuthScopeRef.current;
    prevSelectedThreadIdRef.current = selectedThreadId;
    prevAuthScopeRef.current = authScope;
    if (!active || !authScope) return;
    if (!creating && selectedThreadId) {
      syncThreadHash(selectedThreadId, { replace: true });
      // 对齐基线 6072e9be6（selection.js:523）：主会话选中状态提交后立即持久化 ("view", "last")，避免刚切完会话就关闭程序时丢失；
      // 刚从持久化 ("view", "last") 恢复的会话跳过本次覆写，保留退出前的 scrollTop/anchor 供离线退避读取与未滚动重开。
      if (!consumeRestoredReadingPositionThread(selectedThreadId)) {
        rememberReadingPosition();
      }
    } else if (prevScope === authScope && prevId && !selectedThreadId) {
      consumeRestoredReadingPositionThread("");
      syncNewChatHash({ replace: true });
      // 对齐基线 6072e9be6（selection.js:210,612）：仅同一授权域内显式回到新建会话时写入 threadId: null，登出/换授权重置绝不误清空原记录。
      rememberReadingPosition(null, { allowClear: true });
    }
  }, [active, authScope, creating, selectedThreadId]);

  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const handlePopState = () => {
      const hashThread = new URLSearchParams(window.location.hash.slice(1)).get("thread")?.trim() || null;
      if (hashThread) {
        const liveSelectedId = getLiveSelectedThreadId?.() ?? selectedThreadId;
        const inFlightTarget = activeTargetRef?.current;
        if (
          !creating &&
          (hashThread === selectedThreadId ||
            hashThread === liveSelectedId ||
            Boolean(inFlightTarget && !inFlightTarget.creating && inFlightTarget.threadId === hashThread))
        ) {
          return;
        }
        const liveSidebar = useSessionStore.getState().sidebar;
        const known =
          liveSidebar?.threads?.find(item => item.id === hashThread) ??
          liveSidebar?.pinned?.find(item => item.id === hashThread) ??
          liveSidebar?.projects?.flatMap(p => p.threads ?? []).find(item => item.id === hashThread);
        void onSwitchSessionView({
          thread: {
            id: hashThread,
            title: known?.title || "会话",
            backend: known?.backend,
            instanceId: known?.instanceId,
          },
          replaceHistory: true,
        });
      } else if (!creating && selectedThreadId) {
        void onSwitchSessionView({ projectId: selectedProjectId, replaceHistory: true });
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [active, activeTargetRef, creating, getLiveSelectedThreadId, onSwitchSessionView, selectedProjectId, selectedThreadId]);
}

type InlineOpState = {
  editId: string | null;
  editTurnId: string | null;
  editThreadId: string | null;
  editHistoryHead: string | null;
  editOriginalText: string;
  editOriginalQuotes: readonly TopQuoteCard[];
  editBusy: boolean;
  editError: string | null;
  editProgressStage: string;
  editOnboarding: MessageEditOnboardingState | null;
  retryId: string | null;
};

const IDLE_INLINE_EDIT_FIELDS: Omit<InlineOpState, "retryId"> = {
  editId: null,
  editTurnId: null,
  editThreadId: null,
  editHistoryHead: null,
  editOriginalText: "",
  editOriginalQuotes: [],
  editBusy: false,
  editError: null,
  editProgressStage: "",
  editOnboarding: null,
};

/**
 * 按 6072e9be6 恢复（LP-0023 / LP-0684）：手机整页关联/侧边会话退回父会话时，优先读取 threadRec 关系字段，
 * 缺失时回落 relatedSessionView.openedFromThreadId / parentThreadId，防止原生关闭事件后滞留已关闭侧边页。
 */
export function resolveReturnParentThreadId(
  threadRec: Readonly<Record<string, unknown>> | null | undefined,
  relatedView: { readonly openedFromThreadId?: string | null; readonly parentThreadId?: string | null } | null | undefined,
): string | null {
  return (
    readNonEmptyString(threadRec?.openedFromThreadId) ??
    readNonEmptyString(threadRec?.parentThreadId) ??
    readNonEmptyString(relatedView?.openedFromThreadId) ??
    readNonEmptyString(relatedView?.parentThreadId) ??
    null
  );
}

const OWNER = MAIN_RECEIPT_OWNER_KEY;

/**
 * 按 6072e9be6 恢复（LP-0386 / LP-0449）：旧位置 assets/harness/features/goal/status.js:716-749,883-907
 * 综合目标编辑待核对记录（goalEditPendingFor）与目标创建恢复记录（goalComposerRecoveries），构造 GoalBannerCard 恢复行配置。
 */
export function buildActiveGoalRecoveryNotice({
  pendingRecord,
  composerRecovery,
  currentDeviceId,
  online,
  hasReceiptRequest,
}: {
  readonly pendingRecord: GoalEditPendingRecord | null;
  readonly composerRecovery: { readonly id?: string; readonly deviceId?: string; readonly state?: string; readonly reason?: string } | null;
  readonly currentDeviceId: string;
  readonly online: boolean;
  readonly hasReceiptRequest: boolean;
}): GoalRecoveryNotice | null {
  const record = pendingRecord ?? composerRecovery;
  if (!record) return null;
  const unavailable = Boolean(record.deviceId && currentDeviceId && record.deviceId !== currentDeviceId);
  const feedbackReady = pendingFeedbackReady(record);
  if (!unavailable && !feedbackReady) return null;
  const customReason = !pendingRecord && typeof composerRecovery?.reason === "string" && composerRecovery.reason.trim() ? composerRecovery.reason.trim() : "";
  // 按 6072e9be6 恢复（LP-0606 / LP-0386）：编辑目标待确认（pendingRecord）在无活跃目标恢复行展示「核对」（aria-label="核对目标操作回执"），
  // 创建目标待确认（composerRecovery）沿用「查回执」并保持重新读取与已人工确认入口。
  const isEditPending = Boolean(pendingRecord && !composerRecovery);
  return {
    text: unavailable ? "目标操作回执属于旧设备授权，已锁定重复提交。" : customReason || "正在确认目标操作结果。",
    canCheckReceipt: !unavailable && feedbackReady && online && !hasReceiptRequest,
    ...(isEditPending ? { checkReceiptLabel: "核对", checkReceiptAriaLabel: "核对目标操作回执" } : {}),
    canReload: online,
    canUnlock: unavailable || feedbackReady,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0564）：旧位置 assets/harness/features/conversation/history-view.js:1013-1033
 * 仅在完整 turns 与可见条目中均确认缺失且并非本地编辑提交在途时才自动退出行内编辑；
 * 虚拟滚动离屏卸载（仍存于 fullTurns）绝不误中断编辑。
 */
export function shouldAbortMissingInlineEdit({
  editingMessageId,
  editingTurnId,
  editingThreadId,
  selectedThreadId,
  editBusy,
  hasInFlightEditPending,
  historyInitialized,
  fullTurns,
  transcriptItems,
}: {
  readonly editingMessageId: string | null | undefined;
  readonly editingTurnId?: string | null;
  readonly editingThreadId: string | null | undefined;
  readonly selectedThreadId: string | null | undefined;
  readonly editBusy: boolean;
  readonly hasInFlightEditPending: boolean;
  readonly historyInitialized: boolean;
  readonly fullTurns: readonly { readonly id?: string; readonly items?: readonly { readonly id?: string }[] }[];
  readonly transcriptItems: readonly { readonly id?: string }[];
}): boolean {
  if (!editingMessageId || !editingThreadId || editBusy || hasInFlightEditPending) return false;
  if (editingThreadId !== selectedThreadId || !historyInitialized) return false;
  const stillInFullTurns = fullTurns.some(turn => {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    if (items.some(item => item?.id === editingMessageId)) return true;
    return Boolean(editingTurnId && turn?.id === editingTurnId && items.some(item => item?.id === editingMessageId));
  });
  if (stillInFullTurns) return false;
  if (transcriptItems.some(item => item?.id === editingMessageId)) return false;
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0561）：旧位置 assets/harness/features/conversation/history-view.js:398-413
 * 从当前线程或侧栏摘要提取有效分支来源元数据（排除自引用）。
 */
export function resolveForkSourceInfo(
  threadRec: Readonly<Record<string, unknown>> | undefined,
  summary: Readonly<Record<string, unknown>> | null | undefined,
  selectedThreadId: string | null | undefined,
): ForkSourceInfo | null {
  if (!selectedThreadId) return null;
  const raw = (threadRec?.forkedFrom ?? summary?.forkedFrom) as { readonly threadId?: unknown; readonly title?: unknown } | null | undefined;
  if (!raw || typeof raw !== "object") return null;
  const originId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  if (!originId || originId === selectedThreadId) return null;
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : null;
  return { threadId: originId, title };
}

/**
 * 纯函数：判断登录后冷启动常驻遮罩是否可以淡出显现会话正文。
 * - 确认无上次会话时直接退出显现欢迎页；
 * - 命中上次会话或初始 URL thread 时，等到正文或明确错误/离线落地后才退出，防止先闪现新建会话欢迎页。
 */
export function shouldSettleColdStartOverlay(params: {
  readonly bootRestoreState: ColdStartBootRestoreState;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly transcriptLength: number;
  readonly threadSliceId: string | null;
  readonly threadSliceSyncState: string | null;
  readonly threadSliceTranscriptChecking: boolean;
  readonly loadingThreadId: string | null;
  readonly threadLoadErrorThreadId: string | null;
  readonly missingThreadId: string | null;
  readonly historyError: string | null;
  readonly isOffline: boolean;
  readonly instancesSettled?: boolean;
}): boolean {
  const { bootRestoreState } = params;
  // 冷启动确认无上次会话时仍须等待首次实例目录探测落地（离线/失败立即放行），
  // 避免遮罩提前淡出后欢迎页主标题与顶栏创建说明从默认 Codex 跳变至 Claude/Antigravity 或 WSL。
  if (bootRestoreState.status === "no-last-session") return params.isOffline || params.instancesSettled !== false;
  if (bootRestoreState.status === "pending" || bootRestoreState.status === "checking-last") return false;
  const target = bootRestoreState.threadId;
  if (params.selectedThreadId && params.selectedThreadId !== target) return true;
  if (params.threadLoadErrorThreadId === target || params.missingThreadId === target || params.isOffline) return true;
  // restoreWorkspaceLastSession 直接调用 selectAndLoadThread，未写入 UI 侧 loadingThreadId；在 Promise 结束前保持遮罩，防止提前淡出。
  if (bootRestoreState.loading) return false;
  // 恢复 Promise 已结束但当前选中的已不再是目标会话（例如 404 clearMissingThreadSelection 退回欢迎页或用户显式切回新建页），立即淡出防止遮罩卡死。
  if (params.selectedThreadId !== target) return true;
  if (!params.creating && params.selectedThreadId === target) {
    if (params.historyError) return true;
    if (params.transcriptLength > 0) return true;
    if (!params.threadSliceTranscriptChecking && params.loadingThreadId !== target) {
      return true;
    }
  }
  return false;
}

function evaluateMainPromptSubmitPreflight(input: {
  readonly payload: PromptSubmitPayload;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly activeBackend: ConversationBackend;
  readonly activeInstanceId: string;
  readonly activeConnected: boolean;
  readonly backendConnectedNow: boolean;
  readonly transportConnected: boolean;
  readonly compactionLocked: boolean;
  readonly editingQueued: boolean;
  readonly goalCtxNow: GoalComposerReasonInput;
  readonly goalComposerAllowedBySession: boolean;
  readonly showNotice: (msg: string, isError?: boolean) => void;
}): { readonly blocked: true } | { readonly blocked: false; readonly goalCapabilitySupported: boolean } {
  const { payload, creating, selectedThreadId, selectedProjectId, activeBackend, activeInstanceId, activeConnected, backendConnectedNow } = input;
  const threadId = creating ? null : selectedThreadId;
  const hasProjectId = Boolean(selectedProjectId?.trim());
  if (!activeConnected || !backendConnectedNow) {
    reportSendSubmitBlocked({
      action: creating ? "create" : "send",
      backend: activeBackend,
      stage: "root_submit",
      reasonCode: !activeConnected ? "offline" : "backend_offline",
      creating,
      instanceId: activeInstanceId || undefined,
      threadId,
      hasProjectId,
      activeConnected,
      backendConnected: backendConnectedNow,
      transportConnected: input.transportConnected,
      promptChars: (payload.text ?? "").length,
      silent: true,
    });
    return { blocked: true };
  }
  const compactionSubmitReason = resolveCompactionSubmitBlockReason({
    creating,
    threadId,
    goalMode: Boolean(payload.goalMode),
    scheduledAtMs: payload.scheduledAtMs ?? null,
    compactionLocked: input.compactionLocked,
  });
  if (compactionSubmitReason) {
    reportSendSubmitBlocked({
      action: creating ? "create" : "send",
      backend: activeBackend,
      stage: "root_submit",
      reasonCode: "compaction_blocked",
      creating,
      instanceId: activeInstanceId || undefined,
      threadId,
      hasProjectId,
      silent: false,
      reason: compactionSubmitReason,
    });
    input.showNotice(compactionSubmitReason, true);
    return { blocked: true };
  }
  const threadGoalCaps = (input.goalCtxNow.thread?.capabilities ?? null) as Readonly<Record<string, unknown>> | null;
  const goalBackendReady =
    activeBackend === "claude"
      ? input.goalCtxNow.claudeGoalSupported !== false
      : activeBackend === "antigravity"
        ? input.goalCtxNow.antigravityGoalSupported !== false
        : true;
  const goalCapabilitySupported =
    goalBackendReady && input.goalComposerAllowedBySession && (creating || threadGoalCaps?.goalComposer !== false) && !input.goalCtxNow.temporarySide;
  const typedGoalMatch =
    !payload.goalMode && !input.editingQueued
      ? resolveTypedGoalPrefix(payload.text ?? "", {
          backend: activeBackend,
          backendGoalReady: goalCapabilitySupported,
          selectedSkills: [...(payload.skills ?? []), ...(payload.fileMentions ?? []), ...(payload.inlineQuotes ?? [])],
        })
      : null;
  if (payload.goalMode || typedGoalMatch) {
    const goalSubmitReason = goalComposerReason({ ...input.goalCtxNow, submitting: true });
    if (goalSubmitReason) {
      reportSendSubmitBlocked({
        action: creating ? "create" : "setGoal",
        backend: activeBackend,
        stage: "root_submit",
        reasonCode: "goal_blocked",
        creating,
        instanceId: activeInstanceId || undefined,
        threadId,
        hasProjectId,
        silent: false,
        reason: goalSubmitReason,
      });
      input.showNotice(goalSubmitReason, true);
      return { blocked: true };
    }
  }
  return { blocked: false, goalCapabilitySupported };
}

/**
 * Elves 全功能生产根应用：
 * - 统一装配 useWorkspaceRuntime（10 大运行时控制器 + 宿主传输/事件注入 + 桌面原生桥）与全量 React 视图；
 * - 桌面本机端永不展示远程登录页，仅初始化失败展示原因与重试；网页/PWA/Android 未授权展示 LoginScreen（含离线设置）。
 */
export function WorkspaceRootApp({ hostDeps = {}, className }: WorkspaceRootAppProps) {
  const runtime = useWorkspaceRuntime(hostDeps);
  const { controllers, authState, bootRestoreState, isDesktopClient, isAndroidContainer, platform, osPlatform, isSessionWindow, showNotice } = runtime;
  const { auth, sidebar, scheduledMessages: scheduledMsgCtrl, conversation, composer, approval, reader, transport } = controllers;
  // 按 6072e9be6 恢复（Wave 2：LP-0103 / LP-0123 / LP-0126 / LP-0478 / LP-0531 / LP-0850 / LP-0866 C5-0030）：
  // 聊天定时发送完整读取服务端 capabilities.{scheduledMessages, scheduledMessageEditing, scheduledMessageWithdrawal}。
  const supportsScheduledMessages = authState.capabilities.scheduledMessages === true;
  const supportsScheduledWithdrawal = authState.capabilities.scheduledMessageWithdrawal === true || authState.capabilities.scheduledMessageEditing === true;

  // 必须通过 use* 标识符直接订阅各 Store Hook，禁止通过 workspaceStores.<store>(...) 成员表达式调用，防止 React Compiler 将 Hook 包进条件缓存分支引发 React #310 白屏。
  // 阶段 2-1 & 2-3：拆开会话表、侧栏与当前会话订阅，根组件不订阅全量 sidebar 与定时消息，流式正文文字由正在输出的消息组件独立订阅。
  const selectedThreadId = useSessionStore(s => s.selectedThreadId);
  const sessionInstances = useSessionStore(s => s.instances);
  const sessionInstancesLoaded = useSessionStore(s => s.instancesLoaded);
  const sessionTransportConnected = useSessionStore(s => s.transportConnected);
  const priorityClearing = useSidebarStore(s => s.priorityClearingScope !== null);
  // 按 6072e9be6 恢复（LP-0488）：旧位置 assets/harness/features/composer/composer.js:105
  // 同时识别 deletionLocked 与 threadDeleted，且仅在非新建会话时生效。
  const rawSelectedThreadDeleting = useSidebarStore(s =>
    Boolean(selectedThreadId && (s.isThreadDeletionLocked(selectedThreadId, authState.deviceId) || s.isThreadDeleted(selectedThreadId, authState.deviceId))),
  );
  const threadSlice = useThreadStructure(selectedThreadId);
  const rawReceiptOwner = useReceiptStore(s => s.owners[OWNER]);
  const readerAuthEpoch = useReaderStore(s => s.authEpoch);

  const [activeRoute, setActiveRoute] = useState<MainNavRouteId>("sessions");
  const [creating, setCreating] = useState(() => !hostDeps.initialThreadId?.trim());
  const selectedThreadDeleting = !creating && rawSelectedThreadDeleting;
  const [creationResetToken, setCreationResetToken] = useState(0);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const selectedProjectRemoved = useSessionStore(s => Boolean(selectedProjectId && s.sidebar?.removedProjectIds?.includes(selectedProjectId)));
  const selectedSidebarSummary = useSelectedSidebarThreadMeta(creating, selectedThreadId);
  const sidebarProjects = useSidebarProjectsList();
  const [selectedInstanceId, setSelectedInstanceId] = useState("");
  const [sharedSettingsSnap, setSharedSettingsSnap] = useState(() => runtime.settingsRuntimeBridge.sharedSettings.getSnapshot());
  const mainDraftGoalMode = useComposerDraftStore(selectMainComposerGoalMode);
  const mainDraftScheduledAtMs = useComposerDraftStore(selectMainComposerScheduledAtMs);
  const mainDraftCompactMode = useComposerDraftStore(selectMainComposerCompactMode);
  const mainCollectedQuoteCount = useComposerDraftStore(selectMainComposerQuoteCount);
  const effectiveIsMobile = useEffectiveMobile(undefined, isAndroidContainer);
  const [fileSearch, setFileSearch] = useState<WorkspaceFileMentionSearchState>({ list: [], loading: false, phase: "idle", errorMessage: "" });
  const [inlineOp, setInlineOp] = useState<InlineOpState>({ ...IDLE_INLINE_EDIT_FIELDS, retryId: null });
  const [inlineErrorRevision, setInlineErrorRevision] = useState(0);
  const inlineOpRef = useRef(inlineOp);
  inlineOpRef.current = inlineOp;
  const editDraftRef = useRef<{
    text: string;
    quotes: readonly TopQuoteCard[];
    draftText?: string;
    skills?: readonly SkillChip[];
    fileMentions?: readonly FileMentionChip[];
    draftInlineQuotes?: readonly InlineQuoteChip[];
  }>({ text: "", quotes: [] });
  const [dockMode, setDockMode] = useState<ApprovalDockMode>("card");
  // 拆开 open 与 payload，关闭时仅置 open=false 并保留上次 payload，防止 165ms 退场动画期间文案闪变为退出确认（DESIGN.md 第 99.4 条）。
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState>({ open: false, payload: null });
  const confirmState = confirmDialog.payload;
  const [confirmBusy, setConfirmBusy] = useState(false);
  const trustConfirmResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
  const protocolConfirmResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
  const settleTrustConfirm = useCallback((confirmed: boolean) => {
    const resolve = trustConfirmResolveRef.current;
    trustConfirmResolveRef.current = null;
    if (resolve) resolve(confirmed);
  }, []);
  const settleProtocolConfirm = useCallback((confirmed: boolean) => {
    const resolve = protocolConfirmResolveRef.current;
    protocolConfirmResolveRef.current = null;
    if (resolve) resolve(confirmed);
  }, []);
  // 按 6072e9be6 恢复（LP-0019 / LP-0140）：旧位置 assets/harness/ui/dialog.js:361-420
  // 承载协议层 confirmAction（如解除压缩锁定、侧边覆盖草稿、Claude 目录信任），采用方案 A ConfirmDialog 区分 danger/info 语义槽。
  const requestProtocolConfirm = useCallback((title: string, body: string, confirmLabel = "确认", danger = false, kind = "") => {
    if (protocolConfirmResolveRef.current) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      protocolConfirmResolveRef.current = resolve;
      setConfirmDialog({ open: true, payload: { kind: "protocol", title, body, confirmLabel, danger, className: kind || undefined } });
    });
  }, []);
  const requestClaudeProjectTrust = useCallback(
    (info: { readonly instanceLabel: string; readonly trustPath: string }) => {
      settleTrustConfirm(false);
      return new Promise<boolean>(resolve => {
        trustConfirmResolveRef.current = resolve;
        setConfirmDialog({ open: true, payload: { kind: "claude-project-trust", instanceLabel: info.instanceLabel, trustPath: info.trustPath } });
      });
    },
    [settleTrustConfirm],
  );
  const prevActiveRouteRef = useRef<MainNavRouteId>(activeRoute);
  const prevDockSessionKeyRef = useRef<string>(creating ? "$new" : (selectedThreadId ?? ""));
  useEffect(() => {
    // 按 6072e9be6 恢复（LP-0613 / LP-0077）：旧位置 assets/harness/features/main-navigation.js:67,106,125 & approval-deck.js:188-198
    // 同步主导航路由，并在主导航切离会话页时统一关闭审批浮层、复位 composer-focus 为 card（保留 manual-collapse）。
    setCoreActiveRoute(activeRoute, "workspace-root-route");
    const prevRoute = prevActiveRouteRef.current;
    prevActiveRouteRef.current = activeRoute;
    if (prevRoute === "sessions" && activeRoute !== "sessions") {
      closeOverlaysForOwner("main-pane", "owner-hidden");
      setDockMode(prev => resolveDockModeOnNavLeave(prev));
    }
  }, [activeRoute]);
  useEffect(() => {
    // 按 6072e9be6 恢复（LP-0077）：切换会话或切入新建态时关闭旧审批浮层并彻底复位停靠态为 card。
    const nextKey = creating ? "$new" : (selectedThreadId ?? "");
    if (prevDockSessionKeyRef.current === nextKey) return;
    prevDockSessionKeyRef.current = nextKey;
    closeOverlaysForOwner("main-pane", "owner-hidden");
    setDockMode(resolveDockModeOnSessionChange());
  }, [creating, selectedThreadId]);
  useEffect(() => {
    // 切换项目、实例、退出新建页或切换授权域时自动取消未决的 Claude 项目目录信任弹窗，防止旧确认串用于新目标。
    settleTrustConfirm(false);
    setConfirmDialog(prev => (prev.open && prev.payload?.kind === "claude-project-trust" ? { ...prev, open: false } : prev));
  }, [authState.authScope, creating, selectedInstanceId, selectedProjectId, settleTrustConfirm]);
  const [threadLoadError, setThreadLoadError] = useState<{
    readonly threadId: string;
    readonly message: string;
    readonly errorCode?: string | null;
  } | null>(null);
  const [missingThreadId, setMissingThreadId] = useState<string | null>(null);
  const [loadingThreadId, setLoadingThreadId] = useState<string | null>(null);
  const [pendingCreatedThread, setPendingCreatedThread] = useState<PendingCreatedThreadHandover | null>(null);
  const [acceptedSendStart, setAcceptedSendStart] = useState<{ readonly threadId: string; readonly acceptedAtMs: number } | null>(null);
  const closedSideAutoReturnRef = useRef<string | null>(null);
  const lastSavedNewChatRef = useRef("");

  const leaveGuardRef = useRef<(() => boolean | Promise<boolean>) | null>(null);
  const registerLeaveGuard = useCallback((guard: (() => boolean | Promise<boolean>) | null) => {
    leaveGuardRef.current = guard;
  }, []);
  const draftDirtyRef = useRef(false);
  // 按 6072e9be6 恢复（LP-0507）：切会话异步 loadDraft 期间标记重绑态，防止旧会话草稿签名误取消/误清目标会话的并发提示词优化记录。
  const draftRebindingRef = useRef(false);
  const draftRef = useRef<ComposerDraftPayload>(useComposerDraftStore.getState().draft);
  draftRef.current = useComposerDraftStore.getState().draft;
  const draftSaverRef = useRef<ReturnType<typeof createDebouncedDraftSaver> | null>(null);
  const pendingSideFocusRef = useRef(createPendingSideFocusController());
  const selectionMetaRef = useRef({ epoch: 0, token: "sel-0" });
  const activeComposerTargetRef = useRef<ComposerSendTarget>({
    creating,
    threadId: creating ? null : selectedThreadId,
    authEpoch: authState.authEpoch,
    authScope: authState.authScope,
    projectId: creating ? selectedProjectId : null,
  });
  const draftContextRef = useRef({
    authenticated: authState.authenticated,
    creating,
    selectedThreadId,
    composer,
  });
  draftContextRef.current = { authenticated: authState.authenticated, creating, selectedThreadId, composer };

  if (!draftSaverRef.current) {
    draftSaverRef.current = createDebouncedDraftSaver({
      isDirty: () => draftDirtyRef.current,
      onFlush: () => {
        if (!draftDirtyRef.current || !draftContextRef.current.authenticated) return;
        draftDirtyRef.current = false;
        const tid = draftContextRef.current.creating ? null : draftContextRef.current.selectedThreadId;
        const currentDraft = useComposerDraftStore.getState().draft;
        const synced = syncScheduledMessageDraft(tid, currentDraft as unknown as Record<string, unknown>) as unknown as ComposerDraftPayload;
        draftRef.current = synced;
        if (synced !== currentDraft) {
          useComposerDraftStore.getState().setDraft(synced);
        }
        void draftContextRef.current.composer.saveDraft(tid, synced).catch(() => {});
      },
    });
  }

  const flushDirtyDraftNow = useCallback((options?: { readonly resetComposing?: boolean }) => {
    draftSaverRef.current?.flush(options);
  }, []);

  const setDraftComposing = useCallback((composing: boolean) => {
    draftSaverRef.current?.setComposing(composing);
  }, []);

  const handleComposerBlur = useCallback(() => {
    flushDirtyDraftNow({ resetComposing: true });
  }, [flushDirtyDraftNow]);

  const applyMainDraft = useCallback((nextDraft: ComposerDraftPayload, options?: { readonly dirty?: boolean; readonly bumpRebindSeq?: boolean }) => {
    draftRef.current = nextDraft;
    if (options?.dirty === true) {
      draftDirtyRef.current = true;
    } else if (options?.dirty === false) {
      draftDirtyRef.current = false;
    }
    useComposerDraftStore.getState().setDraft(nextDraft, { bumpRebindSeq: options?.bumpRebindSeq });
    if (options?.dirty === true && draftContextRef.current.authenticated) {
      draftSaverRef.current?.schedule();
    }
  }, []);

  const resetMainDraftImmediate = useCallback(() => {
    draftSaverRef.current?.cancel({ resetComposing: true });
    draftDirtyRef.current = false;
    const emptyDraft: ComposerDraftPayload = {
      ...EMPTY_COMPOSER_DRAFT,
      fileMentions: [],
      skills: [],
      inlineQuotes: [],
      quotes: [],
      attachments: [],
    };
    applyMainDraft(emptyDraft, { dirty: false });
  }, [applyMainDraft]);

  const clearMainDraftAttachments = useCallback(() => {
    draftSaverRef.current?.cancel({ resetComposing: true });
    draftDirtyRef.current = false;
    const prev = useComposerDraftStore.getState().draft;
    if (prev.attachments.length === 0) {
      draftRef.current = prev;
      return;
    }
    applyMainDraft({ ...prev, attachments: [] }, { dirty: false });
  }, [applyMainDraft]);

  const prevAuthDraftGateRef = useRef({ authenticated: authState.authenticated, authEpoch: authState.authEpoch });
  useEffect(() => {
    const prev = prevAuthDraftGateRef.current;
    const next = { authenticated: authState.authenticated, authEpoch: authState.authEpoch };
    prevAuthDraftGateRef.current = next;
    if (shouldResetMainDraftForAuthChange(prev, next)) {
      mainSessionRevealGate.reset();
      resetMainDraftImmediate();
    }
  }, [authState.authenticated, authState.authEpoch, resetMainDraftImmediate]);

  useEffect(() => {
    return () => {
      useComposerDraftStore.getState().resetDraft();
    };
  }, []);

  // 按 6072e9be6 恢复（LP-0127 / LP-0057 / LP-0063）：仅在草稿内容发生真实改动时置脏，清空可见内容自动清除定时撤回残余与队列插队锚点。
  const updateDraft = useCallback((updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => {
    const prev = useComposerDraftStore.getState().draft;
    const rawNext = clearQueueAnchorWhenDraftEmpty(updater(prev));
    const tid = draftContextRef.current.creating ? null : draftContextRef.current.selectedThreadId;
    const next = syncScheduledMessageDraft(tid, rawNext as unknown as Record<string, unknown>) as unknown as ComposerDraftPayload;
    if (next === prev || areDraftContentsEqual(prev, next)) return;
    draftRef.current = next;
    draftDirtyRef.current = true;
    useComposerDraftStore.getState().setDraft(next);
    if (draftContextRef.current.authenticated) {
      draftSaverRef.current?.schedule();
    }
  }, []);

  const enabledInstances = useMemo(
    () =>
      sessionInstances
        .filter(i => i.enabled !== false)
        .map(i => ({
          id: i.id,
          backend: inferConversationBackend(i.backend, i.id),
          label: i.label || i.name || i.id,
          ready: i.connected !== false,
          connectionMode: i.connectionMode,
        })),
    [sessionInstances],
  );

  // 首次只启用 AGY 时，后端和实例 ID 必须取同一条目录记录，不能先用默认 Codex 加载或派发。
  const creationInstance = enabledInstances.find(item => item.id === selectedInstanceId) ?? enabledInstances.find(item => item.ready) ?? enabledInstances[0];

  useEffect(() => {
    if (!selectedInstanceId || sessionInstances.length === 0) return;
    if (enabledInstances.some(item => item.id === selectedInstanceId)) return;
    const nextFallback = (enabledInstances.find(item => item.ready) ?? enabledInstances[0])?.id ?? "";
    setSelectedInstanceId(nextFallback);
  }, [enabledInstances, selectedInstanceId, sessionInstances.length]);

  useEffect(() => {
    if (selectedThreadId && creating) setCreating(false);
  }, [creating, selectedThreadId]);

  useEffect(() => {
    if (!runtime.pendingNativeProjectId) return;
    const targetProjectId = runtime.pendingNativeProjectId;
    // 按 6072e9be6 恢复（LP-0042）：旧位置 scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:1137 & features/session/native-projects.js:39-46
    // 原生添加文件夹先切会话页、保留草稿并打开目标项目新建，完成后再释放 consumePendingNativeProject 触发原生确认消费。
    let cancelled = false;
    void (async () => {
      try {
        setActiveRoute("sessions");
        flushDirtyDraftNow();
        selectionMetaRef.current = { epoch: selectionMetaRef.current.epoch + 1, token: `sel-${selectionMetaRef.current.epoch + 1}` };
        workspaceStores.syncFromCoreState({ selectedThreadId: null });
        setCreating(true);
        setSelectedProjectId(targetProjectId);
        // 按 v0.1.3 基线还原（UIP-0037 / selection.js:118）：进入新建会话时清理地址栏 #thread 参数。
        syncNewChatHash();
        if (!selectedThreadId) {
          rememberReadingPosition(null, { allowClear: true });
        }
      } finally {
        if (!cancelled) runtime.consumePendingNativeProject();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [flushDirtyDraftNow, runtime]);

  // 新建会话已受理切入种子：在当前新会话停留期间保持稳定（支撑顶栏/侧栏单次原地淡入与空标题过渡兜底），
  // UI-012 实例/模型/Fast 临时偏好仍严格通过 activeCreatedHandover 在 threadSlice.thread 回包瞬间让权服务端真值。
  const currentCreatedHandover = resolveCurrentCreatedHandover({
    creating,
    selectedThreadId,
    pendingCreatedThread,
    authEpoch: authState.authEpoch,
  });
  const activeCreatedHandover = !threadSlice?.thread ? currentCreatedHandover : null;
  useEffect(() => {
    if (!pendingCreatedThread) return;
    if (
      creating ||
      !selectedThreadId ||
      pendingCreatedThread.threadId !== selectedThreadId ||
      (pendingCreatedThread.authEpoch !== undefined && pendingCreatedThread.authEpoch !== authState.authEpoch)
    ) {
      setPendingCreatedThread(null);
    }
  }, [authState.authEpoch, creating, pendingCreatedThread, selectedThreadId]);
  useEffect(() => {
    if (!acceptedSendStart) return;
    if (creating || !selectedThreadId || acceptedSendStart.threadId !== selectedThreadId) {
      setAcceptedSendStart(null);
    }
  }, [acceptedSendStart, creating, selectedThreadId]);

  const authScopeKey = authState.authScope || "local";
  const sharedSettingsScopeKey = authState.authenticated ? authState.authScope || authState.deviceId || "local" : "";
  // 按 6072e9be6 恢复（LP-0488）：旧位置 assets/harness/features/composer/composer.js:97-105
  // 统一经 resolveMainComposerInstanceState 解析新建态/已有会话态的 backend、instanceId 与启用态，防止 codex:local 停用误伤新建 Claude/AGY。
  const mainInstanceState = useMemo(
    () =>
      resolveMainComposerInstanceState({
        creating,
        selectedThreadId,
        thread: threadSlice?.thread ?? null,
        selectedInstanceId,
        pendingCreatedThread: activeCreatedHandover,
        instances: sessionInstances,
        instancesLoaded: sessionInstancesLoaded,
        sharedSettings: sharedSettingsSnap,
        currentScope: sharedSettingsScopeKey,
      }),
    [
      activeCreatedHandover,
      creating,
      selectedInstanceId,
      selectedThreadId,
      sessionInstances,
      sessionInstancesLoaded,
      sharedSettingsScopeKey,
      sharedSettingsSnap,
      threadSlice?.thread,
    ],
  );
  const activeBackend: ConversationBackend = mainInstanceState.backend;
  const activeInstanceId = mainInstanceState.instanceId;
  const activeInstanceReady = mainInstanceState.instanceEnabled;
  const activeInstanceDisabled = mainInstanceState.instanceDisabled;
  const activeNoInstalledInstances = mainInstanceState.noInstalledInstances === true;
  const activeInstanceDisabledReason = activeNoInstalledInstances ? "尚未安装可用的会话实例，请前往「设置 → 会话实例」安装" : "当前会话实例已在设置中停用";
  // 按 6072e9be6 恢复（LP-0258）：旧位置 assets/harness/features/conversation/receipt-context.js:45-216
  // 主面板按当前会话/新建目标归属键隔离发送活动与待确认回执，防止切走后串显“发送中…”或互相覆盖。
  const mainTargetKey = useMemo(
    () =>
      buildReceiptTargetKey(
        creating ? { creating: true, backend: activeBackend, instanceId: activeInstanceId, projectId: selectedProjectId } : { threadId: selectedThreadId },
      ),
    [activeBackend, activeInstanceId, creating, selectedProjectId, selectedThreadId],
  );
  const mainTargetActivity = useReceiptStore(s => s.getActivityForTarget(OWNER, mainTargetKey));
  const mainTargetPending = useReceiptStore(s => s.getPendingForTarget(OWNER, mainTargetKey));
  const receiptOwner = useMemo<ReceiptTargetViewSlice | undefined>(() => {
    const storeState = useReceiptStore.getState();
    return buildReceiptTargetViewSlice({
      ownerKey: OWNER,
      rawOwner: rawReceiptOwner,
      pending: mainTargetPending,
      activities: mainTargetActivity,
      approvals: !creating && selectedThreadId ? storeState.getApprovalsForThread(OWNER, selectedThreadId) : [],
      questions: !creating && selectedThreadId ? storeState.getQuestionsForThread(OWNER, selectedThreadId) : [],
      confirmedMessages: !creating && selectedThreadId ? storeState.getConfirmedMessagesForThread(OWNER, selectedThreadId) : [],
    });
  }, [creating, mainTargetActivity, mainTargetPending, rawReceiptOwner, selectedThreadId]);
  const transportConnected = sessionTransportConnected === true;
  // 按 6072e9be6 恢复（UI-023 / composer.js:128 & docs/product-standards/core/product-behavior.md#远程项目视图）：
  // 输入区连接态仅反映前后端服务通道与目标后端在线态，不得将新建态「暂无已启用/已探测就绪实例」混同为网络连接中断；
  // 当服务在线且至少一个后端引擎就绪、仅当前尚未启用或尚未选定就绪实例时保持在线态，交由实例停用横幅与发送门禁提示开启实例。
  const unreadyCreationWithOnlineService = creating && !mainInstanceState.creationInstanceReady && creationInstance?.ready !== true && transportConnected;
  const activeConnected =
    unreadyCreationWithOnlineService && resolveAnyBackendConnected({ transportConnected })
      ? true
      : resolveBackendConnected(activeBackend, { transportConnected });
  const codexSessionDefaultsEnabled = authState.capabilities.codexSessionDefaults === true;
  const [defaultsCatalogVersion, setDefaultsCatalogVersion] = useState(0);
  const bumpDefaultsCatalogVersion = useCallback(() => setDefaultsCatalogVersion(v => v + 1), []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPermCatalogUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<InstancePermissionCatalogUpdatedDetail>).detail;
      const targetId = typeof detail?.instanceId === "string" ? detail.instanceId.trim() : "";
      if (!targetId) return;
      if (targetId.startsWith("codex:")) {
        bumpDefaultsCatalogVersion();
      }
    };
    window.addEventListener(ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT, onPermCatalogUpdated);
    return () => {
      window.removeEventListener(ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT, onPermCatalogUpdated);
    };
  }, [bumpDefaultsCatalogVersion]);
  // 按 6072e9be6 恢复（LP-0502）：校验 sharedSettingsSnap.scope 与当前授权服务一致，杜绝授权切换单帧串读旧服务记忆。
  const rememberedNewChat = useMemo<RememberedNewChatChoice>(
    () => resolveRememberedNewChatChoice(sharedSettingsSnap, sharedSettingsScopeKey, activeInstanceId),
    [activeInstanceId, sharedSettingsScopeKey, sharedSettingsSnap],
  );
  useEffect(() => {
    activeComposerTargetRef.current = {
      creating,
      threadId: creating ? null : selectedThreadId,
      authEpoch: authState.authEpoch,
      authScope: authState.authScope,
      projectId: creating ? selectedProjectId : null,
      backend: activeBackend,
      instanceId: activeInstanceId,
    };
  }, [activeBackend, activeInstanceId, authState.authEpoch, authState.authScope, creating, selectedProjectId, selectedThreadId]);
  // 按 6072e9be6 恢复（Wave 2：LP-0353 / LP-0851）：当前会话/连接/能力就绪时按 onlyIfNeeded 补读定时消息列表；断线退役在途读。
  useEffect(() => {
    if (!authState.authenticated) {
      scheduledMsgCtrl.resetForAuthChange();
      return;
    }
    if (creating || !selectedThreadId || !supportsScheduledMessages) {
      void scheduledMsgCtrl.reloadScheduledMessages(null);
      return;
    }
    if (!activeConnected) {
      scheduledMsgCtrl.retireScheduledMessageRead();
      return;
    }
    // 阶段 2-3：冷切首屏期间先出正文，首屏落位后再补读定时消息，由 ConversationDockStage 独立订阅更新。
    return runAfterMainFirstReveal(selectedThreadId, () => {
      void scheduledMsgCtrl.reloadScheduledMessages(selectedThreadId, { onlyIfNeeded: true });
    });
  }, [activeConnected, authState.authEpoch, authState.authenticated, creating, scheduledMsgCtrl, selectedThreadId, supportsScheduledMessages]);
  useEffect(() => {
    // 按 6072e9be6 恢复（LP-0258）：旧位置 scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3373-3488
    // 注册慢创建回执视图归属检查：仅当仍停留或切回原新建目标（同项目/同后端/同实例）时允许自动切入新建会话。
    composer.setRuntimeHooks({
      isCreationTargetInView: target => {
        const current = activeComposerTargetRef.current;
        if (!current.creating) return false;
        const targetProject = typeof target.projectId === "string" ? target.projectId.trim() : "";
        const curProject = typeof current.projectId === "string" ? current.projectId.trim() : "";
        if (targetProject !== curProject) return false;
        const targetBackend = target.backend || "codex";
        if (current.backend && targetBackend !== current.backend) return false;
        const targetInstance = typeof target.instanceId === "string" ? target.instanceId.trim() : "";
        const curInstance = typeof current.instanceId === "string" ? current.instanceId.trim() : "";
        if (targetInstance && curInstance && targetInstance !== curInstance) return false;
        return true;
      },
    });
  }, [composer]);
  useEffect(() => {
    // 按 6072e9be6 恢复（LP-0324 / LP-0503）：同步 React 新建项目/后端/实例至协议层 creation-state，
    // 并在切换新建实例或切换会话后端后立即重算协议层 activeBackend 连接态，防止无 Codex（serviceConnected=false）
    // 冷启动或从离线 Codex 会话切至 Claude/Antigravity 后 coreStateStore.connected 永久滞留 false。
    syncProtocolCreationTarget({ projectId: selectedProjectId, backend: activeBackend, instanceId: activeInstanceId });
    if (authState.authenticated) {
      controllers.connectionLifecycle.syncConnectionForActiveBackend();
    }
  }, [activeBackend, activeInstanceId, authState.authenticated, controllers.connectionLifecycle, creating, selectedProjectId, selectedThreadId]);
  const codexDefaultsKey =
    authState.authenticated && creating && activeBackend === "codex" && codexSessionDefaultsEnabled && activeInstanceId
      ? JSON.stringify([authScopeKey, activeInstanceId, selectedProjectId ?? "", defaultsCatalogVersion])
      : "";
  const { defaults: codexCreationDefaults, loadDefaults: loadCodexCreationDefaults } = useCodexCreationDefaults(
    codexDefaultsKey,
    activeConnected,
    activeInstanceId,
    selectedProjectId,
    transport,
    showNotice,
  );
  const modelState = useComposerModels({
    composer,
    scope: authState.authenticated ? authScopeKey : null,
    backend: activeBackend,
    instanceId: activeInstanceId,
    creating,
    threadId: creating ? undefined : (selectedThreadId ?? undefined),
    threadModel: creating ? undefined : (threadSlice?.thread?.model ?? activeCreatedHandover?.model),
    threadEffort: creating ? undefined : (threadSlice?.thread?.reasoningEffort ?? activeCreatedHandover?.reasoningEffort),
    rememberedNewChat,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creationResetToken,
    onCatalogInvalidated: bumpDefaultsCatalogVersion,
  });
  const rememberNewChatSettings = useCallback(
    (patch: RememberedNewChatChoice) => {
      if (!creating || !activeInstanceId) return;
      if (activeBackend !== "codex" && activeBackend !== "claude" && activeBackend !== "antigravity") return;
      const sig = JSON.stringify([authScopeKey, activeInstanceId, patch]);
      if (lastSavedNewChatRef.current === sig) return;
      lastSavedNewChatRef.current = sig;
      void runtime.settingsRuntimeBridge.sharedSettings.saveSharedSettings({ newChat: { [activeInstanceId]: patch } }).catch(error => {
        if (lastSavedNewChatRef.current === sig) lastSavedNewChatRef.current = "";
        if ((error as { readonly name?: unknown } | null)?.name === "AbortError") return;
        // 用户要求：新建会话偏好跨端共享同步失败时静默保留本机草稿并允许下次重试，不弹强提示。
      });
    },
    [activeBackend, activeInstanceId, authScopeKey, creating, runtime.settingsRuntimeBridge.sharedSettings],
  );
  // 按 v0.1.3 基线还原（UIP-0038 / UIP-0105 / session-tools.js:211-212,521）：无项目新建会话页保留独立阅读器作用域 `new:`，使桌面顶栏右上角 .workspace-reader-toggle 始终可见并可打开新标签页；真实目标存在性由 hasReaderTarget 独立判定。
  const activeScopeKey = creating ? `new:${selectedProjectId ?? ""}` : selectedThreadId ? `thread:${selectedThreadId}` : null;
  const hasReaderTarget = Boolean(creating ? selectedProjectId : selectedThreadId);
  const readerIdentity = useMemo(
    () => ({ scopeKey: activeScopeKey ?? undefined, threadId: selectedThreadId, projectId: selectedProjectId }),
    [activeScopeKey, selectedProjectId, selectedThreadId],
  );
  // 稳定透传给 WorkspaceReader / useOpenInAppsPrefetch 的打开方式查询回调，避免每次根组件渲染重建下游预热句柄（UIP-0003 / UIP-0237 / UIP-0299 / UIP-0305）。
  // 按 6072e9be6 恢复（LP-0263）：透传 signal 与 reuseInFlight: true 实现悬停预热与右键展开去重，并提供 onPeekOpenInApps 共享同工作区通用编辑器缓存。
  const handleLoadOpenInApps = useCallback(
    async (
      target: { readonly path: string; readonly sourceThreadId?: string; readonly sourceProjectId?: string },
      signal?: AbortSignal,
      opts?: { readonly force?: boolean },
    ) => {
      const targetIdentity = resolveReaderTargetIdentity(readerIdentity, target);
      if (opts?.force) {
        return (await reader.loadOpenInTargets(targetIdentity, target.path, { force: true, signal, reuseInFlight: false })).targets;
      }
      return (await reader.loadOpenInTargets(targetIdentity, target.path, { signal, reuseInFlight: true })).targets;
    },
    [reader, readerIdentity],
  );
  const handlePeekOpenInApps = useCallback(
    (target: { readonly path: string; readonly sourceThreadId?: string; readonly sourceProjectId?: string }) =>
      reader.peekOpenInTargets(resolveReaderTargetIdentity(readerIdentity, target), target.path)?.targets ?? null,
    [reader, readerIdentity],
  );
  useEffect(() => {
    return subscribeStandalonePreviewOpenTab(msg => {
      const fallbackScopeKey = activeScopeKey ?? (msg.sourceThreadId ? `thread:${msg.sourceThreadId}` : `new:${msg.sourceProjectId ?? ""}`);
      if (!fallbackScopeKey) return;
      const targetIdentity = resolveReaderTargetIdentity({ ...readerIdentity, scopeKey: fallbackScopeKey }, msg);
      void reader.openFileTab(targetIdentity, msg.path, { line: msg.line ?? undefined, mobileParentTabId: null });
    });
  }, [activeScopeKey, reader, readerIdentity]);

  const saveSharedSettings = useCallback(
    (patch: Record<string, unknown>) => runtime.settingsRuntimeBridge.sharedSettings.saveSharedSettings(patch),
    [runtime.settingsRuntimeBridge.sharedSettings],
  );
  const refreshSharedSettings = useCallback(
    (force?: boolean) => runtime.settingsRuntimeBridge.sharedSettings.refreshSharedSettings(force),
    [runtime.settingsRuntimeBridge.sharedSettings],
  );
  const isRunning = isThreadSliceActive(threadSlice);
  const composerEditorHandleRef = useMainComposerDraftHandleRef<PromptEditorHandle>();
  const compactionLockedRef = useRef(false);
  const compactionInProgressRef = useRef(false);
  const goalComposerReasonContextRef = useRef<GoalComposerReasonInput>({});
  const promptEndFocusRef = useRef<ReturnType<typeof createPromptEndFocusController> | null>(null);
  const promptEndFocusLatestRef = useRef({
    threadId: null as string | null,
    scope: "",
    text: "",
    hasInlineTokens: false,
    isAndroidContainer: false,
    isDesktopClient: false,
  });
  if (!promptEndFocusRef.current) {
    promptEndFocusRef.current = createPromptEndFocusController({
      isAndroidContainer,
      isDesktopClient,
      getContext: () => {
        if (typeof document === "undefined") return null;
        const promptEl = document.querySelector("#prompt, .prompt-editor") as (HTMLElement & { disabled?: boolean }) | null;
        const activeEl = document.activeElement as HTMLElement | null;
        const mainRoot = document.querySelector("main.conversation");
        const activeTag = activeEl?.tagName?.toUpperCase() ?? "";
        const externalEditableFocused = Boolean(
          activeEl &&
            !mainRoot?.contains(activeEl) &&
            (activeEl.isContentEditable ||
              activeEl.getAttribute?.("contenteditable") === "true" ||
              activeTag === "INPUT" ||
              activeTag === "TEXTAREA" ||
              activeTag === "SELECT"),
        );
        const snap = promptEndFocusLatestRef.current;
        const liveDraft = useComposerDraftStore.getState().draft;
        const hasDomInlineTokens = Boolean(
          promptEl?.querySelector?.(".inline-skill,.inline-file,.inline-quote,.inline-goal,.inline-scheduled,.inline-compact"),
        );
        const draftHasInlineTokens = Boolean(
          liveDraft.skills.length ||
            liveDraft.fileMentions.length ||
            liveDraft.inlineQuotes.length ||
            liveDraft.goalMode ||
            liveDraft.scheduledAtMs ||
            liveDraft.compactMode,
        );
        return {
          isConnected: Boolean(promptEl?.isConnected ?? composerEditorHandleRef.current),
          disabled: Boolean(promptEl?.disabled),
          threadId: snap.threadId,
          selectionVersion: selectionMetaRef.current.epoch,
          scope: snap.scope,
          pageLeaving: false,
          inCompactApproval: Boolean(promptEl?.closest?.(".composer.is-compact-for-approval")),
          inHiddenOrInert: Boolean(promptEl?.closest?.("[hidden],[inert]")),
          canTakeFocus: !externalEditableFocused,
          text: snap.text || liveDraft.text || "",
          hasInlineTokens: snap.hasInlineTokens || draftHasInlineTokens || hasDomInlineTokens,
        };
      },
      focusEnd: () => {
        const promptEl = typeof document !== "undefined" ? (document.querySelector("#prompt, .prompt-editor") as HTMLElement | null) : null;
        return focusPromptEditorAtEnd(composerEditorHandleRef.current, { element: promptEl, preventScroll: true, followEnd: true });
      },
    });
  }
  useEffect(() => {
    const promptEndFocus = promptEndFocusRef.current;
    if (!promptEndFocus) return;
    const unregister = registerPromptEndFocusSyncListener(() => promptEndFocus.sync());
    return () => {
      unregister();
      promptEndFocus.cancel();
    };
  }, []);
  const mainScrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const [mainBindingEpoch, setMainBindingEpoch] = useState<number>(() => selectionMetaRef.current.epoch);
  const mainPaneLiveRef = useRef<RuntimeMainPaneStateSnapshot>({
    selectedThreadId: creating ? null : selectedThreadId,
    creating,
    thread: (threadSlice?.thread as Record<string, unknown> | null) ?? null,
    followMessages: true,
    bindingEpoch: selectionMetaRef.current.epoch,
    bindingToken: selectionMetaRef.current.token,
    historyInitialized: false,
    transcriptChecking: false,
    threadReadFailed: false,
    latestHistoryReadFailed: false,
    historyError: "",
  });
  const activeMainHistoryError =
    !creating && selectedThreadId
      ? threadLoadError?.threadId === selectedThreadId
        ? threadLoadError.message
        : (readNonEmptyString(threadSlice?.historyError) ?? "")
      : "";
  // 当 sessionStore.selectedThreadId 已由恢复/发首条消息写入而 React creating 状态尚未在下一帧 effect 置回 false 时，
  // 主面板快照须反映真实 selectedThreadId，消除这 1 帧空窗内切后台读到 null 的边界竞态。
  const effectiveCreatingForLivePane = creating && !selectedThreadId;
  mainPaneLiveRef.current = {
    selectedThreadId: effectiveCreatingForLivePane ? null : selectedThreadId,
    creating: effectiveCreatingForLivePane,
    thread: (threadSlice?.thread as Record<string, unknown> | null) ?? null,
    followMessages: mainScrollAnchorRef.current?.getState().autoFollow ?? true,
    bindingEpoch: selectionMetaRef.current.epoch,
    bindingToken: selectionMetaRef.current.token,
    historyInitialized: Boolean(
      !creating && selectedThreadId && threadSlice?.thread?.id === selectedThreadId && threadSlice.syncState !== "stale" && !activeMainHistoryError,
    ),
    transcriptChecking: Boolean(!creating && selectedThreadId && (!threadSlice?.thread || threadSlice.thread.id !== selectedThreadId)),
    threadReadFailed: Boolean(!creating && selectedThreadId && threadLoadError?.threadId === selectedThreadId),
    // 按 6072e9be6 恢复（LP-0566）：同步反映真实历史读取失败态，不再写死 false。
    latestHistoryReadFailed: Boolean(activeMainHistoryError),
    historyError: activeMainHistoryError,
  };
  useEffect(() => {
    // 按 6072e9be6 恢复（LP-0208 / LP-0324 / LP-0679 / LP-0557 / LP-0113）：向 protocol/core/pane-registry 注册 React 主面板适配器，
    // 挂载 hasInFlightRead、abortReads、clearAttachments 与 bumpBinding，打通切后台中止读、登出清附件与在线轮询补读。
    const unregister = registerRuntimeMainPaneAdapter({
      getState: () => mainPaneLiveRef.current,
      // 按 6072e9be6 恢复（LP-0557）：透传主会话面板根节点引用，确保 bumpBinding 同步刷新 .conversation-pane 的 data-binding-epoch。
      getRootRef: () =>
        typeof document !== "undefined" ? document.querySelector<HTMLElement>('.conversation-pane[data-pane-kind="main"], .conversation-pane') : null,
      getPromptRef: () => composerEditorHandleRef.current ?? (typeof document !== "undefined" ? document.querySelector("#prompt, .prompt-editor") : null),
      hasInFlightRead: () => conversation.hasInFlightRead(),
      bumpBinding: opts => {
        const res = conversation.bumpBinding(opts);
        if (res) {
          selectionMetaRef.current = { epoch: res.bindingEpoch, token: res.bindingToken };
          mainPaneLiveRef.current = { ...mainPaneLiveRef.current, bindingEpoch: res.bindingEpoch, bindingToken: res.bindingToken };
          setMainBindingEpoch(res.bindingEpoch);
        }
        return res;
      },
    });
    const registeredMain = getMainConversationPane() as Record<string, unknown> | null;
    if (registeredMain && !registeredMain.disposed) {
      registeredMain.abortReads = (reason?: string) => conversation.abortDisplayReads(reason || "页面已进入后台");
      registeredMain.clearAttachments = () => clearMainDraftAttachments();
    }
    return unregister;
  }, [clearMainDraftAttachments, conversation]);
  const [queueEditRecoveryTick, setQueueEditRecoveryTick] = useState(0);
  useEffect(() => approval.subscribeQueueEditRecovery(() => setQueueEditRecoveryTick(v => v + 1)), [approval]);
  const [failedRecoveries, setFailedRecoveries] = useState<readonly ExtendedFailedInputRecoveryRecord[]>([]);
  const [restoringRecoveryIds, setRestoringRecoveryIds] = useState<ReadonlySet<string>>(() => new Set());
  const failedRecoveryTargetKey = creating ? NEW_CHAT_DRAFT_KEY : selectedThreadId;
  useEffect(() => {
    if (!authState.authenticated || !failedRecoveryTargetKey) {
      setFailedRecoveries(prev => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    const refreshRecoveries = () => {
      void composer
        .listFailedRecoveries(creating ? null : selectedThreadId)
        .then(list => {
          if (!cancelled) setFailedRecoveries(prev => (prev.length === 0 && list.length === 0 ? prev : list));
        })
        .catch(() => {
          if (!cancelled) setFailedRecoveries(prev => (prev.length === 0 ? prev : []));
        });
    };
    refreshRecoveries();
    const unsub = composer.subscribeFailedRecoveries(refreshRecoveries);
    return () => {
      cancelled = true;
      unsub();
    };
  }, [authScopeKey, authState.authenticated, composer, creating, failedRecoveryTargetKey, selectedThreadId]);
  const rawThreadFastMode = (threadSlice?.thread as Record<string, unknown> | undefined)?.fastMode;
  // 按 6072e9be6 恢复（LP-0027）：缺失会话状态同步提供给 auxBusinessReadOnly、useWorkspaceRootAux（阻断后台 Skills 预热）与 mainThreadReadOnly。
  const mainThreadMissing = Boolean(
    !creating &&
      selectedThreadId &&
      (missingThreadId === selectedThreadId || (threadLoadError?.threadId === selectedThreadId && isMissingThreadError({ message: threadLoadError.message }))),
  );
  const mainThreadMissingChecking = Boolean(!creating && selectedThreadId && loadingThreadId === selectedThreadId && !threadSlice?.thread);
  const auxBusinessReadOnly = useMemo(
    () =>
      resolveMainPaneReadOnly({
        authenticated: authState.authenticated,
        authReadOnly: authState.readOnly,
        creating,
        selectedThreadId,
        thread: (threadSlice?.thread as Readonly<Record<string, unknown>> | null) ?? null,
        externalWriter: threadSlice?.externalWriter === true,
        missingThread: mainThreadMissing,
        isProtocolThreadReadOnly: tid => isProtocolThreadReadOnly(tid) === true,
      }),
    [authState.authenticated, authState.readOnly, creating, mainThreadMissing, selectedThreadId, threadSlice?.externalWriter, threadSlice?.thread],
  );
  const expandComposerForQuoteRef = useRef<((opts?: { readonly expandApproval?: boolean }) => void) | null>(null);
  const handleRegisterExpandComposerForQuote = useCallback((fn: ((opts?: { readonly expandApproval?: boolean }) => void) | null) => {
    expandComposerForQuoteRef.current = fn;
  }, []);
  const aux = useWorkspaceRootAux({
    ownerKey: OWNER,
    authenticated: authState.authenticated,
    connected: activeConnected,
    readOnly: auxBusinessReadOnly,
    // 后台提示词优化完成须区分设备级只读与当前会话只读，并核对原会话删/只读/在途回执与真实目标键，避免切到只读会话或切换微任务误取消/串写。
    deviceReadOnly: authState.readOnly,
    deviceId: authState.deviceId || null,
    isThreadDeleted: tid => workspaceStores.sidebar.getState().isThreadDeleted(tid, authState.deviceId || undefined),
    isThreadReadOnly: tid => isPromptOptimizationThreadReadOnly(tid, authState.readOnly),
    hasPendingReceiptForThread: tid => Boolean(workspaceStores.receipt.getState().getPendingForTarget(OWNER, buildReceiptTargetKey({ threadId: tid }))),
    getActiveTargetKey: () => (activeComposerTargetRef.current.creating ? NEW_CHAT_DRAFT_KEY : activeComposerTargetRef.current.threadId),
    metricsActive: activeRoute === "sessions" && transportConnected,
    isRunning,
    creating,
    selectedThreadId,
    selectedProjectId,
    activeBackend,
    activeInstanceId,
    selectedModelId: modelState.selectedId,
    modelCatalog: modelState.catalogMeta,
    rememberedNewChat,
    codexCreationDefaults,
    onRememberNewChat: rememberNewChatSettings,
    capabilities: authState.capabilities,
    updateDraft,
    composer,
    approval,
    transport,
    showNotice,
    saveSharedSettings,
    refreshSharedSettings,
    // 按 v0.1.3 基线还原（UIP-0218）：透传共享设置已保存的 promptOptimization 与就绪状态，驱动设置弹窗回显已存配置与默认系统提示词。
    sharedSettingsReady: sharedSettingsSnap.ready,
    sharedPromptOptimization: sharedSettingsSnap.settings.promptOptimization,
    isAndroidContainer,
    authScope: authScopeKey,
    threadFastMode: typeof rawThreadFastMode === "boolean" ? rawThreadFastMode : activeCreatedHandover?.fastMode,
    // TC-01 修复：早期实时事件（如 turn/started / status）可能先于 /api/read/thread 创建不含 permissionMode 的局部 threadSlice.thread，
    // 因此交接权限直接从 currentCreatedHandover 透传，直至 threadMeta.permissionMode 真实到达或切离会话后再自动让权。
    handoverPermissionMode: currentCreatedHandover?.permissionMode,
    threadMeta: (threadSlice?.thread as Record<string, unknown> | undefined) ?? null,
    // 按 v0.1.3 基线还原（UIP-0167）：透传当前会话轮次记录供 useWorkspaceRootAux 推导工具耗时与压缩耗时（桌面与手机共用）。
    threadTurns: creating ? undefined : (threadSlice?.turns as readonly Readonly<Record<string, unknown>>[] | undefined),
    threadMissing: mainThreadMissing,
    threadMissingChecking: mainThreadMissingChecking,
    // 按 6072e9be6 恢复（LP-0251）：旧位置 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:3827-3838
    // Fast 开关保存失败时通过 reloadThread 核对服务端会话详情。
    onReloadThread: threadId => conversation.reloadThread(threadId),
    composerEditorHandleRef,
    // 按 6072e9be6 恢复（LP-0476）：Reader 代码/Diff/文件引用成功后展开审批紧凑态与折叠输入区。
    onExpandComposerForQuote: opts => expandComposerForQuoteRef.current?.(opts),
    isDraftRebinding: () => draftRebindingRef.current,
  });

  useLayoutEffect(() => {
    if (useReaderStore.getState().activeScopeKey !== activeScopeKey) {
      useReaderStore.getState().setActiveSessionScope(activeScopeKey);
    }
  }, [activeScopeKey]);

  // 按 6072e9be6 恢复（LP-0733）：旧位置 assets/harness/features/sidebar/filters.js:12-32,47-82；
  // 从当前授权 scope 的共享设置派生侧栏实例筛选，并支持旧版单选类型字符串迁移。
  const effectiveSessionFilter = useMemo(() => {
    const scopeMatched = !sharedSettingsSnap.scope || !sharedSettingsScopeKey || sharedSettingsSnap.scope === sharedSettingsScopeKey;
    const rawFilter = scopeMatched ? (sharedSettingsSnap.settings.sessionFilter as string | readonly string[] | undefined) : "all";
    return normalizeInstanceFilter(rawFilter, sessionInstances);
  }, [sessionInstances, sharedSettingsScopeKey, sharedSettingsSnap]);

  // 按 v0.1.3 基线还原（UIP-0092 / UIP-0107 / UIP-0108）：同步共享设置快照（projectThreadLimit 与 settings.newChat 记忆）。
  useEffect(() => {
    const syncSharedSettings = () => {
      const snap = runtime.settingsRuntimeBridge.sharedSettings.getSnapshot();
      setSharedSettingsSnap(snap);
      const sharedLimit = snap.settings.projectThreadLimit;
      const fallbackLimit = runtime.settingsRuntimeBridge.appearance.getState().projectThreadLimit;
      workspaceStores.sidebar.getState().setProjectThreadLimit(typeof sharedLimit === "number" ? sharedLimit : fallbackLimit);
    };
    syncSharedSettings();
    return runtime.settingsRuntimeBridge.sharedSettings.subscribe(syncSharedSettings);
  }, [runtime.settingsRuntimeBridge]);

  useEffect(() => {
    return () => {
      draftSaverRef.current?.cancel({ resetComposing: true });
    };
  }, [authState.authenticated, creating, selectedThreadId]);

  useEffect(() => {
    if (!authState.authenticated || !draftDirtyRef.current) return;
    draftSaverRef.current?.schedule();
  }, [authState.authenticated, creating, selectedThreadId]);

  const initialDraftRestoredKeyRef = useRef<string | null>(null);
  // 按 6072e9be6 恢复（LP-0679 / LP-0572）并补齐新建页刷新恢复：冷加载或刷新回到 #thread=<id> 或新建会话页（$new）时主动恢复已落盘草稿，避免写盘后刷新输入框为空。
  useEffect(() => {
    if (!authState.authenticated || !authScopeKey) {
      initialDraftRestoredKeyRef.current = null;
      return;
    }
    const isNewChatTarget = creating && !selectedThreadId;
    if (!isNewChatTarget && (creating || !selectedThreadId)) return;
    const restoreTargetId = isNewChatTarget ? null : selectedThreadId;
    const restoreKey = `${authScopeKey}:${restoreTargetId ?? NEW_CHAT_DRAFT_KEY}`;
    if (initialDraftRestoredKeyRef.current === restoreKey) return;
    initialDraftRestoredKeyRef.current = restoreKey;
    const startScope = authScopeRef.current;
    const startEpoch = selectionMetaRef.current.epoch;
    let cancelled = false;
    const loadDraftPromise = isNewChatTarget ? composer.loadDraft(null) : composer.loadDraft(selectedThreadId);
    void loadDraftPromise
      .then(loaded => {
        if (cancelled || !loaded || isComposerDraftEmpty(loaded)) return;
        if (authScopeRef.current !== startScope || selectionMetaRef.current.epoch !== startEpoch) return;
        const currentSelectedId = workspaceStores.session.getState().selectedThreadId;
        if (restoreTargetId === null) {
          if (!draftContextRef.current.creating || currentSelectedId) return;
        } else if (draftContextRef.current.creating || currentSelectedId !== restoreTargetId) {
          return;
        }
        if (draftDirtyRef.current || !isComposerDraftEmpty(draftRef.current) || inlineOpRef.current.editId || aux.editingQueued) return;
        applyMainDraft({ ...EMPTY_COMPOSER_DRAFT, ...stripPersistedDraftMeta(loaded as unknown as Record<string, unknown>) }, { dirty: false });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [applyMainDraft, authScopeKey, authState.authenticated, aux.editingQueued, composer, creating, selectedThreadId]);

  // 按 6072e9be6 恢复（LP-0031）：加载侧边会话期间若用户点击或聚焦回主会话区，立即撤销延迟聚焦令牌防止迟到抢焦。
  useEffect(() => {
    if (typeof document === "undefined") return;
    const cancelIfMainArea = (event: Event) => {
      const target = event.target as Node | null;
      const mainRoot = document.querySelector("main.conversation");
      if (target && mainRoot?.contains(target)) {
        pendingSideFocusRef.current.cancel();
      }
    };
    document.addEventListener("pointerdown", cancelIfMainArea, true);
    document.addEventListener("focusin", cancelIfMainArea, true);
    return () => {
      document.removeEventListener("pointerdown", cancelIfMainArea, true);
      document.removeEventListener("focusin", cancelIfMainArea, true);
    };
  }, []);

  // 按 6072e9be6 恢复（LP-0127）：pagehide / visibilitychange(hidden) 挂起前同步冲刷 300ms 防抖窗内脏草稿，未改动零写入。
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const onPageHide = () => flushDirtyDraftNow();
    const onVisibilityChange = () => {
      if (document.hidden) flushDirtyDraftNow();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [flushDirtyDraftNow]);

  const { clearQueuedEditMeta, resetNewChatDraftAux } = aux;

  useEffect(() => {
    // 慢回执（pending -> completed）经 pollPendingReceipt 结案时同步清理仍匹配的实时输入区草稿与附件，
    // 防止新建或续发走慢回执切入会话后旧文字与图片/视频/文件附件残留在输入框中；用户等待期间改稿则保留不误清。
    composer.setRuntimeHooks({
      onClearSubmittedDraft: params => {
        if (params.ownerKey !== OWNER) return;
        const current = activeComposerTargetRef.current;
        const matchesTarget = params.creating
          ? current.creating || (Boolean(params.threadId) && current.threadId === params.threadId)
          : !current.creating && Boolean(params.threadId) && current.threadId === params.threadId;
        if (!matchesTarget) return;
        const matchesSubmitted = !params.submittedDraft || isMatchingSubmittedPendingDraft(draftRef.current, params.submittedDraft);
        const matchesStalePreSend =
          !draftDirtyRef.current && Boolean(params.stalePreSendDraft) && areDraftContentsEqual(draftRef.current, params.stalePreSendDraft!);
        if (!matchesSubmitted && !matchesStalePreSend) return;
        resetMainDraftImmediate();
        clearQueuedEditMeta();
        if (params.creating) resetNewChatDraftAux();
      },
    });
  }, [clearQueuedEditMeta, composer, resetMainDraftImmediate, resetNewChatDraftAux]);

  // 按 6072e9be6 恢复（LP-0638）：统一 5 秒延迟侧栏补拉与侧边菜单未读同步回调，供被动与显式已读共用。
  const handleDeferredSidebarReload = useCallback(() => {
    void sidebar.loadSidebar({ cursor: null, fresh: true, resourcePriority: "background" }).catch(() => {});
  }, [sidebar]);
  const clearSideMenuThreadUnread = useCallback(
    (readId: string) => {
      reader.markCachedSideThreadRead(readId);
      useWorkspaceAuxStore.getState().setSideMenu(state => {
        const prev = state.snapshot;
        if (
          !prev ||
          !prev.sideThreads.some(
            item => item.threadId === readId && (item.hasUnreadTurn === true || item.unread === true || item.displayStatus?.state === "unread"),
          )
        ) {
          return state;
        }
        return {
          ...state,
          snapshot: {
            ...prev,
            sideThreads: prev.sideThreads.map(item =>
              item.threadId === readId
                ? {
                    ...item,
                    unread: false,
                    hasUnreadTurn: false,
                    ...(item.displayStatus?.state === "unread" ? { displayStatus: null } : {}),
                  }
                : item,
            ),
          },
        };
      });
    },
    [reader],
  );

  const switchSessionView = useCallback(
    async (opts: {
      readonly thread?: SidebarThreadEntry;
      readonly projectId?: string | null;
      readonly replaceHistory?: boolean;
      readonly retainDraft?: boolean;
      readonly force?: boolean;
      readonly focus?: boolean;
      readonly throwOnLoadError?: boolean;
    }) => {
      setActiveRoute("sessions");
      // 按 6072e9be6 恢复（LP-0019）：切换会话或新建页时校验通知归属，失效归属通知自动淡出收起。
      syncNoticeOwner();
      const threadId = opts.thread?.id ?? null;
      // 按 6072e9be6 恢复（LP-0253 / C2-0731）：整页侧边创建阻断期间通知/侧栏切至其他会话，立即解除等待面板与 workspace.inert，
      // 将原事务置 autoOpen=false 并持久化，replaceState 剥离 sideCreationHistoryKey 且不调用 history.back()。
      if (sideCreationTxRef.current) {
        sideCreationTxRef.current.dismissForNavigation(threadId);
      }
      const sameRelatedView = !relatedSessionView || relatedSessionView.threadId === threadId;
      const isReclickingActiveThread = Boolean(threadId && !creating && threadId === selectedThreadId);
      // 切往其他已有会话（如手机侧边返回父会话）时延至 selectAndLoadThread 与 selectedThreadId 同步提交时再清除 relatedSessionView，
      // 避免异步 loadDraft 期间提前清空 relatedSessionView 造成菜单短暂解除覆盖露出空子会话快照。
      if (relatedSessionView && relatedSessionView.threadId !== threadId && (!threadId || isReclickingActiveThread)) {
        setRelatedSessionView(null);
      }
      const activeSliceAtClick = threadId ? workspaceStores.threadLive.getState().byThreadId[threadId] : null;
      if (
        !opts.force &&
        shouldUseActiveThreadFastPath({
          isReclickingActiveThread,
          sameRelatedView,
          threadId: threadId ?? "",
          slice: activeSliceAtClick,
        })
      ) {
        syncThreadHash(threadId!, { replace: opts.replaceHistory === true });
        // 用户要求当前会话再次点击也能立即清除蓝点（含 OPT-017 手动标记未读的会话）；
        // 同一会话的快速路径不会重新读取详情，因此这里显式解除手动未读保护并复用已读提交。（LP-0576 / LP-0039 / LP-0325 按 6072e9be6 恢复）
        if (!isThreadSliceActive(activeSliceAtClick)) {
          void conversation.reportThreadRead(threadId!, {
            opened: true,
            clearManualUnreadHold: true,
            onDeferredSidebarReload: handleDeferredSidebarReload,
            onMarkedRead: clearSideMenuThreadUnread,
          });
        }
        return;
      }
      if (!isReclickingActiveThread) {
        flushDirtyDraftNow();
        pendingSideFocusRef.current.cancel();
        const nextEpoch = selectionMetaRef.current.epoch + 1;
        selectionMetaRef.current = { epoch: nextEpoch, token: `sel-${nextEpoch}` };
      }
      activeComposerTargetRef.current = {
        creating: !threadId,
        threadId,
        authEpoch: authState.authEpoch,
        authScope: authState.authScope,
        projectId: threadId ? null : (opts.projectId ?? null),
        backend: activeBackend,
        instanceId: activeInstanceId,
      };
      if (threadId) setCreating(false);
      else {
        // 按 6072e9be6 恢复（LP-0325）：旧位置 assets/harness/features/conversation/selection.js:149；切入新建会话时解除原会话手动未读保护。
        if (selectedThreadId) {
          workspaceStores.sidebar.getState().clearManualUnreadHold(selectedThreadId, authState.authScope || undefined);
        }
        workspaceStores.receipt.getState().resetOwnerRequests(OWNER);
        workspaceStores.syncFromCoreState({ selectedThreadId: null });
        syncNoticeOwner();
        setCreating(true);
        setSelectedProjectId(opts.projectId ?? null);
        if (!selectedThreadId) {
          rememberReadingPosition(null, { allowClear: true });
        }
        if (!opts.retainDraft) {
          setCreationResetToken(v => v + 1);
          resetNewChatDraftAux();
        }
        if (!opts.replaceHistory) syncNewChatHash();
      }
      // 按 6072e9be6 恢复（LP-0208 / LP-0042 / LP-0070 / LP-0030）：同会话再次选择补读或原生添加文件夹 retainDraft 已在新建页时保留编辑器未落盘草稿，
      // 仅在真正切换会话/新建页时从磁盘加载目标草稿，并经 runGuardedSessionSwitch 以 selectionEpoch 世代守卫隔离异步 loadDraft 与后续 selectAndLoadThread，
      // 防止快速连切 A -> B 时慢会话 A 的草稿或详情覆盖新会话 B。
      const switchEpoch = selectionMetaRef.current.epoch;
      let loadedDraftForFocus = draftRef.current;
      const keepCurrentNewChatDraft = Boolean(opts.retainDraft && !threadId && creating);
      const shouldLoadDraft = !keepCurrentNewChatDraft && shouldReloadDraftOnSessionSwitch(isReclickingActiveThread);
      const switchedThread = !isReclickingActiveThread;
      if (!isReclickingActiveThread) {
        const warmTurnsAtClick = Boolean(!threadId || (activeSliceAtClick && activeSliceAtClick.turns.length > 0));
        mainSessionRevealGate.beginSwitch(threadId, { alreadyWarm: warmTurnsAtClick });
      }
      if (shouldLoadDraft) {
        draftRebindingRef.current = true;
        if (authScopeKey) {
          initialDraftRestoredKeyRef.current = `${authScopeKey}:${threadId ?? NEW_CHAT_DRAFT_KEY}`;
        }
      }
      const applyLoadedDraft = (loaded: unknown) => {
        loadedDraftForFocus = loaded ? { ...EMPTY_COMPOSER_DRAFT, ...stripPersistedDraftMeta(loaded as Record<string, unknown>) } : EMPTY_COMPOSER_DRAFT;
        if (selectionMetaRef.current.epoch === switchEpoch) {
          draftRebindingRef.current = false;
        }
        applyMainDraft(loadedDraftForFocus, { dirty: false, bumpRebindSeq: true });
      };
      const syncDraftLookup = shouldLoadDraft && typeof composer.peekDraftSync === "function" ? composer.peekDraftSync(threadId) : { hit: false, record: null };
      if (shouldLoadDraft && syncDraftLookup.hit) {
        draftDirtyRef.current = false;
        applyLoadedDraft(syncDraftLookup.record);
      }
      const stayedCurrent = await runGuardedSessionSwitch({
        getEpoch: () => selectionMetaRef.current.epoch,
        switchEpoch,
        loadDraft:
          shouldLoadDraft && !syncDraftLookup.hit
            ? async () => {
                draftDirtyRef.current = false;
                return composer.loadDraft(threadId).catch(() => null);
              }
            : null,
        applyDraft: applyLoadedDraft,
        afterDraftFocus: () =>
          orchestrateSessionSwitchPromptFocusSync({
            switchedThread: switchedThread && opts.replaceHistory !== true,
            isCreating: !threadId,
            focus: opts.focus,
            restoreQueuedEdit: () => {
              if (!threadId || selectionMetaRef.current.epoch !== switchEpoch) return;
              const queuedDraft = approval.getQueuedEditRecoveryState(threadId) as { readonly text?: string } | null;
              if (queuedDraft && typeof queuedDraft.text === "string" && queuedDraft.text.length > 0) {
                loadedDraftForFocus = { ...loadedDraftForFocus, text: queuedDraft.text };
              }
            },
            requestPromptEndFocus: () => {
              if (selectionMetaRef.current.epoch !== switchEpoch) return;
              promptEndFocusLatestRef.current = {
                threadId,
                scope: authState.authScope || "",
                text: loadedDraftForFocus.text || "",
                hasInlineTokens: Boolean(
                  loadedDraftForFocus.skills.length ||
                    loadedDraftForFocus.fileMentions.length ||
                    loadedDraftForFocus.inlineQuotes.length ||
                    loadedDraftForFocus.goalMode ||
                    loadedDraftForFocus.scheduledAtMs,
                ),
                isAndroidContainer,
                isDesktopClient,
              };
              const promptEndFocus = promptEndFocusRef.current;
              if (promptEndFocus) {
                queueMicrotask(() => {
                  if (selectionMetaRef.current.epoch === switchEpoch) promptEndFocus.request();
                });
              }
            },
            canTakeFocus: () => selectionMetaRef.current.epoch === switchEpoch,
            focusNewChatEnd: () => {
              if (opts.replaceHistory === true || selectionMetaRef.current.epoch !== switchEpoch) return;
              promptEndFocusLatestRef.current = {
                threadId: null,
                scope: authState.authScope || "",
                text: loadedDraftForFocus.text || "",
                hasInlineTokens: Boolean(
                  loadedDraftForFocus.skills.length ||
                    loadedDraftForFocus.fileMentions.length ||
                    loadedDraftForFocus.inlineQuotes.length ||
                    loadedDraftForFocus.goalMode ||
                    loadedDraftForFocus.scheduledAtMs,
                ),
                isAndroidContainer,
                isDesktopClient,
              };
              const promptEndFocus = promptEndFocusRef.current;
              if (promptEndFocus) {
                queueMicrotask(() => {
                  if (selectionMetaRef.current.epoch === switchEpoch) promptEndFocus.request();
                });
              }
            },
          }),
        selectAndLoadThread: opts.thread
          ? async () => {
              const targetThread = opts.thread!;
              if (isReclickingActiveThread) {
                // 用户要求当前会话再次点击也能立即清除蓝点（含 OPT-017 手动标记未读的会话）；显式解除手动未读保护并携带 opened: true 提交已读。（LP-0576 / LP-0039 / LP-0325 按 6072e9be6 恢复）
                const activeSlice = workspaceStores.threadLive.getState().byThreadId[targetThread.id];
                if (!isThreadSliceActive(activeSlice)) {
                  void conversation.reportThreadRead(targetThread.id, {
                    opened: true,
                    clearManualUnreadHold: true,
                    onDeferredSidebarReload: handleDeferredSidebarReload,
                    onMarkedRead: clearSideMenuThreadUnread,
                  });
                }
              }
              setThreadLoadError(null);
              setMissingThreadId(null);
              setLoadingThreadId(targetThread.id);
              const backend = inferConversationBackend(targetThread.backend, targetThread.id);
              const settleTarget = () => {
                setLoadingThreadId(prev => (prev === targetThread.id ? null : prev));
              };
              await conversation.selectAndLoadThread(targetThread.id, {
                backend,
                instanceId: targetThread.instanceId,
                replaceHistory: opts.replaceHistory,
                onSettled: settleTarget,
              });
            }
          : null,
        onLoadError: err => {
          if (!opts.thread) return;
          if (isMissingThreadError(err, opts.thread.id)) {
            // 按 6072e9be6 恢复（LP-0013 / LP-0027）：缺失会话记录 missingThreadId 阻断后台 Skills 预热，不残留通用加载失败框。
            setMissingThreadId(opts.thread.id);
            return;
          }
          // S5：历史加载失败仅在正文内渲染无框错误状态块，不再弹出多余红色底部 Toast
          const msg = err instanceof Error ? err.message : "加载会话失败";
          const errorCode = isSessionStoreSyncingError(err) ? SESSION_STORE_SYNCING_ERROR_CODE : null;
          setThreadLoadError({ threadId: opts.thread.id, message: msg, errorCode });
        },
        throwOnLoadError: opts.throwOnLoadError,
        onFinally: () => {
          mainSessionRevealGate.markMainThreadSettled(opts.thread?.id);
          setLoadingThreadId(prev => (prev === opts.thread?.id ? null : prev));
        },
      });
      if (stayedCurrent && !opts.thread) {
        setThreadLoadError(null);
      }
    },
    [
      activeBackend,
      activeInstanceId,
      authState.authEpoch,
      authState.authScope,
      composer,
      conversation,
      creating,
      effectiveIsMobile,
      flushDirtyDraftNow,
      isAndroidContainer,
      resetNewChatDraftAux,
      selectedThreadId,
    ],
  );

  const readLiveSelectedThreadId = useCallback(() => workspaceStores.session.getState().selectedThreadId, []);
  useThreadHashHistorySync({
    active: authState.authenticated && authState.phase === "connected",
    authScope: authState.authScope,
    creating,
    selectedThreadId,
    selectedProjectId,
    activeTargetRef: activeComposerTargetRef,
    getLiveSelectedThreadId: readLiveSelectedThreadId,
    onSwitchSessionView: switchSessionView,
  });

  // 阶段 2-3：主会话历史数据经 React commit 绘制落位后再放行主次揭示门控，避免定时消息/关联会话/后台任务/技能请求抢占首屏正文绘制主线程。
  useEffect(() => {
    if (creating || !selectedThreadId) return;
    if (loadingThreadId === selectedThreadId) return;
    if (threadSlice?.thread?.id === selectedThreadId) {
      mainSessionRevealGate.markMainThreadSettled(selectedThreadId);
    }
  }, [creating, loadingThreadId, selectedThreadId, threadSlice?.thread?.id]);

  // 按 6072e9be6 恢复（LP-0019）：会话、路由或授权域变更落地后再校验一次通知归属，避免切换前旧 selectedThreadId 尚未更新时漏收起。
  useEffect(() => {
    syncNoticeOwner();
  }, [activeRoute, authState.authEpoch, authState.authScope, creating, selectedThreadId]);

  const handleSelectRoute = useCallback(
    async (nextRoute: MainNavRouteId): Promise<boolean> => {
      if (nextRoute === activeRoute) return true;
      // 对齐 6072e9be6 main-navigation.js:211-229：仅当离开守卫返回 Promise（如存在未保存 API 子页异步确认框）时才 await，
      // 同步返回 true 时在同一事件批次内直接提交 setActiveRoute，消除微任务拆批造成的退场后残留帧与底层工作区单帧显隐闪烁。
      if (leaveGuardRef.current) {
        const guardResult = leaveGuardRef.current();
        const allowed = guardResult && typeof (guardResult as PromiseLike<boolean>).then === "function" ? await guardResult : Boolean(guardResult);
        if (!allowed) return false;
      }
      setActiveRoute(nextRoute);
      syncNoticeOwner();
      return true;
    },
    [activeRoute],
  );

  // 按 6072e9be6 恢复（LP-0017）：旧位置 assets/harness/features/composer/drafts.js:286；同步判断指定会话是否存在未发送草稿供侧栏 10s/4s 下沉保护。
  const checkThreadHasUnsentDraft = useCallback(
    (threadId: string): boolean => {
      if (!threadId) return false;
      if (!creating && selectedThreadId === threadId) return hasUnsentDraftPayload(draftRef.current);
      return readStoredThreadHasUnsentDraft(threadId, authScopeKey);
    },
    [authScopeKey, creating, selectedThreadId],
  );

  // 按 6072e9be6 恢复（LP-0002 / LP-0014 / LP-0017 / LP-0019 / LP-0844 / LP-0042 / LP-0651）：向运行时总装桥接会话页切换、原生添加文件夹等待、选择版本号、延迟取回草稿刷新、通知跳转打开、草稿保存探测、确认弹窗与底部跟随态。
  useEffect(() => {
    runtime.controllers.runtimeUiBridge.setHandlers({
      showConversationPage: () => handleSelectRoute("sessions"),
      // 按 6072e9be6 恢复（selection.js:557-612 & thread-deletion.js:89）：
      // 可写模式删除当前主会话后进入新建会话态（projectId:null 重置为「不在项目中工作」、focus:false 不抢焦、不收起手机侧栏）；
      // 只读或 startNew:false 时清理选中会话、creating、报错/缺失状态与关联视图，停留在纯欢迎空态。
      showWelcome: opts => {
        if (opts?.startNew) {
          setThreadLoadError(null);
          setMissingThreadId(null);
          void switchSessionView({
            projectId: null,
            focus: false,
            replaceHistory: opts.clearHash === true,
          });
          if (opts.clearHash === true) {
            syncNewChatHash({ replace: true });
          }
          return;
        }
        activeComposerTargetRef.current = {
          creating: false,
          threadId: null,
          authEpoch: authState.authEpoch,
          authScope: authState.authScope,
          projectId: null,
          backend: activeBackend,
          instanceId: activeInstanceId,
        };
        setRelatedSessionView(null);
        setCreating(false);
        setThreadLoadError(null);
        setMissingThreadId(null);
        workspaceStores.receipt.getState().resetOwnerRequests(OWNER);
        workspaceStores.syncFromCoreState({ selectedThreadId: null });
        syncNoticeOwner();
        if (opts?.clearHash === true) {
          syncNewChatHash({ replace: true });
        }
      },
      openNativeProject: async projectId => {
        await switchSessionView({ projectId, retainDraft: true });
      },
      getSelectionVersion: () => selectionMetaRef.current.epoch,
      onApplyWithdrawnDraft: (threadId, mergedDraft, opts) => {
        if (creating || selectedThreadId !== threadId) return;
        updateDraft(prev => ({
          ...prev,
          ...(mergedDraft as unknown as Partial<ComposerDraftPayload>),
        }));
        clearQueuedEditMeta();
        if (opts?.interactive) {
          focusPromptEditorAtEnd(composerEditorHandleRef.current);
        }
      },
      // 按 6072e9be6 恢复（LP-0521 / LP-0572）：旧位置 assets/harness/features/composer/draft-restore.js:440-486
      // 放弃等待或 404 确认失败后，仅当当前槽位匹配、不在编辑态且当前草稿为空或同内容时直接恢复到输入框。
      onAutoRestoreDraft: (threadId, nextDraft) => {
        const matchesView = threadId === null ? creating : !creating && selectedThreadId === threadId;
        if (!matchesView) return "inactive";
        if (inlineOpRef.current.editId || aux.editingQueued) return "blocked";
        const incoming = nextDraft as unknown as ComposerDraftPayload;
        const existing = draftRef.current;
        if (!isComposerDraftEmpty(existing) && !matchingDraft(existing, incoming as unknown as Record<string, unknown>)) return "blocked";
        applyMainDraft({ ...EMPTY_COMPOSER_DRAFT, ...incoming }, { dirty: true });
        return "applied";
      },
      selectNotificationThread: async threadId => {
        const latestSidebar = useSessionStore.getState().sidebar;
        const known =
          latestSidebar?.threads?.find(item => item.id === threadId) ??
          latestSidebar?.pinned?.find(item => item.id === threadId) ??
          latestSidebar?.projects?.flatMap(p => p.threads ?? []).find(item => item.id === threadId);
        await switchSessionView({
          thread: known ?? { id: threadId, title: "会话" },
        });
      },
      rememberCurrentDraft: () => {
        if (!authState.authenticated) return;
        const tid = creating ? null : selectedThreadId;
        draftDirtyRef.current = false;
        void composer.saveDraft(tid, draftRef.current).catch(() => {});
      },
      hasUnsentDraft: checkThreadHasUnsentDraft,
      confirmAction: requestProtocolConfirm,
      isFollowingMessages: threadId => (selectedThreadId === threadId ? (mainScrollAnchorRef.current?.getState().autoFollow ?? true) : true),
      focusPromptEditor: () => {
        composerEditorHandleRef.current?.focus?.();
      },
    });
    return () => {
      runtime.controllers.runtimeUiBridge.setHandlers({
        showConversationPage: null,
        showWelcome: null,
        openNativeProject: null,
        getSelectionVersion: null,
        onApplyWithdrawnDraft: null,
        onAutoRestoreDraft: null,
        selectNotificationThread: null,
        rememberCurrentDraft: null,
        hasUnsentDraft: null,
        confirmAction: null,
        isFollowingMessages: null,
        focusPromptEditor: null,
      });
    };
  }, [
    activeBackend,
    activeInstanceId,
    authState.authEpoch,
    authState.authScope,
    authState.authenticated,
    aux.editingQueued,
    checkThreadHasUnsentDraft,
    clearQueuedEditMeta,
    composer,
    creating,
    handleSelectRoute,
    requestProtocolConfirm,
    runtime.controllers.runtimeUiBridge,
    selectedThreadId,
    switchSessionView,
    updateDraft,
    workspaceStores,
  ]);

  useEffect(() => {
    if (authState.authenticated && authState.phase === "connected") {
      runtime.controllers.notificationOpen.drainPending();
    }
  }, [authState.authenticated, authState.phase, runtime.controllers.notificationOpen]);

  const handleSubmitPrompt = useCallback(
    async (payload: PromptSubmitPayload) => {
      const preflight = evaluateMainPromptSubmitPreflight({
        payload,
        creating,
        selectedThreadId,
        selectedProjectId,
        activeBackend,
        activeInstanceId,
        activeConnected,
        backendConnectedNow: resolveBackendConnected(activeBackend),
        transportConnected: sessionTransportConnected === true,
        compactionLocked: compactionLockedRef.current || Boolean(!creating && selectedThreadId && isProtocolCompactionLocked(selectedThreadId)),
        editingQueued: aux.editingQueued,
        goalCtxNow: goalComposerReasonContextRef.current,
        goalComposerAllowedBySession: authState.capabilities.goalComposer !== false,
        showNotice,
      });
      if (preflight.blocked) return;
      const { goalCapabilitySupported } = preflight;
      const sentTarget: ComposerSendTarget = {
        creating,
        threadId: creating ? null : selectedThreadId,
        authEpoch: authState.authEpoch,
        authScope: authState.authScope,
        projectId: creating ? selectedProjectId : null,
        backend: activeBackend,
        instanceId: activeInstanceId,
      };
      const activeQueueAnchors =
        Array.isArray(draftRef.current.queueInsertBeforeIds) && draftRef.current.queueInsertBeforeIds.length > 0
          ? draftRef.current.queueInsertBeforeIds
          : aux.queueInsertBeforeIds;
      const submitScopeMatched = !sharedSettingsSnap.scope || !sharedSettingsScopeKey || sharedSettingsSnap.scope === sharedSettingsScopeKey;
      const submitPreferredSendMode = normalizeSessionSendMode(submitScopeMatched ? sharedSettingsSnap.settings.sessionSendMode : "queue") as "queue" | "steer";
      const submitDraft = buildMainSubmitDraftPayload({
        payload,
        creating,
        activeBackend,
        capabilities: authState.capabilities,
        explicitPermissionMode: aux.explicitDraftPermissionMode,
        queueInsertBeforeIds: activeQueueAnchors,
        preferredSendMode: submitPreferredSendMode,
        editingQueued: aux.editingQueued,
        fastModeEnabled: Boolean(aux.fastMode?.enabled && !aux.fastMode?.disabled),
        compacting: compactionInProgressRef.current,
      });
      let livePending = workspaceStores.receipt.getState().getPendingForTarget(OWNER, mainTargetKey);
      const bannerOpts = { currentDeviceId: authState.deviceId || null, backend: activeBackend };
      // 按 6072e9be6 恢复（UI-023 / composer.js:124 receiptInView）：发前待确认回执门禁必须与顶部可见回执横幅同源；
      // 若存在滞留于隐藏防闪现期的慢回执且当前已无在途发送锁，先即时轮询核对一次（已结案则当场放行，未结案则推进为可见横幅），消除「无横幅却报待确认回执」死锁。
      if (livePending && livePending.state !== "failed" && !isPendingReceiptVisibleInBanner(livePending, bannerOpts)) {
        const liveActivity = workspaceStores.receipt.getState().getActivityForTarget(OWNER, mainTargetKey);
        if (!liveActivity.sending && !liveActivity.busy && livePending.receiptId) {
          await composer.pollPendingReceipt(OWNER, livePending.receiptId, { threadId: creating ? null : selectedThreadId }).catch(() => {});
          livePending = workspaceStores.receipt.getState().getPendingForTarget(OWNER, mainTargetKey);
        }
      }
      const effectiveHasPendingReceipt = isPendingReceiptVisibleInBanner(livePending, bannerOpts);
      const attachmentsLoadingNow = draftRef.current.attachments.some(att => {
        const rec = att as { readonly loading?: boolean; readonly status?: string };
        return rec.loading === true || rec.status === "loading";
      });
      // 按 6072e9be6 恢复（LP-0540 / LP-0405 / LP-0087 / LP-0488）：经 buildMainSubmitMessageInput 透传发前门禁（含 instanceEnabled/deleting/permissionsSaving/goalSupported）与新建预读参数。
      const submittedDraftSnapshot = draftRef.current;
      const transitionToCreatedThread = (createdThreadId: string, acceptedPermissionMode?: string | null): Promise<unknown> => {
        const handoverBackend = sentTarget.backend ?? activeBackend;
        const handoverInstanceId = sentTarget.instanceId ?? activeInstanceId;
        activeComposerTargetRef.current = {
          creating: false,
          threadId: createdThreadId,
          authEpoch: sentTarget.authEpoch,
          authScope: sentTarget.authScope,
          projectId: null,
          backend: handoverBackend,
          instanceId: handoverInstanceId,
        };
        draftContextRef.current = { ...draftContextRef.current, creating: false, selectedThreadId: createdThreadId };
        initialDraftRestoredKeyRef.current = `${authScopeKey}:${createdThreadId}`;
        const latestSession = workspaceStores.session.getState();
        const latestSidebar = projectSidebarData(latestSession.sidebar);
        setPendingCreatedThread(
          buildPendingCreatedThreadHandover({
            threadId: createdThreadId,
            authEpoch: sentTarget.authEpoch,
            backend: handoverBackend,
            instanceId: handoverInstanceId,
            projectId: sentTarget.projectId,
            model: readNonEmptyString(submitDraft.model) ?? readNonEmptyString(payload.modelId),
            reasoningEffort: readNonEmptyString(submitDraft.reasoningEffort),
            fastMode:
              typeof submitDraft.fastMode === "boolean"
                ? submitDraft.fastMode
                : aux.fastMode?.visible && !aux.fastMode.loading
                  ? aux.fastMode.enabled
                  : undefined,
            // 用户要求（P0-3 & TC-01 + Claude 对齐）：优先采纳 create 回包服务端已确认的具体权限模式（覆盖冷刷新目录未就绪极速发送场景），
            // Claude 配置继承为 "configured" 时自动回退新建页具体展示权限，确保首个 /api/read/thread 未返回前绝不单帧闪回默认。
            permissionMode: resolveHandoverInitialPermissionMode({
              backend: handoverBackend,
              acceptedPermissionMode,
              capabilities: authState.capabilities as Record<string, boolean | undefined>,
              explicitDraftPermission: aux.explicitDraftPermissionMode,
              resolvedRememberedPermission: rememberedNewChat?.permissionMode ?? null,
              displayPermissionMode: readNonEmptyString(payload.permissionMode) ?? aux.permissionMode,
            }),
            submittedDraft: submittedDraftSnapshot,
            submittedText: payload.text,
            projects: latestSidebar.projects,
            instances: latestSession.instances,
          }),
        );
        resetNewChatDraftAux();
        setCreationResetToken(v => v + 1);
        setCreating(false);
        return conversation.selectAndLoadThread(createdThreadId, { backend: handoverBackend, instanceId: handoverInstanceId }).catch(() => {});
      };
      let acceptedHandled = false;
      const applyAcceptedSubmit = (accepted: {
        readonly status: "completed" | "queued";
        readonly action: SubmitMessageOutcome["action"];
        readonly threadId: string | null;
        readonly permissionMode?: string | null;
      }): void | Promise<unknown> => {
        if (acceptedHandled) return;
        acceptedHandled = true;
        const currentTarget = activeComposerTargetRef.current;
        const sameAuth = sentTarget.authEpoch === currentTarget.authEpoch && sentTarget.authScope === currentTarget.authScope;
        const autoSelectCreated = shouldAutoSelectCreatedThread(sentTarget, currentTarget, accepted);
        const draftUpdate = reconcileSubmitOutcomeDraftUpdate({
          sentTarget,
          currentTarget,
          outcome: { status: accepted.status },
          currentDraft: draftRef.current,
          submittedDraft: submittedDraftSnapshot,
        });
        setInlineErrorRevision(v => v + 1);
        if (accepted.action === "createScheduledMessage" && !sentTarget.creating && sentTarget.threadId) {
          void scheduledMsgCtrl.reloadScheduledMessages(sentTarget.threadId).catch(() => {});
        }
        // 用户要求（OPT-017）：发送新消息确认受理/入队后解除手动未读保护并清除本地未读蓝点。（LP-0545 按 6072e9be6 恢复）
        if (!sentTarget.creating && sentTarget.threadId) {
          if (accepted.status === "completed" && accepted.action === "send") {
            setAcceptedSendStart({ threadId: sentTarget.threadId, acceptedAtMs: Date.now() });
          }
          clearLocalThreadUnreadAfterSend(sentTarget.threadId, {
            scope: sentTarget.authScope || undefined,
            sidebarStore: workspaceStores.sidebar,
            sessionStore: workspaceStores.session,
            liveStore: workspaceStores.threadLive,
          });
          if (
            accepted.status === "completed" &&
            accepted.action !== "createScheduledMessage" &&
            workspaceStores.session.getState().selectedThreadId === sentTarget.threadId &&
            workspaceStores.threadLive.getState().byThreadId[sentTarget.threadId]?.windowMode === "detached"
          ) {
            void conversation.returnToLiveTail(sentTarget.threadId).catch(() => {});
          }
        }
        if (draftUpdate.action === "clear") {
          // 同步取消尚未触发的 300ms 防抖保存定时器并置空 draftRef，防止快捷键快速发送后旧草稿迟到反写存储。
          resetMainDraftImmediate();
          clearQueuedEditMeta();
        }
        if (sentTarget.creating && accepted.threadId && sameAuth) {
          const syncTask = autoSelectCreated ? transitionToCreatedThread(accepted.threadId, accepted.permissionMode) : undefined;
          void sidebar.loadSidebar({ fresh: true }).catch(() => {});
          return syncTask;
        }
      };
      flushDirtyDraftNow({ resetComposing: true });
      let outcome: SubmitMessageOutcome;
      try {
        outcome = await composer.submitMessage(
          buildMainSubmitMessageInput({
            ownerKey: OWNER,
            creating,
            threadId: creating ? null : selectedThreadId,
            projectId: creating ? (selectedProjectId ?? "") : undefined,
            backend: activeBackend,
            instanceId: activeInstanceId,
            instanceEnabled: !activeInstanceDisabled,
            capabilities: authState.capabilities,
            confirmClaudeProjectTrust: requestClaudeProjectTrust,
            draft: submitDraft,
            connected: activeConnected && resolveBackendConnected(activeBackend),
            deleting: selectedThreadDeleting,
            editingMessage: Boolean(inlineOpRef.current.editId),
            editingQueued: aux.editingQueued,
            fastSaving: aux.fastMode?.saving === true,
            permissionsSaving: aux.permissionSaving,
            hasPendingReceipt: effectiveHasPendingReceipt,
            attachmentsLoading: attachmentsLoadingNow,
            quotaLimited: (threadSlice?.thread as Record<string, unknown> | undefined)?.quotaLimited === true,
            rememberedNewChat,
            loadCodexCreationDefaults: creating && activeBackend === "codex" && codexSessionDefaultsEnabled ? loadCodexCreationDefaults : undefined,
            isCreationContextCurrent: () => isSameComposerSendTarget(sentTarget, activeComposerTargetRef.current),
            configuredSendMode: submitPreferredSendMode,
            goalSupported: goalCapabilitySupported,
            onAccepted: applyAcceptedSubmit,
          }),
        );
      } catch (submitError) {
        const msg = submitError instanceof Error && submitError.message ? submitError.message : "消息发送失败";
        outcome = {
          status: "failed",
          action: submitDraft.goalMode ? "setGoal" : submitDraft.scheduledAtMs ? "createScheduledMessage" : creating ? "create" : "send",
          disposition: "direct",
          receiptId: "",
          clientMessageId: "",
          threadId: creating ? null : selectedThreadId,
          error: msg,
          notSubmitted: true,
        };
      }
      const currentTarget = activeComposerTargetRef.current;
      const sameAuth = sentTarget.authEpoch === currentTarget.authEpoch && sentTarget.authScope === currentTarget.authScope;
      // 按 6072e9be6 恢复（LP-0324）：新建慢回执完成或首轮失败但已建出 threadId 时，若仍在或切回原新建页（同项目/同实例）自动切入，切去其他项目新建页时不误强切。
      const autoSelectCreated = shouldAutoSelectCreatedThread(sentTarget, currentTarget, outcome);
      // 按 6072e9be6 恢复（LP-0314 / LP-0087 C2-0038/C2-0045）：经 reconcileSubmitOutcomeDraftUpdate 统一收敛成功清草稿、失败恢复草稿与切走不污染当前草稿。
      const draftUpdate = reconcileSubmitOutcomeDraftUpdate({
        sentTarget,
        currentTarget,
        outcome,
        currentDraft: draftRef.current,
        submittedDraft: submittedDraftSnapshot,
      });
      if (outcome.status === "completed" || outcome.status === "queued") {
        if (!acceptedHandled) {
          void applyAcceptedSubmit({
            status: outcome.status,
            action: outcome.action,
            threadId: outcome.threadId,
            permissionMode: outcome.permissionMode,
          });
        }
      } else {
        if (draftUpdate.action === "restore") {
          applyMainDraft(draftUpdate.draft);
        }
        if (outcome.inlineError) setInlineErrorRevision(v => v + 1);
        if (autoSelectCreated && outcome.threadId && sameAuth) {
          void transitionToCreatedThread(outcome.threadId, outcome.permissionMode);
          void sidebar.loadSidebar({ fresh: true }).catch(() => {});
        }
        if (outcome.error && !outcome.suppressNotice && sameAuth) {
          showNotice(outcome.error, outcome.status === "failed" || outcome.status === "unknown" || outcome.status === "pending");
        }
      }
    },
    [
      activeBackend,
      activeConnected,
      activeInstanceDisabled,
      activeInstanceId,
      authState.authEpoch,
      authState.authScope,
      authState.capabilities,
      aux.editingQueued,
      aux.explicitDraftPermissionMode,
      aux.fastMode?.disabled,
      aux.fastMode?.enabled,
      aux.fastMode?.loading,
      aux.fastMode?.saving,
      aux.fastMode?.visible,
      aux.permissionMode,
      aux.permissionSaving,
      aux.queueInsertBeforeIds,
      clearQueuedEditMeta,
      codexSessionDefaultsEnabled,
      composer,
      conversation,
      creating,
      flushDirtyDraftNow,
      loadCodexCreationDefaults,
      mainTargetKey,
      rememberedNewChat,
      requestClaudeProjectTrust,
      resetNewChatDraftAux,
      selectedProjectId,
      selectedThreadDeleting,
      selectedThreadId,
      sessionTransportConnected,
      sharedSettingsScopeKey,
      sharedSettingsSnap.scope,
      sharedSettingsSnap.settings.sessionSendMode,
      showNotice,
      sidebar,
      threadSlice?.thread,
    ],
  );

  const copyText = useCallback(
    (value: string, richHtml?: string) => {
      if (!value) return;
      const op = richHtml ? copyRichContent({ plain: value, html: richHtml }, { silent: true }) : copyTextToClipboard(value, { silent: true });
      void op.then(
        ok => showNotice(ok ? "已复制" : "无法复制，请手动选择内容。", !ok),
        () => showNotice("无法复制，请手动选择内容。", true),
      );
    },
    [showNotice],
  );
  // 按 6072e9be6 恢复（LP-0562）并保留行内引用/文件/技能富标签剪贴板 HTML：空文本消息点击复制触发明确中文提示「这条消息没有可复制的文字」。
  const handleCopyMessageText = useCallback(
    (value: string, _item?: unknown, richHtml?: string) => {
      dispatchMessageCopyText(value, { copyText, showNotice }, richHtml);
    },
    [copyText, showNotice],
  );

  // 阶段 2-3 & 2-1：侧栏投影交由 ConnectedWorkspaceSidebar 独立订阅执行，根组件只维护必要回调。
  const projectSessionSidebar = useCallback(
    (raw: SidebarState | null) => {
      const merged = mergePendingCreatedSidebarData(projectSidebarData(raw), currentCreatedHandover, !threadSlice?.thread || isRunning);
      return { groups: merged.groups, recentThreads: merged.recent, pinnedThreads: merged.pinned };
    },
    [currentCreatedHandover, isRunning, threadSlice?.thread],
  );
  // 按 v0.1.3 基线还原（UIP-0106 / shell.js:561, selection.js:97, selection-state.js:21-30）：点击「＋ 新建会话」默认继承当前选中会话所属且仍存在的项目（桌面与手机抽屉共用）。
  const resolveSelectedThreadProjectId = useCallback((): string | null => {
    if (creating || !selectedThreadId) return null;
    const directProjectId = readNonEmptyString((threadSlice?.thread as Record<string, unknown> | undefined)?.projectId);
    const liveData = readLiveProjectedSidebarData();
    const summaryProjectId =
      selectedSidebarSummary?.projectId ?? [...liveData.recent, ...liveData.pinned].find(item => item.id === selectedThreadId)?.projectId;
    const groupProjectId = liveData.groups.find(group => group.threads?.some(item => item.id === selectedThreadId))?.id;
    const candidate = directProjectId ?? summaryProjectId ?? groupProjectId ?? null;
    return candidate && liveData.projects.some(project => project.id === candidate) ? candidate : null;
  }, [creating, selectedSidebarSummary?.projectId, selectedThreadId, threadSlice?.thread]);
  // 按 v0.1.3 基线还原（UIP-0304）与 6072e9be6 恢复（LP-0638）：固定 onMarkRead 回调引用，透传实时滚底跟随态、5 秒延迟侧栏补拉与侧边菜单未读同步。
  const handleMarkRead = useCallback(
    (threadId: string) => {
      void conversation.reportThreadRead(threadId, {
        followMessages: mainScrollAnchorRef.current?.getState().autoFollow ?? true,
        onDeferredSidebarReload: handleDeferredSidebarReload,
        onMarkedRead: clearSideMenuThreadUnread,
      });
    },
    [clearSideMenuThreadUnread, conversation, handleDeferredSidebarReload],
  );
  const handleMainAutoFollowChange = useCallback(
    (nextFollow: boolean) => {
      conversation.setFollowMessages(nextFollow);
    },
    [conversation],
  );
  useEffect(() => {
    conversation.setFollowMessages(true);
  }, [conversation, creating, selectedThreadId]);
  // 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:232-237；订阅会话媒体版本号推进，驱动失败图片占位自动重载。
  const [mediaReadRevision, setMediaReadRevision] = useState(0);
  useEffect(() => conversation.subscribeMediaReadVersion(() => setMediaReadRevision(v => v + 1)), [conversation]);
  const mainMediaReadVersion = creating || !selectedThreadId || mediaReadRevision < 0 ? 0 : conversation.getMediaReadVersion(selectedThreadId);
  // 只在服务明确移除时解除新会话的项目选择，不能因筛选、分页或临时断线清空草稿或退出已打开的会话。
  useEffect(() => {
    if (selectedProjectRemoved) setSelectedProjectId(null);
  }, [selectedProjectRemoved]);
  useEffect(() => {
    setConfirmDialog(current => (current.open && current.payload?.kind === "remove-project" ? { ...current, open: false } : current));
  }, [authState.authScope]);
  const [displayCacheRevision, setDisplayCacheRevision] = useState(0);
  const selectedThreadIdForCacheRef = useRef<string | null>(selectedThreadId);
  selectedThreadIdForCacheRef.current = creating ? null : selectedThreadId;
  useEffect(
    () =>
      subscribeThreadDisplayCacheRevision(() => {
        const tid = selectedThreadIdForCacheRef.current;
        // 阶段 2-3：实时会话元数据已落位 liveStore 时跳过冗余展示缓存重算，避免历史返回帧二次触发根组件重渲。
        if (tid && workspaceStores.threadLive.getState().byThreadId[tid]?.thread?.id === tid) return;
        setDisplayCacheRevision(v => v + 1);
      }),
    [],
  );
  const [skillCatalogRevision, setSkillCatalogRevision] = useState(0);
  const activeBackendForSkillRevRef = useRef<ConversationBackend>(activeBackend);
  activeBackendForSkillRevRef.current = activeBackend;
  useEffect(
    () =>
      composer.catalog.subscribeSkillCatalog(() => {
        // 阶段 2-3：仅 Antigravity 目标能力判定消费 skillCatalogRevision，Codex/Claude 技能目录加载不再触发根组件重算。
        if (activeBackendForSkillRevRef.current !== "antigravity") return;
        setSkillCatalogRevision(v => v + 1);
      }),
    [composer],
  );
  const threadRec = threadSlice?.thread as Record<string, unknown> | undefined;
  const displayFallback = useMemo(
    () =>
      resolveMainThreadDisplayFallback({
        creating,
        selectedThreadId,
        threadRec,
        liveQueueMessages: (threadSlice?.queue.messages ?? []) as readonly Record<string, unknown>[],
        hasLiveThread: Boolean(threadRec && threadRec.id === selectedThreadId),
      }),
    [creating, displayCacheRevision, selectedThreadId, threadRec, threadSlice?.queue.messages],
  );
  const rawThreadGoal = displayFallback.goal;
  const activeGoal = useMemo(() => projectThreadActiveGoal(rawThreadGoal), [rawThreadGoal]);
  const [goalUiRevision, setGoalUiRevision] = useState(0);
  const bumpGoalUiRevision = useCallback(() => setGoalUiRevision(v => v + 1), []);
  // 按 6072e9be6 恢复（LP-0129 / LP-0603）：按 threadId 独立隔离目标编辑草稿与回执操作依赖。
  const goalDeps = useMemo<GoalOperationRuntimeDeps>(
    () => ({
      requestApi: (path, payload, idempotencyKey) =>
        transport.request(path, {
          method: payload === undefined ? "GET" : "POST",
          body: payload,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }),
      randomId: () => generateIdempotencyKey("goal"),
      getDeviceId: () => authState.deviceId || "",
      getThread: tid => {
        const slice = workspaceStores.threadLive.getState().byThreadId[tid];
        return (slice?.thread as { readonly id?: string; readonly goal?: unknown } | null) ?? null;
      },
      isOnline: tid => (tid === selectedThreadId ? activeConnected : transportConnected),
      // 按 6072e9be6 恢复（LP-0175 C2-0450）：目标控制需同时识别全局只读、线程只读与外部占用态。
      isReadOnly: tid => authState.readOnly || isProtocolThreadReadOnly(tid) === true || (tid === selectedThreadId && threadSlice?.externalWriter === true),
      applyGoalUpdate: (tid, updatedGoal) => {
        workspaceStores.threadLive.getState().ingestThreadMeta(tid, { goal: updatedGoal, updatedAt: Date.now() });
      },
      reloadThread: tid => conversation.reloadThread(tid),
      confirm: (title, body, confirmLabel, danger) => requestProtocolConfirm(title, body, confirmLabel, danger, "goal"),
      onNotice: showNotice,
      onChanged: () => bumpGoalUiRevision(),
    }),
    [
      activeConnected,
      authState.deviceId,
      authState.readOnly,
      bumpGoalUiRevision,
      conversation,
      requestProtocolConfirm,
      selectedThreadId,
      showNotice,
      threadSlice?.externalWriter,
      transport,
      transportConnected,
    ],
  );
  const activeGoalEditDraft = useMemo(() => {
    void goalUiRevision;
    if (creating || !selectedThreadId) return null;
    return (goalEditDraftFor(selectedThreadId) as GoalEditDraft | null) ?? null;
  }, [creating, goalUiRevision, selectedThreadId]);
  const activeGoalPendingRecord = useMemo(() => {
    void goalUiRevision;
    if (creating || !selectedThreadId) return null;
    return (goalEditPendingFor(selectedThreadId) as GoalEditPendingRecord | null) ?? null;
  }, [creating, goalUiRevision, selectedThreadId]);
  const activeGoalHasReceiptRequest = useMemo(() => {
    void goalUiRevision;
    if (creating || !selectedThreadId) return false;
    return Boolean(goalEditReceiptRequestFor(selectedThreadId));
  }, [creating, goalUiRevision, selectedThreadId]);
  // 按 6072e9be6 恢复（LP-0386 / LP-0449）：推导顶部目标条恢复行（兼容无 activeGoal 与 goalComposerRecoveries）。
  const activeGoalRecovery = useMemo(() => {
    void goalUiRevision;
    if (creating || !selectedThreadId) return null;
    const composerRecovery =
      (goalComposerRecoveries.get(selectedThreadId) as {
        readonly id?: string;
        readonly deviceId?: string;
        readonly state?: string;
        readonly reason?: string;
      } | null) ?? null;
    return buildActiveGoalRecoveryNotice({
      pendingRecord: activeGoalPendingRecord,
      composerRecovery,
      currentDeviceId: authState.deviceId || "",
      online: activeConnected,
      hasReceiptRequest: activeGoalHasReceiptRequest,
    });
  }, [activeConnected, activeGoalHasReceiptRequest, activeGoalPendingRecord, authState.deviceId, creating, goalUiRevision, selectedThreadId]);

  useEffect(() => {
    if (creating || !selectedThreadId || !activeGoalPendingRecord) return;
    maybeResumePendingGoalEditReceipt(selectedThreadId, activeGoalPendingRecord, activeConnected, goalDeps);
  }, [activeConnected, activeGoalPendingRecord, creating, goalDeps, selectedThreadId]);

  // 按 6072e9be6 恢复（LP-0661）：向 RemoteAccessPage 注入经 RuntimeTransport 的 adapter，确保 401 自动触发本机授权恢复。
  const remoteAccessAdapter = useMemo(() => createWorkspaceRemoteAccessAdapter(transport, () => isDesktopClient), [isDesktopClient, transport]);

  const passiveActiveTurnId = readNonEmptyString(threadRec?.passiveActiveTurnId) ?? null;
  const passiveStartedAtMs =
    typeof threadRec?.passiveStartedAtMs === "number" && Number.isFinite(threadRec.passiveStartedAtMs) ? threadRec.passiveStartedAtMs : null;
  const { approvals, questions, elicitations, dockRequestOrder } = useMemo(
    () => projectDockEntries(receiptOwner?.approvals ?? [], receiptOwner?.questions ?? []),
    [receiptOwner?.approvals, receiptOwner?.questions],
  );
  useSyncAcceptedQueueMessages(OWNER, creating ? null : selectedThreadId, threadSlice?.queue.messages, authState.authEpoch);
  // 按 6072e9be6 恢复（LP-0062 / LP-0643 / LP-0068 / LP-0258）：向 projectQueuedMessages 透传当前目标隔离的 receiptOwner?.pending（activeReceipt）与 queuedActionBusy；
  // 用户要求（2026-12-23）：透传 confirmedMessages，使已受理并进入正文的 Claude 引导立即从排队区移除。
  const queuedMessages = useMemo(
    () =>
      projectQueuedMessages(displayFallback.queuedMessages, {
        threadId: selectedThreadId,
        activeReceipt: receiptOwner?.pending ?? null,
        queuedActionBusyKeys: queuedActionBusy,
        confirmedMessages: receiptOwner?.confirmedMessages,
      }),
    [displayFallback.queuedMessages, receiptOwner?.confirmedMessages, receiptOwner?.pending, selectedThreadId],
  );
  // 按 6072e9be6 恢复（LP-0518 / LP-0519 / LP-0258）：按当前目标隔离的 receiptOwner?.pending 投影待确认横幅，透传 currentDeviceId、backend 与 instanceDisabled。
  const pendingReceipts = useMemo(() => {
    const projected = projectPendingReceipts(receiptOwner?.pending, {
      currentDeviceId: authState.deviceId || null,
      backend: activeBackend,
      instanceDisabled: activeInstanceDisabled,
      noInstalledInstances: activeNoInstalledInstances,
    });
    const decorated = decoratePendingReceiptItems(projected, receiptOwner?.pending, {
      allowCreating: true,
      fullGoalControls: true,
      currentThreadId: creating ? null : selectedThreadId,
      connected: activeConnected,
    });
    return decorated.map(item =>
      item.createdGoalThreadId
        ? {
            ...item,
            onOpenCreatedGoalThread: (targetThreadId: string) => {
              setCreating(false);
              void conversation.selectAndLoadThread(targetThreadId).catch(() => {});
            },
          }
        : item,
    );
  }, [
    activeBackend,
    activeConnected,
    activeInstanceDisabled,
    activeNoInstalledInstances,
    authState.deviceId,
    conversation,
    creating,
    receiptOwner?.pending,
    selectedThreadId,
  ]);
  const hasActivePendingReceipt = useMemo(
    () => pendingReceipts.some(item => item.kind !== "instance_disabled" && item.kind !== "failed_recovery"),
    [pendingReceipts],
  );
  const isStoppingRun = mainTargetActivity.stopping === true;
  const mainTargetSending =
    mainTargetActivity.sending === true ||
    isReceiptSending(mainTargetPending, {
      scope: authState.authScope || "default",
      creating,
      selectedThreadId,
      projectId: selectedProjectId,
      instanceId: activeInstanceId,
      active: isRunning,
    });
  // 用户要求修复 AGY 已有回复/思考中仍持续显示“同步中…”：同步阶段一旦本轮回复/思考到达，或目标会话已加载且进入执行/消息可见，
  // 必须在计算 busySending / attachments / sendBtn 禁用态之前立即释放，避免本次渲染遗留禁用态。（LP-0486 按 6072e9be6 恢复）
  useEffect(() => {
    if (!mainTargetSending || creating || !selectedThreadId) return;
    composer.tryReleaseSendSync(selectedThreadId, { selectedId: selectedThreadId, creating });
  }, [composer, creating, isRunning, mainTargetSending, selectedThreadId, threadSlice?.thread, threadSlice?.turns]);
  const mainTargetBusy = mainTargetActivity.busy === true || mainTargetSending;
  const isMainDraftEmptyForRecovery = useComposerDraftStore(state => (failedRecoveries.length > 0 ? isComposerDraftEmpty(state.draft) : true));
  const isMainComposerEmpty = !Boolean(inlineOp.editId) && !aux.editingQueued && isMainDraftEmptyForRecovery;
  const handleRestoreFailedRecovery = useCallback(
    async (rec: ExtendedFailedInputRecoveryRecord) => {
      if (restoringRecoveryIds.has(rec.id)) return;
      setRestoringRecoveryIds(prev => {
        const next = new Set(prev);
        next.add(rec.id);
        return next;
      });
      try {
        const outcome = await composer.restoreFailedRecoveryToDraft({
          record: rec,
          currentDraft: draftRef.current,
          allowCreating: true,
          onApplyDraft: nextDraft => {
            applyMainDraft({ ...EMPTY_COMPOSER_DRAFT, ...nextDraft }, { dirty: true });
          },
          onError: msg => showNotice(msg, true),
        });
        if (outcome.status === "restored") {
          composerEditorHandleRef.current?.focus?.();
        }
      } finally {
        setRestoringRecoveryIds(prev => {
          if (!prev.has(rec.id)) return prev;
          const next = new Set(prev);
          next.delete(rec.id);
          return next;
        });
      }
    },
    [composer, restoringRecoveryIds, showNotice],
  );
  const handleDismissFailedRecovery = useCallback(
    async (rec: ExtendedFailedInputRecoveryRecord) => {
      await composer.removeFailedRecovery(rec.id);
      setFailedRecoveries(prev => prev.filter(item => item.id !== rec.id));
    },
    [composer],
  );
  // 按 6072e9be6 恢复（LP-0289 / LP-0522 / LP-0261）：将当前会话/新建页的失败输入恢复记录拼入 .pending-area，
  // 保持 hasPendingReceipts 仅统计在途回执、不误锁压缩/重试按钮。
  const combinedPendingReceipts = useMemo<readonly PendingReceiptItem[]>(() => {
    if (failedRecoveries.length === 0) return pendingReceipts;
    const recoveryItems: PendingReceiptItem[] = failedRecoveries.map(rec => {
      const restoring = restoringRecoveryIds.has(rec.id);
      const restoreAllowed = canRestoreFailedRecovery({
        allowCreating: true,
        isComposerEmpty: isMainComposerEmpty,
        readOnly: authState.readOnly,
        sending: mainTargetSending,
        stopping: isStoppingRun,
        busy: mainTargetBusy,
        hasPending: hasActivePendingReceipt,
        editing: Boolean(inlineOp.editId) || aux.editingQueued,
        restoring,
      });
      return {
        id: `failed-recovery:${rec.id}`,
        text: rec.draft.text,
        status: "unknown",
        kind: "failed_recovery",
        failedRecovery: {
          id: rec.id,
          action: rec.action,
          recoveryReason: rec.recoveryReason,
          isComposerEmpty: isMainComposerEmpty,
          allowCreating: true,
          restoreDisabled: !restoreAllowed,
          restoring,
          onRestore: () => void handleRestoreFailedRecovery(rec),
          onDismiss: () => void handleDismissFailedRecovery(rec),
        },
      };
    });
    return [...pendingReceipts, ...recoveryItems];
  }, [
    authState.readOnly,
    aux.editingQueued,
    failedRecoveries,
    handleDismissFailedRecovery,
    handleRestoreFailedRecovery,
    inlineOp.editId,
    isMainComposerEmpty,
    isStoppingRun,
    mainTargetBusy,
    mainTargetSending,
    pendingReceipts,
    restoringRecoveryIds,
  ]);
  const compactionControl = useMemo(
    () =>
      resolveThreadCompactionControlState({
        capabilities: authState.capabilities,
        thread: (threadSlice?.thread as Record<string, unknown> | undefined) ?? null,
        compaction: (threadSlice?.compaction as Record<string, unknown> | undefined) ?? null,
        activeBackend,
        instanceId: activeInstanceId,
        creating,
        selectedThreadId,
        readOnly: authState.readOnly,
        activeConnected,
        isRunning,
        sendingOrBusy: mainTargetSending || mainTargetBusy || isStoppingRun,
        hasPendingReceipts: hasActivePendingReceipt,
        editingMessage: Boolean(inlineOp.editId),
        editingQueued: aux.editingQueued,
      }),
    [
      activeBackend,
      activeConnected,
      activeInstanceId,
      authState.capabilities,
      authState.readOnly,
      aux.editingQueued,
      creating,
      hasActivePendingReceipt,
      inlineOp.editId,
      isRunning,
      isStoppingRun,
      mainTargetBusy,
      mainTargetSending,
      selectedThreadId,
      threadSlice?.compaction,
      threadSlice?.thread,
    ],
  );
  const {
    compacting: compactionInProgress,
    compactionLocked,
    compactionState,
    canCompact,
    compactionDisabled,
    scheduledCompactionDisabled,
  } = compactionControl;
  compactionLockedRef.current = compactionLocked;
  compactionInProgressRef.current = compactionInProgress;
  promptEndFocusLatestRef.current = {
    threadId: creating ? null : selectedThreadId,
    scope: authState.authScope || "",
    text: "",
    hasInlineTokens: false,
    isAndroidContainer,
    isDesktopClient,
  };
  const transcriptThreadCwd =
    readNonEmptyString(threadRec?.cwd) ?? readNonEmptyString(selectedSidebarSummary?.cwd) ?? readNonEmptyString(currentCreatedHandover?.cwd);
  const isMainSendSyncing = !creating && Boolean(selectedThreadId) && mainTargetSending && mainTargetActivity.sendingPhase === "syncing";
  const isCreatedHandoverAwaitingTurn = Boolean(currentCreatedHandover && !threadSlice?.thread && (threadSlice?.turns?.length ?? 0) === 0);
  const awaitingAcceptedTurnStart =
    !creating && Boolean(selectedThreadId) && !isRunning && !compactionLocked && (isCreatedHandoverAwaitingTurn || isMainSendSyncing);
  const awaitingAcceptedTurnStartedAtMs =
    currentCreatedHandover?.acceptedAtMs ?? (acceptedSendStart?.threadId === selectedThreadId ? acceptedSendStart.acceptedAtMs : null);
  const hasPendingDockRequests = approvals.length > 0 || questions.length > 0 || elicitations.length > 0;
  const scopedEditingMessageId = !creating && inlineOp.editThreadId === selectedThreadId ? inlineOp.editId : null;
  const transcriptProjectionCacheRef = useRef<TranscriptProjectionCache | null>(null);
  if (!transcriptProjectionCacheRef.current) {
    transcriptProjectionCacheRef.current = createTranscriptProjectionCache();
  }
  // 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129）：透传 threadId、运行态与 Antigravity 被动唤醒起点，驱动整轮耗时、活动组归并与子智能体目标校验（桌面与手机共用）。
  // 按 6072e9be6 恢复（LP-0004 / LP-0583 / LP-0230 / LP-0237 / LP-0065）：同步透传 cwd（相对路径）、codexTurnRetry 重试门控、canForkOrRewind/AGY 分支门控，并将已确认引导正文合并进投影防历史空档消失。
  const transcriptItems = useMemo(() => {
    const projectOpts = {
      backend: activeBackend,
      sessionPlan: threadSlice?.sessionPlan,
      cwd: transcriptThreadCwd,
      threadId: creating ? null : selectedThreadId,
      threadRunning: isRunning || awaitingAcceptedTurnStart,
      awaitingAcceptedTurnStart,
      awaitingAcceptedTurnStartedAtMs,
      createdHandoverTurn: currentCreatedHandover?.seedTurn ?? null,
      passiveActiveTurnId,
      passiveStartedAtMs,
      retryGate: {
        codexTurnRetrySupported: authState.capabilities.codexTurnRetry === true,
        connected: activeConnected,
        instanceReady: activeInstanceReady,
        readOnly: authState.readOnly,
        deleting: selectedThreadDeleting,
        sending: mainTargetSending,
        stopping: isStoppingRun,
        fastSaving: aux.fastMode?.saving === true,
        busy: mainTargetBusy,
        hasPendingReceipt: hasActivePendingReceipt,
        compacting: compactionLocked,
        hasPendingRequests: hasPendingDockRequests,
        retryingTurnErrorId: inlineOp.retryId,
      },
      forkGate: {
        thread: threadRec ?? null,
        connected: activeConnected,
        readOnly: authState.readOnly,
        creating,
        compacting: compactionLocked,
        hasPendingRequests: hasPendingDockRequests,
        busySending: mainTargetSending || mainTargetBusy,
        busyStopping: isStoppingRun,
        pendingReceipt: hasActivePendingReceipt,
        deleting: selectedThreadDeleting,
        editingMessage: Boolean(scopedEditingMessageId),
        editingQueued: aux.editingQueued,
      },
    };
    const isDetachedWindow = threadSlice?.windowMode === "detached";
    const confirmed = !creating && selectedThreadId && !isDetachedWindow ? receiptOwner?.confirmedMessages : undefined;
    // 按 6072e9be6 恢复（LP-0618 / LP-0619）：按当前会话能力动态计算压缩期间不可排队原因，并透传模型目录供 modelChanged/modelRerouted 映射 displayName。
    const memoThreadCaps =
      threadRec?.capabilities && typeof threadRec.capabilities === "object" && !Array.isArray(threadRec.capabilities)
        ? (threadRec.capabilities as Record<string, unknown>)
        : null;
    const resolvedCompactionQueueReason = resolveCompactionQueueBlockReason({
      isClaudeWithNativeQueue: activeBackend === "claude" && memoThreadCaps?.queue === true,
      deviceId: compactionState?.deviceId,
      currentDeviceId: authState.deviceId || null,
      requireKnownCurrentDevice: true,
      state: compactionState?.state,
      acknowledged: compactionState?.acknowledged,
      nativeConfirmed: compactionState?.nativeConfirmed,
      compactionQueueSendSupported: authState.capabilities?.compactionQueueSend === true,
    });
    const inlineErr = inlineErrorRevision >= 0 && !creating && selectedThreadId && !isRunning ? threadInlineError(selectedThreadId) : null;
    return transcriptProjectionCacheRef.current!.project({
      authEpoch: authState.authEpoch,
      threadId: creating ? null : selectedThreadId,
      creating,
      turns: threadSlice?.turns,
      projectOptions: {
        ...projectOpts,
        cwd: transcriptThreadCwd,
        confirmedMessages: confirmed,
        knownTurnIds: threadSlice?.order ?? undefined,
        hasOlder: threadSlice?.hasOlder === true,
        models: modelState.list,
        compactionQueueSendReason: resolvedCompactionQueueReason,
      },
      inlineError: inlineErr,
    });
  }, [
    activeBackend,
    activeConnected,
    activeInstanceReady,
    authState.authEpoch,
    authState.capabilities.codexTurnRetry,
    authState.capabilities?.compactionQueueSend,
    authState.deviceId,
    authState.readOnly,
    aux.editingQueued,
    aux.fastMode?.saving,
    awaitingAcceptedTurnStart,
    awaitingAcceptedTurnStartedAtMs,
    compactionLocked,
    compactionState?.acknowledged,
    compactionState?.deviceId,
    compactionState?.nativeConfirmed,
    compactionState?.state,
    creating,
    currentCreatedHandover?.seedTurn,
    hasActivePendingReceipt,
    hasPendingDockRequests,
    inlineErrorRevision,
    inlineOp.retryId,
    isRunning,
    isStoppingRun,
    mainTargetBusy,
    mainTargetSending,
    modelState.list,
    passiveActiveTurnId,
    passiveStartedAtMs,
    receiptOwner?.confirmedMessages,
    scopedEditingMessageId,
    selectedThreadDeleting,
    selectedThreadId,
    threadRec,
    threadSlice?.hasOlder,
    threadSlice?.order,
    threadSlice?.sessionPlan,
    threadSlice?.turns,
    threadSlice?.windowMode,
    transcriptThreadCwd,
  ]);
  const retiredThreadIdsRef = useRef<Set<string>>(new Set());
  const emitThreadScopedNotice = useCallback(
    (targetThreadId: string | null | undefined, message: string, isError = true, error?: unknown) => {
      dispatchThreadScopedNotice({
        targetThreadId,
        activeThreadId: activeComposerTargetRef.current.creating ? null : activeComposerTargetRef.current.threadId,
        isRetired: id => retiredThreadIdsRef.current.has(id),
        error,
        message,
        isError,
        showNotice,
        pushDeferred: (tid, msg) => {
          workspaceStores.receipt.getState().pushDeferredError(OWNER, {
            turnId: `deferred:${tid}:${msg}`,
            threadId: tid,
            message: msg,
            createdAt: Date.now(),
            authEpoch: authState.authEpoch,
          });
        },
      });
    },
    [authState.authEpoch, showNotice],
  );
  // 按 6072e9be6 恢复（LP-0065 C2-0588 / LP-0078 C2-1318,C2-1320）：切回原会话时补显暂存的压缩/队列错误，已退役会话错误直接丢弃。
  useEffect(() => {
    if (!authState.authenticated || creating || !selectedThreadId) return;
    const entries = workspaceStores.receipt.getState().consumeDeferredErrorsForThread(OWNER, selectedThreadId, {
      isRetired: id => retiredThreadIdsRef.current.has(id),
    });
    for (const entry of entries) {
      showNotice(entry.message, true);
    }
  }, [authState.authenticated, creating, selectedThreadId, showNotice]);
  // 按 6072e9be6 恢复（LP-0175 C2-0506）：前台认证就绪或从后台切回可见时核对本设备异步问答回执，原生断开或只读仍允许只读核对。
  useEffect(() => {
    if (!authState.authenticated) return;
    void approval.recoverAsyncQuestionReceipts().catch(() => {});
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (!document.hidden) void approval.recoverAsyncQuestionReceipts().catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [approval, authState.authenticated, authState.deviceId]);
  // 按 6072e9be6 恢复（LP-0526 / LP-0528）：主面板模型菜单展开按需触发 composer.loadModels 并把 Promise 回传给菜单展示加载/失败态。
  useEffect(() => {
    if (!authState.authenticated || typeof window === "undefined") return;
    const onModelMenuOpen = (rawEvent: Event) => {
      const detail = (
        rawEvent as CustomEvent<{
          readonly isMainPane?: boolean;
          readonly backend?: string;
          readonly cached?: boolean;
          readonly onPromise?: (p: Promise<unknown>) => void;
        }>
      ).detail;
      if (!detail?.isMainPane) return;
      const target = activeComposerTargetRef.current;
      if (!target.instanceId) return;
      const isIsolated = target.backend === "claude" || target.backend === "antigravity";
      const promise = composer.loadModels({
        backend: target.backend ?? "codex",
        instanceId: target.instanceId,
        threadId: target.creating ? undefined : (target.threadId ?? undefined),
        includeAvailable: isIsolated,
        forceReload: !detail.cached || isIsolated,
      });
      detail.onPromise?.(promise);
    };
    window.addEventListener("elves:model-menu-open", onModelMenuOpen);
    return () => {
      window.removeEventListener("elves:model-menu-open", onModelMenuOpen);
    };
  }, [authState.authenticated, composer]);
  const handleTriggerCompaction = useCallback(() => {
    if (creating || !selectedThreadId || compactionDisabled) return;
    const targetThreadId = selectedThreadId;
    const choiceOwner = modelState.choiceOwner;
    const choiceVersion = modelState.choiceVersion;
    const choiceModel = modelState.manualSelectedId;
    const choiceEffort = modelState.manualEffort;
    const choice = resolveCompactionModelChoice({
      backend: activeBackend,
      threadModel: threadSlice?.thread?.model,
      threadReasoningEffort: threadSlice?.thread?.reasoningEffort,
      selectedModel: choiceModel,
      selectedEffort: choiceEffort,
      models: modelState.list,
    });
    void conversation
      .triggerCompaction(targetThreadId, {
        ...(choice ?? {}),
        // 按 6072e9be6 恢复（LP-0071）：漏收压缩开始事件时 3s 定时器通过 reloadThread 兜底补读会话状态。
        reloadThread: tid => conversation.reloadThread(tid),
        onAccepted: env => {
          const latestManual = modelState.readManualChoiceSnapshot();
          const currentThread = workspaceStores.threadLive.getState().byThreadId[targetThreadId]?.thread as
            | Readonly<{ readonly id?: string; readonly model?: string; readonly reasoningEffort?: string }>
            | null
            | undefined;
          applyAcceptedCompactionChoice({
            backend: activeBackend,
            threadId: targetThreadId,
            currentThreadId: workspaceStores.session.getState().selectedThreadId,
            choice,
            choiceModel,
            choiceEffort,
            choiceVersion,
            currentChoiceVersion: latestManual.owner === choiceOwner ? latestManual.version : -1,
            currentSelectedModel: latestManual.owner === choiceOwner ? latestManual.selectedId : "",
            currentSelectedEffort: latestManual.owner === choiceOwner ? latestManual.effort : "",
            currentThread,
            receipt: env,
            patchThread: (tid, patch) => {
              workspaceStores.threadLive.getState().ingestThreadMeta(tid, patch);
            },
            clearChoice: ({ clearModel, clearEffort }) => {
              modelState.clearManualChoice({
                expectedOwner: choiceOwner,
                expectedVersion: choiceVersion,
                clearModel,
                clearEffort,
              });
            },
          });
        },
      })
      .catch(error => {
        emitThreadScopedNotice(targetThreadId, error instanceof Error ? error.message : "上下文压缩失败", true, error);
      });
  }, [
    activeBackend,
    compactionDisabled,
    conversation,
    creating,
    emitThreadScopedNotice,
    modelState,
    selectedThreadId,
    threadSlice?.thread?.model,
    threadSlice?.thread?.reasoningEffort,
  ]);
  const sessionPermissionsSupported = authState.capabilities.sessionPermissions === true;
  // 按 6072e9be6 恢复（LP-0228 / LP-0525）：主面板业务只读态统一委托 evaluateComposerBusinessReadOnly（含未登录态与空串线程只读，绝不含 !connected）。
  const mainThreadReadOnly = useMemo(
    () =>
      resolveMainPaneReadOnly({
        authenticated: authState.authenticated,
        authReadOnly: authState.readOnly,
        creating,
        selectedThreadId,
        thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
        externalWriter: threadSlice?.externalWriter === true,
        missingThread: mainThreadMissing,
        isProtocolThreadReadOnly: tid => isProtocolThreadReadOnly(tid) === true,
      }),
    [authState.authenticated, authState.readOnly, creating, mainThreadMissing, selectedThreadId, threadRec, threadSlice?.externalWriter],
  );
  const mainCanApprove = useMemo(
    () =>
      canSubmitMainPaneApproval({
        target: creating ? activeBackend : { id: selectedThreadId, backend: activeBackend },
        sessionSnapshot: authState.sessionSnapshot,
        readOnly: mainThreadReadOnly,
      }),
    [activeBackend, authState.sessionSnapshot, creating, mainThreadReadOnly, selectedThreadId],
  );
  // 所有实例的侧边会话均禁止编辑已发送历史消息（优先拦截，防止手机/Android 整页 AGY 侧边漏出编辑入口）。（LP-0291 按 6072e9be6 恢复）
  const isViewingSideThread = Boolean(
    !creating &&
      selectedThreadId &&
      ((relatedSessionView?.kind === "side" && (!relatedSessionView.threadId || relatedSessionView.threadId === selectedThreadId)) ||
        threadRec?.viewKind === "side" ||
        threadRec?.serviceSide === true),
  );
  // 按 6072e9be6 恢复（LP-0088）：手机/Android 整页临时侧边会话 404/410 过期或空闲释放时透传 sideExpiredMode 至主面板 <ConversationPane>。
  const mainSideExpiredMode = useMemo(
    () =>
      resolveMainSideExpiredMode({
        isViewingSideThread,
        thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
      }),
    [isViewingSideThread, threadRec],
  );
  // 按 6072e9be6 恢复（LP-0039 C2-0698）：主会话发送状态变化时记录诊断事件（blockedBy / draftChars / attachmentCount），普通编辑不刷日志且绝不泄露正文。
  const composerDiagnosticTrackerRef = useRef<ReturnType<typeof createComposerDiagnosticTracker> | null>(null);
  if (!composerDiagnosticTrackerRef.current) {
    composerDiagnosticTrackerRef.current = createComposerDiagnosticTracker(recordRuntimeDiagnostic);
  }
  useEffect(() => {
    if (!authState.authenticated) return;
    const liveDraft = useComposerDraftStore.getState().draft;
    composerDiagnosticTrackerRef.current?.report({
      scope: authScopeKey,
      threadId: creating ? null : selectedThreadId,
      creating,
      threadLoaded: Boolean(creating || (selectedThreadId && threadSlice?.thread?.id === selectedThreadId)),
      connected: activeConnected,
      readOnly: mainThreadReadOnly,
      deleting: selectedThreadDeleting,
      pendingReceipt: mainTargetPending ?? null,
      compactionState: (threadSlice?.thread?.compaction as { readonly state?: string; readonly nativeConfirmed?: boolean } | null | undefined) ?? null,
      compactionSendReason: !creating && selectedThreadId ? String(compactionQueueSendReason(selectedThreadId) || "") : "",
      backend: activeBackend,
      active: isRunning,
      modelsLoaded: modelState.list.length > 0,
      threadModelKnown: Boolean(threadSlice?.thread?.model),
      draftText: liveDraft.text,
      attachmentCount: liveDraft.attachments.length,
    });
  }, [
    activeBackend,
    activeConnected,
    authScopeKey,
    authState.authenticated,
    authState.capabilities,
    creating,
    isRunning,
    mainThreadReadOnly,
    mainTargetPending,
    modelState.list.length,
    selectedThreadDeleting,
    selectedThreadId,
    threadSlice?.thread,
  ]);
  const [mainWithdrawingQueued, setMainWithdrawingQueued] = useState(false);
  const mainWithdrawingQueuedRef = useRef(false);
  // 按 6072e9be6 恢复（LP-0651 / LP-0652）：旧位置 assets/harness/features/queue/queued-edit.js:254-687
  // 主面板排队消息取回：执行 14 项前置门禁与普通草稿合并上限/目标引用互斥校验、按 queuedWithdrawDraft 能力分流、
  // await 后复核并发锁与版本、传 expectedClientUserMessageId/expectedCreatedAt/recoveryDraft 并安全合并当前普通草稿与锚点。
  const handleMainWithdrawQueuedToDraft = useCallback(
    async (item: QueueDisplayItem | Readonly<Record<string, unknown>>) => {
      const targetThreadId = creating ? null : selectedThreadId;
      const itemId = typeof item?.id === "string" ? item.id : "";
      if (!targetThreadId || !itemId || mainWithdrawingQueuedRef.current) return;
      const liveMessages = workspaceStores.threadLive.getState().byThreadId[targetThreadId]?.queue.messages ?? [];
      const fullMessage = (liveMessages.find(entry => entry.id === itemId) ?? item) as unknown as Readonly<Record<string, unknown>>;
      const currentQueueIds = liveMessages.map(entry => entry.id).filter((id): id is string => typeof id === "string" && id.length > 0);
      const startEpoch = selectionMetaRef.current.epoch;
      const startAuthEpoch = authState.authEpoch;
      const threadQueuedBusy = [...queuedActionBusy].some(key => key.startsWith(`${targetThreadId}:`));
      mainWithdrawingQueuedRef.current = true;
      setMainWithdrawingQueued(true);
      const isStillCurrent = () =>
        selectionMetaRef.current.epoch === startEpoch &&
        activeComposerTargetRef.current.threadId === targetThreadId &&
        activeComposerTargetRef.current.authEpoch === startAuthEpoch;
      try {
        const outcome = await withdrawQueuedMessageToOrdinaryDraft({
          supportsQueuedWithdrawDraft: authState.capabilities.queuedWithdrawDraft === true,
          message: fullMessage,
          currentDraft: draftRef.current as unknown as MergeableOrdinaryDraftLike,
          currentQueueIds,
          guards: {
            threadId: targetThreadId,
            activeThreadId: selectedThreadId,
            message: fullMessage,
            readOnly: mainThreadReadOnly,
            online: activeConnected,
            busy: mainTargetBusy,
            stopping: isStoppingRun,
            hasActiveReceipt: hasActivePendingReceipt,
            threadQueuedBusy,
            deletionLocked: selectedThreadDeleting,
            instanceDisabled: activeInstanceDisabled,
            inlineEditing: Boolean(inlineOp.editId),
          },
          isStillCurrent,
          withdrawFromServer: recoveryDraft => approval.withdrawQueuedMessageToDraft(OWNER, targetThreadId, itemId, { recoveryDraft }),
          showNotice,
        });
        if (!outcome.ok) {
          if (outcome.focusPrompt) focusPromptEditorAtEnd(composerEditorHandleRef.current);
          return;
        }
        if (outcome.draft) {
          // 按 6072e9be6 恢复（LP-0652）：旧位置 assets/harness/features/queue/queued-edit.js:465-486,663-674
          // 若 removeQueued 返回时已切离原会话，仅按授权世代一致将取回草稿合入原会话磁盘草稿，绝不覆写当前会话输入框。
          if (outcome.stale || !isStillCurrent()) {
            if (activeComposerTargetRef.current.authEpoch === startAuthEpoch) {
              const existing = (await composer.loadDraft(targetThreadId).catch(() => null)) as MergeableOrdinaryDraftLike | null;
              const merged = mergeOrdinaryDrafts(existing, outcome.draft as unknown as MergeableOrdinaryDraftLike, {
                removedId: itemId,
                currentQueueIds,
              });
              const nextDiskDraft: ComposerDraftPayload = { ...EMPTY_COMPOSER_DRAFT, ...(merged as unknown as Partial<ComposerDraftPayload>) };
              void composer.saveDraft(targetThreadId, nextDiskDraft).catch(() => {});
            }
            return;
          }
          const nextDraft: ComposerDraftPayload = { ...EMPTY_COMPOSER_DRAFT, ...draftRef.current, ...outcome.draft };
          updateDraft(() => nextDraft);
          void composer.saveDraft(targetThreadId, nextDraft).catch(() => {});
          clearQueuedEditMeta();
          focusPromptEditorAtEnd(composerEditorHandleRef.current);
        }
      } finally {
        mainWithdrawingQueuedRef.current = false;
        setMainWithdrawingQueued(false);
      }
    },
    [
      activeConnected,
      activeInstanceDisabled,
      approval,
      authState.authEpoch,
      authState.capabilities.queuedWithdrawDraft,
      clearQueuedEditMeta,
      composer,
      creating,
      hasActivePendingReceipt,
      inlineOp.editId,
      isStoppingRun,
      mainTargetBusy,
      mainThreadReadOnly,
      selectedThreadDeleting,
      selectedThreadId,
      showNotice,
      updateDraft,
    ],
  );
  const paneIdentity = useMemo(
    () => ({
      ...createConversationPaneIdentity({
        paneId: "main-pane",
        paneKind: "main",
        threadId: creating ? null : selectedThreadId,
        backend: activeBackend,
        instanceId: activeInstanceId,
        capabilityOverrides: {
          readOnly: mainThreadReadOnly,
          // 按 6072e9be6 恢复（LP-0242 / LP-0228）：按当前会话所属后端与主面板只读态独立裁决审批权限，不默认放行。
          canApprove: mainCanApprove,
          // 按 6072e9be6 恢复（LP-0170）：手机端整页查看侧边会话时关闭权限切换能力以隐藏工具栏权限按钮，返回主会话自动恢复。
          canSwitchPermissionMode: sessionPermissionsSupported && !isViewingSideThread,
          // 按 6072e9be6 恢复（LP-0288 / LP-0291）：停止进行中或查看侧边会话（含手机/Android 整页侧边）时禁止消息编辑入口。
          canEditMessages: !isViewingSideThread && canEditMessagesForActivity({ readOnly: mainThreadReadOnly, stopping: isStoppingRun }),
        },
      }),
      bindingEpoch: mainBindingEpoch,
    }),
    [
      activeBackend,
      activeInstanceId,
      creating,
      isStoppingRun,
      isViewingSideThread,
      mainBindingEpoch,
      mainCanApprove,
      mainThreadReadOnly,
      selectedThreadId,
      sessionPermissionsSupported,
    ],
  );

  // 按 6072e9be6 恢复（LP-0001 / LP-0286 / LP-0626 / LP-0628 / LP-0847）：
  // 统一计算行内编辑能力、锁态、陈旧态并桥接 thread/editProgress、AGY 引导与空闲编辑退出恢复。
  const threadCapsRec = (threadRec?.capabilities as Record<string, boolean | undefined> | undefined) ?? undefined;
  const editingCapabilities = useMemo<MessageEditCapabilities>(
    () => ({
      messageEditHistory: threadCapsRec?.messageEditHistory === true,
      // 用户要求（2026-12-02）：优先不回退工作区文件，但若对接引擎回退会连带回滚文件（如 Antigravity /rewind，
      // 服务端声明 messageEditRevertsFiles: true），须在编辑框按钮行左侧明确提示；存在状态/错误提示时让位于状态文本。（LP-0628 按 6072e9be6 恢复）
      messageEditRevertsFiles: threadCapsRec?.messageEditRevertsFiles === true,
      messageEditModelSettings: threadCapsRec?.messageEditModelSettings === true || authState.capabilities.messageEditModelSettings === true,
      agyOnboardingTerminal: authState.capabilities.agyOnboardingTerminal === true,
    }),
    [
      authState.capabilities.agyOnboardingTerminal,
      authState.capabilities.messageEditModelSettings,
      threadCapsRec?.messageEditHistory,
      threadCapsRec?.messageEditModelSettings,
      threadCapsRec?.messageEditRevertsFiles,
    ],
  );
  const editingPending = Boolean(mainTargetPending && mainTargetPending.action === "editMessage" && mainTargetPending.threadId === selectedThreadId);
  const sentMessageEditAllowed = resolveMainThreadSentMessageEditAllowed({
    threadId: creating ? null : selectedThreadId,
    backend: activeBackend,
    thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
    relatedView: relatedSessionView,
    readOnly: mainThreadReadOnly,
    hasPendingRequests: hasPendingDockRequests,
  });
  const editTargetStale = Boolean(
    inlineOp.editId &&
      inlineOp.editTurnId &&
      isMessageEditStale(
        { turnId: inlineOp.editTurnId, messageId: inlineOp.editId, historyHead: inlineOp.editHistoryHead },
        threadSlice?.thread ?? null,
        threadSlice?.turns,
      ),
  );
  // 按 6072e9be6 恢复（LP-0627）：旧位置 assets/harness/features/messages/message-edit.js:749-759；精准分离 submitting / locked / unavailable。
  const editLocks = resolveInlineMessageEditLocks({
    editBusy: inlineOp.editBusy,
    editThreadId: inlineOp.editThreadId ?? selectedThreadId,
    pendingAction: mainTargetPending?.action ?? null,
    pendingThreadId: mainTargetPending?.threadId ?? null,
    hasAnyPending: Boolean(mainTargetPending),
    busy: mainTargetBusy,
    connected: activeConnected,
    threadReadOnly: mainThreadReadOnly,
    sentMessageEditAllowed,
    stopping: isStoppingRun,
    compactionLocked,
    isActiveThread: isRunning,
    stale: editTargetStale,
  });
  const editingSubmitting = editLocks.submitting;
  const editingLocked = editLocks.locked;
  const editingUnavailable = editLocks.unavailable;

  // 单源同步清空行内编辑态与 ref 快照，防止实时流或历史页原位接替后同帧同步读取旧 editId 误触发缺失退出。
  const clearInlineEditState = useCallback((threadId?: string) => {
    const cur = inlineOpRef.current;
    if (threadId && cur.editThreadId && cur.editThreadId !== threadId) return;
    inlineOpRef.current = { ...IDLE_INLINE_EDIT_FIELDS, retryId: cur.retryId };
    setInlineOp(prev => {
      if (threadId && prev.editThreadId && prev.editThreadId !== threadId) return prev;
      return { ...IDLE_INLINE_EDIT_FIELDS, retryId: prev.retryId };
    });
  }, []);

  const abortIdleInlineEdit = useCallback(
    async (threadId: string, reason: string): Promise<boolean> => {
      const cur = inlineOpRef.current;
      if (!cur.editId || cur.editThreadId !== threadId || cur.editBusy) return false;
      const activePending = workspaceStores.receipt.getState().getPendingForTarget(OWNER, buildReceiptTargetKey({ threadId }));
      if (activePending && activePending.action === "editMessage" && activePending.threadId === threadId) return false;
      const latestDraft = editDraftRef.current;
      const latestText = latestDraft.text;
      const latestQuotes = latestDraft.quotes;
      clearInlineEditState(threadId);
      const saved = await composer.saveAbortedMessageEditRecovery({
        threadId,
        text: latestText,
        originalText: cur.editOriginalText,
        quotes: latestQuotes,
        originalQuotes: cur.editOriginalQuotes,
        ...(typeof latestDraft.draftText === "string" ? { draftText: latestDraft.draftText } : {}),
        ...(latestDraft.skills ? { skills: latestDraft.skills } : {}),
        ...(latestDraft.fileMentions ? { fileMentions: latestDraft.fileMentions } : {}),
        ...(latestDraft.draftInlineQuotes ? { inlineQuotes: latestDraft.draftInlineQuotes } : {}),
        reason,
      });
      if (reason) {
        showNotice(saved ? `${reason}，你未提交的编辑内容已保留。` : `${reason}，已退出历史消息编辑。`, Boolean(saved));
      }
      return true;
    },
    [clearInlineEditState, composer, showNotice],
  );

  useEffect(() => {
    controllers.messageEditBridge.setHandlers({
      getActiveMessageEdit: () => {
        const cur = inlineOpRef.current;
        if (!cur.editId || !cur.editThreadId || !cur.editTurnId) return null;
        return {
          threadId: cur.editThreadId,
          turnId: cur.editTurnId,
          messageId: cur.editId,
          text: editDraftRef.current.text,
          originalText: cur.editOriginalText,
          quotes: editDraftRef.current.quotes,
          originalQuotes: cur.editOriginalQuotes,
          submitting: cur.editBusy,
          historyHead: cur.editHistoryHead ?? undefined,
        };
      },
      onMessageEditProgress: (threadId, stage) => {
        const cur = inlineOpRef.current;
        if (!cur.editId || cur.editThreadId !== threadId) return;
        if (cur.editProgressStage !== stage) {
          inlineOpRef.current = { ...cur, editProgressStage: stage };
        }
        setInlineOp(prev => (prev.editProgressStage === stage ? prev : { ...prev, editProgressStage: stage }));
      },
      onAgyOnboardingFailure: (threadId, detail) => {
        const cur = inlineOpRef.current;
        if (!cur.editId || cur.editThreadId !== threadId) return false;
        const nextOnboarding: MessageEditOnboardingState = {
          message: detail.message,
          command: detail.onboardingCommand,
          instanceLabel: detail.instanceLabel,
          launching: false,
          launched: false,
          launchError: "",
          revealCommand: false,
        };
        // 8s Fast-Ack 转后台轮询后若最终以 agyOnboardingRequired 收尾，必须同步清掉残留的 editBusy 与 editProgressStage，
        // 防止「正在重新连接/正在发送」状态条滞留在引导卡片上方。
        inlineOpRef.current = { ...cur, editBusy: false, editError: null, editProgressStage: "", editOnboarding: nextOnboarding };
        setInlineOp(prev => ({
          ...prev,
          editBusy: false,
          editError: null,
          editProgressStage: "",
          editOnboarding: nextOnboarding,
        }));
        return true;
      },
      onAbortIdleMessageEdit: (threadId, opts) => abortIdleInlineEdit(threadId, opts.reason),
      onCancelMessageEdit: threadId => clearInlineEditState(threadId),
    });
    return () => {
      controllers.messageEditBridge.setHandlers({
        getActiveMessageEdit: null,
        onMessageEditProgress: null,
        onAgyOnboardingFailure: null,
        onAbortIdleMessageEdit: null,
        onCancelMessageEdit: null,
      });
    };
  }, [abortIdleInlineEdit, clearInlineEditState, controllers.messageEditBridge]);

  useEffect(() => {
    if (!inlineOp.editId || typeof document === "undefined") return;
    const handleEditInput = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLTextAreaElement)) return;
      const form = target.closest('form[data-role="message-edit-inline"]');
      if (!form || form.getAttribute("data-message-id") !== inlineOpRef.current.editId) return;
      editDraftRef.current = { ...editDraftRef.current, text: target.value };
    };
    document.addEventListener("input", handleEditInput, true);
    return () => document.removeEventListener("input", handleEditInput, true);
  }, [inlineOp.editId]);

  // 按 6072e9be6 恢复（LP-0564）：旧位置 assets/harness/features/conversation/history-view.js:1013-1033
  // 历史重读或分支变化导致正在行内编辑的消息已不在完整 turns 记录中且非本地提交在途时，
  // 以精准文案「正在编辑的历史消息已不在当前记录中」自动退出编辑并保留未提交草稿；虚拟离屏卸载绝不误退。
  useEffect(() => {
    if (!inlineOp.editId || !inlineOp.editThreadId || inlineOp.editBusy) return;
    if (inlineOp.editThreadId !== selectedThreadId) {
      clearInlineEditState();
      return;
    }
    const activePending = mainTargetPending;
    const hasInFlightEditPending = Boolean(activePending && activePending.action === "editMessage" && activePending.threadId === inlineOp.editThreadId);
    const historyInitialized = Boolean(threadSlice && loadingThreadId !== selectedThreadId);
    if (
      shouldAbortMissingInlineEdit({
        editingMessageId: inlineOp.editId,
        editingTurnId: inlineOp.editTurnId,
        editingThreadId: inlineOp.editThreadId,
        selectedThreadId,
        editBusy: inlineOp.editBusy,
        hasInFlightEditPending,
        historyInitialized,
        fullTurns: threadSlice?.turns ?? [],
        transcriptItems,
      })
    ) {
      void abortIdleInlineEdit(inlineOp.editThreadId, "正在编辑的历史消息已不在当前记录中");
    }
  }, [
    abortIdleInlineEdit,
    clearInlineEditState,
    inlineOp.editBusy,
    inlineOp.editId,
    inlineOp.editThreadId,
    inlineOp.editTurnId,
    loadingThreadId,
    mainTargetPending,
    selectedThreadId,
    threadSlice,
    transcriptItems,
  ]);

  const handleLaunchEditingOnboardingTerminal = useCallback(async () => {
    const cur = inlineOpRef.current;
    const targetOnboarding = cur.editOnboarding;
    if (!cur.editId || !cur.editThreadId || !targetOnboarding || targetOnboarding.launching) return;
    if (!(isDesktopClient && editingCapabilities.agyOnboardingTerminal === true)) return;
    if (editingLocked || editingUnavailable) return;
    const targetEditId = cur.editId;
    const targetThreadId = cur.editThreadId;
    setInlineOp(prev =>
      prev.editId === targetEditId && prev.editOnboarding ? { ...prev, editOnboarding: { ...prev.editOnboarding, launching: true, launchError: "" } } : prev,
    );
    try {
      const res = await conversation.openAgyOnboardingTerminal(targetThreadId);
      setInlineOp(prev =>
        prev.editId === targetEditId && prev.editOnboarding ? { ...prev, editOnboarding: { ...prev.editOnboarding, launched: true, launchError: "" } } : prev,
      );
      showNotice(res.message || "已在终端启动 Antigravity CLI，请完成首次引导并关闭终端后点击发送重试。", false);
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "无法打开引导终端";
      if (inlineOpRef.current.editId === targetEditId && inlineOpRef.current.editOnboarding) {
        setInlineOp(prev =>
          prev.editId === targetEditId && prev.editOnboarding ? { ...prev, editOnboarding: { ...prev.editOnboarding, launchError: msg } } : prev,
        );
      } else {
        showNotice(msg, true);
      }
    } finally {
      setInlineOp(prev =>
        prev.editId === targetEditId && prev.editOnboarding ? { ...prev, editOnboarding: { ...prev.editOnboarding, launching: false } } : prev,
      );
    }
  }, [conversation, editingCapabilities.agyOnboardingTerminal, editingLocked, editingUnavailable, isDesktopClient, showNotice]);

  const handleCopyEditingOnboardingCommand = useCallback(
    async (command: string): Promise<boolean> => {
      if (!command) return false;
      const ok = await copyTextToClipboard(command).catch(() => false);
      if (ok) showNotice("已复制", false);
      return Boolean(ok);
    },
    [showNotice],
  );

  const readerLoaders = useMemo(() => createWorkspaceReaderLoaders(reader), [reader]);
  useEffect(() => {
    if (activeRoute === "sessions" && authState.authenticated && transportConnected) return reader.startLiveRefresh();
  }, [activeRoute, authState.authenticated, transportConnected, reader]);

  const activeThreadMeta = useMemo(() => {
    if (creating || !selectedThreadId) return null;
    return threadSlice?.thread ?? selectedSidebarSummary ?? null;
  }, [creating, selectedSidebarSummary, selectedThreadId, threadSlice?.thread]);

  const fallbackThreadMeta = useMemo(() => {
    if (creating || !selectedThreadId || !selectedSidebarSummary) return null;
    return {
      id: selectedSidebarSummary.id,
      cwd: readNonEmptyString(selectedSidebarSummary.cwd) ?? null,
      backend: readNonEmptyString(selectedSidebarSummary.backend) ?? null,
      instanceId: readNonEmptyString(selectedSidebarSummary.instanceId) ?? null,
      wslDistribution: readNonEmptyString(selectedSidebarSummary.wslDistribution) ?? null,
    };
  }, [creating, selectedSidebarSummary, selectedThreadId]);

  // 按 6072e9be6 恢复（LP-0577 / LP-0503）：旧位置 assets/harness/features/conversation/selection.js:450-456 & new-chat.js:122-124
  // 切换至无缓存与摘要的会话时立即展示「正在打开会话」与「正在读取会话设置…」，新建态动态展示本机/WSL 创建位置。
  const selectionHeaderText = useMemo(() => {
    // 用户要求（2026-12-18 补充 Bug 6 / 对齐 baseline history.js:742 & selection.js:359）：
    // WSL 实例会话在项目路径前显示所属 WSL 发行版名（如 `wsl-elves-us · E:\code\junes\test`），桌面与手机顶栏共用。
    const mergedMeta = activeThreadMeta
      ? {
          ...(fallbackThreadMeta ?? {}),
          ...activeThreadMeta,
          wslDistribution:
            readNonEmptyString((activeThreadMeta as Record<string, unknown>).wslDistribution) ?? fallbackThreadMeta?.wslDistribution ?? undefined,
          instanceId: readNonEmptyString((activeThreadMeta as Record<string, unknown>).instanceId) ?? fallbackThreadMeta?.instanceId ?? undefined,
          cwd: readNonEmptyString(activeThreadMeta.cwd) ?? fallbackThreadMeta?.cwd ?? undefined,
        }
      : fallbackThreadMeta;
    const resolvedLocation = !creating ? threadLocation(mergedMeta, sessionInstances) || readNonEmptyString(activeThreadMeta?.cwd) || "" : "";
    return resolveSelectionHeaderText({
      creating,
      selectedThreadId,
      thread: (threadSlice?.thread as unknown as Readonly<Record<string, unknown>> | undefined) ?? null,
      summary: (selectedSidebarSummary as unknown as Readonly<Record<string, unknown>> | undefined) ?? null,
      activeInstanceId,
      instances: sessionInstances,
      resolvedLocation,
      createdHandover: currentCreatedHandover
        ? {
            threadId: currentCreatedHandover.threadId,
            title: currentCreatedHandover.transitionTitle || "新会话",
            cwd: currentCreatedHandover.cwd,
            backend: currentCreatedHandover.backend,
            instanceId: currentCreatedHandover.instanceId,
            wslDistribution: currentCreatedHandover.wslDistribution,
          }
        : null,
    });
  }, [
    activeInstanceId,
    activeThreadMeta,
    creating,
    currentCreatedHandover,
    fallbackThreadMeta,
    selectedSidebarSummary,
    selectedThreadId,
    sessionInstances,
    threadSlice?.thread,
  ]);
  const activeConversationTitle = useMemo(() => {
    if (creating) return "新建会话";
    return selectionHeaderText.title;
  }, [creating, selectionHeaderText.title]);

  // 用户要求（独立会话窗口任务栏标题同步）：独立会话窗口跟随当前会话标题，非会话窗口与退出登录时保留原标题；
  // 并经 installSessionWindowTitleObserver 监听 #thread-title 动态文本变更（LP-0016 / LP-0685）。
  const defaultTitleRef = useRef(typeof document !== "undefined" ? document.title : "Elves · 远程会话");
  const isSessionAuthed = authState.authenticated && authState.phase === "connected";
  const isSessionAuthedRef = useRef(isSessionAuthed);
  isSessionAuthedRef.current = isSessionAuthed;
  useEffect(() => {
    if (!isSessionWindow || typeof document === "undefined") return;
    document.title = resolveSessionWindowDocumentTitle({
      isSessionWindow,
      authenticated: isSessionAuthed,
      title: creating ? null : activeConversationTitle,
      fallbackTitle: defaultTitleRef.current,
    });
  }, [activeConversationTitle, creating, isSessionAuthed, isSessionWindow]);
  useEffect(() => {
    if (!isSessionWindow || typeof document === "undefined") return;
    return installSessionWindowTitleObserver({
      doc: document,
      fallbackTitle: defaultTitleRef.current,
      isAuthenticated: () => isSessionAuthedRef.current,
    });
  }, [isSessionWindow]);

  // 对齐 6072e9be6 platform.js:232-236：仅 Tauri 原生桌面端且具备 __ELVES_CLIENT__.open 桥接时展示「独立窗口打开」。
  const hasDesktopWindowOpenBridge =
    isDesktopClient &&
    typeof window !== "undefined" &&
    typeof (window as unknown as { __TAURI__?: { core?: { invoke?: unknown } } }).__TAURI__?.core?.invoke === "function" &&
    typeof (window as unknown as { __ELVES_CLIENT__?: { open?: unknown } }).__ELVES_CLIENT__?.open === "function";

  const workspaceOpenInSupported = authState.capabilities.workspaceOpenIn === true;
  // 按 v0.1.3 基线还原（UIP-0100）：/api/session 返回的 File Explorer 原生彩色 PNG 存于 authState.sessionSnapshot.openInExplorerIcon，供项目右键与文件菜单复用。
  const explorerIconFallback =
    readNonEmptyString(authState.sessionSnapshot?.openInExplorerIcon) ??
    readNonEmptyString((authState as unknown as Record<string, unknown>).openInExplorerIcon) ??
    null;

  const authScopeRef = useRef(authState.authScope);
  authScopeRef.current = authState.authScope;

  const activeThreadRecord = activeThreadMeta as Record<string, unknown> | null;
  const activeSourceProjectId = readNonEmptyString(activeThreadRecord?.projectId) ?? selectedProjectId;
  const localFileMenu = useLocalFileContextMenu({
    scopeKey: activeScopeKey,
    authEpoch: readerAuthEpoch,
    readerIdentity,
    workspaceCwd: readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarProjects.find(p => p.id === selectedProjectId)?.path ?? "",
    workspaceLinuxCwd: readNonEmptyString(activeThreadRecord?.linuxCwd) ?? null,
    wslDistribution: readNonEmptyString(activeThreadRecord?.wslDistribution) ?? fallbackThreadMeta?.wslDistribution ?? null,
    isDesktopClient,
    isAndroidContainer,
    workspaceOpenIn: workspaceOpenInSupported,
    // 按 6072e9be6 恢复（LP-0297）：旧位置 assets/harness/features/local-files.js:507,613,634；
    // 受服务端 capabilities.workspaceFileCapabilities 开关控制。
    workspaceFileCapabilities: authState.capabilities.workspaceFileCapabilities === true,
    // 按 6072e9be6 恢复（LP-0303）：受服务端 capabilities.workspacePathsExist 开关控制，开启正文隐式文件引用批量探活。
    workspacePathsExist: authState.capabilities.workspacePathsExist === true,
    explorerIconFallback,
    readOnly: authState.readOnly,
    creating,
    selectedThreadId,
    selectedProjectId,
    sourceProjectId: activeSourceProjectId,
    transport,
    reader,
    onOpenFile: (path, line) => {
      if (hasReaderTarget && activeScopeKey) void reader.openFileTab(readerIdentity, path, { line, mobileParentTabId: null });
    },
    onOpenIndependentWindow: independentWindowAvailable({ isDesktopClient })
      ? path => {
          void runtime.openPreviewInWindow(buildPreviewWindowTarget({ kind: "file", path }, { creating, selectedThreadId, selectedProjectId }));
        }
      : undefined,
    // 按 6072e9be6 恢复（LP-0297 / LP-0611）：旧位置 assets/harness/features/local-files.js:730-774,948；
    // 正文文件链接右键引用与侧栏文件树/变更列表统一复用 insertWorkspaceFileMentionFromMenu，透传所属会话 sourceProjectId 与重复/失败轻提示。
    onQuoteFileMention: (quotePath, isDir, sourceProjectId) => {
      insertWorkspaceFileMentionFromMenu({
        relPath: quotePath,
        isDirectory: isDir,
        sourceProjectId: sourceProjectId ?? activeSourceProjectId ?? "",
        inMobileFullScreen: false,
        readOnly: authState.readOnly,
        editorHandle: composerEditorHandleRef.current,
        updateDraft,
        showNotice,
      });
    },
    onCopyText: copyText,
    onShowNotice: showNotice,
  });

  const ownershipSessionSnapshot = useMemo(
    () => ({
      ...(authState.sessionSnapshot ?? {}),
      capabilities: authState.capabilities,
      readOnly: authState.readOnly,
    }),
    [authState.capabilities, authState.readOnly, authState.sessionSnapshot],
  );

  const externalOwnership = useExternalOwnershipActions({
    creating,
    threadId: selectedThreadId,
    thread: (threadSlice?.thread as Readonly<Record<string, unknown>> | null) ?? null,
    externalWriter: threadSlice?.externalWriter === true,
    sessionSnapshot: ownershipSessionSnapshot,
    authScope: authState.authScope,
    connected: activeConnected,
    readOnly: authState.readOnly,
    reloadThread: tid => conversation.reloadThread(tid),
    getLatestThread: tid => {
      const slice = workspaceStores.threadLive.getState().byThreadId[tid];
      if (!slice) return null;
      return { ...(slice.thread ?? { id: tid }), externalWriter: slice.externalWriter || slice.thread?.externalWriter === true };
    },
    transport,
    showNotice,
    onReleasedFocus: () => composerEditorHandleRef.current?.focus?.(),
  });

  const activeConversationSubtitle = selectionHeaderText.subtitle;

  const anyBackendConnected = resolveAnyBackendConnected({ transportConnected });

  const isThreadBackendConnected = useCallback((thread: SidebarThreadEntry) => resolveBackendConnected(thread, { transportConnected }), [transportConnected]);

  const openReaderTab = useCallback(
    (kind: "changes" | "files" | "records" | "subagents") => {
      if (!activeScopeKey) return;
      const store = useReaderStore.getState();
      const titleMap = { changes: "变更", files: "打开文件", records: "后台任务", subagents: "子智能体" } as const;
      store.openTab({ kind, title: titleMap[kind], mobileParentTabId: null }, activeScopeKey);
      store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey],
  );

  const [createSidePending, setCreateSidePending] = useState(false);
  const [relatedOpRevision, setRelatedOpRevision] = useState(0);
  const [connectionGeneration, setConnectionGeneration] = useState(1);
  const prevTransportConnectedRef = useRef(transportConnected);
  const [mobileSideCreation, setMobileSideCreation] = useState<(MobileSideCreationState & { readonly parentThreadId: string }) | null>(null);
  const [relatedSessionPrepared, setRelatedSessionPrepared] = useState(false);
  const relatedEnterCleanupRef = useRef<(() => void) | null>(null);
  const [renameSideTarget, setRenameSideTarget] = useState<{ readonly item: ReaderSideSessionData; readonly draft: string; readonly busy: boolean } | null>(
    null,
  );
  // 抽离远端 /api/read/turnIndex 轻目录缓存（30s TTL / 32 LRU）、留白不足隐藏立即 abort、空闲帧零阻塞调度与 /api/read/turnsAround 跳转（OPT-035：同步与跳转失败完全静默降级）。
  const [navGutterEligible, setNavGutterEligible] = useState(true);
  const navTurnCount = !creating && selectedThreadId ? (threadSlice?.order?.length ?? threadSlice?.totalTurns ?? threadSlice?.turns.length ?? null) : null;
  const navRevisionKey =
    !creating && selectedThreadId
      ? `${threadSlice?.order?.length ?? -1}:${threadSlice?.order?.at(-1) ?? ""}:${threadSlice?.turns.length ?? 0}:${threadSlice?.turns.at(-1)?.id ?? ""}:${threadSlice?.totalTurns ?? -1}:${readNonEmptyString(threadRec?.editHistoryHead) ?? ""}`
      : null;
  const { navRemoteEntries, handleJumpToRemoteTurn } = useUserMessageNavRemote({
    enabled:
      !creating && Boolean(selectedThreadId) && authState.authenticated && transportConnected && !effectiveIsMobile && !isAndroidContainer && navGutterEligible,
    scope: authScopeKey,
    threadId: creating ? null : selectedThreadId,
    revisionKey: navRevisionKey,
    turnCount: navTurnCount,
    readTurnIndex: (tid, signal) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        const onAbort = () => {
          cancel();
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        const cancel = scheduleNavIdleTask(() => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          conversation.readTurnIndex(tid, signal).then(resolve, reject);
        });
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    jumpToTurn: (tid, params) => conversation.jumpToTurn(tid, params),
  });
  const sideCreationHandlesRef = useRef<Map<string, { readonly handle: SideCreationHandle; canceled: boolean }>>(new Map());
  const mobileSideCreationCanceledRef = useRef<Set<string>>(new Set());
  const sideCreationTxRef = useRef<ReturnType<typeof createSideCreationTransactionController> | null>(null);
  const sideCreationTxRuntimeRef = useRef({
    authScopeKey,
    selectedThreadId,
    activeScopeKey,
    refreshSideMenuData: null as
      | ((threadId: string, scopeKey: string | null, opts?: { readonly force?: boolean; readonly quiet?: boolean }) => Promise<void>)
      | null,
    openSideTab: null as ((side: ReaderSideSessionData) => void) | null,
  });
  sideCreationTxRuntimeRef.current.authScopeKey = authScopeKey;
  sideCreationTxRuntimeRef.current.selectedThreadId = selectedThreadId;
  sideCreationTxRuntimeRef.current.activeScopeKey = activeScopeKey;
  if (!sideCreationTxRef.current) {
    sideCreationTxRef.current = createSideCreationTransactionController({
      getScope: () => sideCreationTxRuntimeRef.current.authScopeKey || "default",
      getSelectedThreadId: () => workspaceStores.session.getState().selectedThreadId ?? sideCreationTxRuntimeRef.current.selectedThreadId,
      getSelectionToken: () => selectionMetaRef.current.token,
      onOverlayChange: (open, rec) => {
        if (open && rec) {
          setMobileSideCreation({ requestId: rec.id, parentThreadId: rec.parentThreadId, unknown: false, terminalUnknown: false, message: "" });
        } else {
          setMobileSideCreation(null);
        }
      },
      onUpdateParentSideMenu: (parentId, _item) => {
        const curScopeKey = sideCreationTxRuntimeRef.current.activeScopeKey;
        if (curScopeKey) {
          void sideCreationTxRuntimeRef.current.refreshSideMenuData?.(parentId, curScopeKey, { force: true, quiet: true });
        }
      },
      onOpenCreatedSide: created => {
        sideCreationTxRuntimeRef.current.openSideTab?.(created);
      },
    });
  }

  // 按 6072e9be6 恢复（LP-0022）：追踪重连代次与能力位组合，驱动 relatedScope 退役旧缓存并重新核对后台任务能力。
  useEffect(() => {
    if (!prevTransportConnectedRef.current && transportConnected) {
      setConnectionGeneration(prev => prev + 1);
    }
    prevTransportConnectedRef.current = transportConnected;
  }, [transportConnected]);

  // 对齐 6072e9be6 shell.js:929-933（UI-007）：手机/Android 整页关联会话覆盖期间，底层会话菜单始终绑定原父主会话身份，绝不改绑到子会话。
  const sideMenuOwnerThreadId = resolveSideSessionMenuOwnerThreadId({
    creating,
    selectedThreadId,
    thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
    relatedView: relatedSessionView,
  });
  const sideMenuOwnerScopeKey = sideMenuOwnerThreadId ? `thread:${sideMenuOwnerThreadId}` : null;
  const sideMenuOwnerThreadIdRef = useRef<string | null>(sideMenuOwnerThreadId);
  sideMenuOwnerThreadIdRef.current = sideMenuOwnerThreadId;
  const sideMenuOwnerIdentityRef = useRef<{ authKey: string; threadId: string | null }>({ authKey: "", threadId: null });
  const readerOpen = useReaderStore(s => (activeScopeKey ? s.sessions[activeScopeKey]?.open === true : false));
  const isRelatedFullPageCoveringMenu = Boolean(
    !creating &&
      selectedThreadId &&
      ((sideMenuOwnerThreadId && sideMenuOwnerThreadId !== selectedThreadId) ||
        (relatedSessionView && (!relatedSessionView.threadId || relatedSessionView.threadId === selectedThreadId)) ||
        threadRec?.viewKind === "side" ||
        threadRec?.viewKind === "subagent"),
  );
  const isMenuCoveredForRefresh =
    isRelatedFullPageCoveringMenu || Boolean((effectiveIsMobile || isAndroidContainer) && (readerOpen || Boolean(mobileSideCreation)));

  const relatedScopeKey = `${authScopeKey || "local"}:${connectionGeneration}:${authState.capabilities.subagents === false ? 0 : 1}:${authState.capabilities.sideThreads === false ? 0 : 1}`;
  const backgroundScopeKey = sideMenuOwnerThreadId ? JSON.stringify([authScopeKey || "local", sideMenuOwnerThreadId, connectionGeneration]) : "";

  const refreshSideMenuData = useCallback(
    async (threadId: string, scopeKey: string | null, opts: { readonly force?: boolean; readonly quiet?: boolean } = {}) => {
      const safeId = threadId.trim();
      if (!safeId) return;
      let tasksLoaded = false;
      const [related, tasks] = await Promise.all([
        reader.refreshRelatedSnapshot(safeId, {
          scopeKey: scopeKey ?? `thread:${safeId}`,
          relatedScope: relatedScopeKey,
          force: opts.force,
          quiet: opts.quiet ?? true,
        }),
        reader
          .refreshBackgroundTasks(safeId)
          .then(items => {
            tasksLoaded = true;
            return items;
          })
          .catch(() => [] as readonly ReaderBackgroundTaskItem[]),
      ]);
      const currentSelected = workspaceStores.session.getState().selectedThreadId;
      if (sideMenuOwnerThreadIdRef.current !== safeId && currentSelected !== safeId) return;
      // 按 6072e9be6 恢复（LP-0338 / LP-0331）：旧位置 assets/harness/features/shell.js:772-783 & background-tasks.js:26-53；
      // 仅在后台任务拉取成功时实时同步至侧栏各列表及 threadLiveStore；明确空列表 [] 必须覆盖旧摘要，单次网络失败保留最后确认态。
      if (tasksLoaded) {
        sidebar.applyThreadBackgroundTasks(safeId, tasks);
        workspaceStores.threadLive.getState().ingestThreadMeta(safeId, { backgroundTaskItems: tasks, backgroundTasks: null });
      }
      if (sideMenuOwnerThreadIdRef.current !== safeId) return;
      // 阶段 2-3：关联会话与后台任务快照写入独立 useWorkspaceAuxStore，仅更新会话菜单与输入区指示器，零根组件重算。
      useWorkspaceAuxStore.getState().setSideMenu(prev => {
        const nextPrevSnap = prev.snapshot && prev.snapshot.threadId === safeId ? prev.snapshot : prev.prevSnapshot;
        if (!related) {
          const nextSnap =
            prev.snapshot && prev.snapshot.threadId === safeId
              ? {
                  ...prev.snapshot,
                  backgroundTasks: tasksLoaded ? tasks : prev.snapshot.backgroundTasks,
                  ...(tasksLoaded ? { backgroundTasksSummary: undefined } : {}),
                }
              : prev.snapshot;
          return { ...prev, ownerThreadId: safeId, snapshot: nextSnap, prevSnapshot: nextPrevSnap };
        }
        return {
          ...prev,
          ownerThreadId: safeId,
          prevSnapshot: nextPrevSnap,
          snapshot: {
            ...related,
            backgroundTasks: tasksLoaded ? tasks : related.backgroundTasks,
            ...(tasksLoaded ? { backgroundTasksSummary: undefined } : {}),
          },
        };
      });
    },
    [reader, relatedScopeKey, sidebar],
  );
  sideCreationTxRuntimeRef.current.refreshSideMenuData = refreshSideMenuData;

  // 按 6072e9be6 恢复（LP-0331）：旧位置 assets/harness/features/shell.js:753-786,906-920；
  // 挂载 Codex 前台当前会话后台任务轮询器（watchTaskList），支持 supported:false 停轮询、切换连接重核与命令/轮次事件即时核实。
  const bgTaskWatcherDepsRef = useRef({
    creating,
    selectedThreadId,
    transportConnected,
    activeBackend,
    authScopeKey,
    connectionGeneration,
    threadRec,
  });
  bgTaskWatcherDepsRef.current = {
    creating,
    selectedThreadId,
    transportConnected,
    activeBackend,
    authScopeKey,
    connectionGeneration,
    threadRec,
  };
  const bgTaskWatcherRef = useRef<ReturnType<typeof createBackgroundTaskWatcher> | null>(null);
  if (!bgTaskWatcherRef.current) {
    const readWatcherCtx = () => {
      const cur = bgTaskWatcherDepsRef.current;
      const id = cur.selectedThreadId ?? "";
      const rec = cur.threadRec;
      return {
        id,
        connected: cur.transportConnected,
        poll: !cur.creating && rec?.id === id && Boolean(id) && cur.activeBackend === "codex" && rec?.ephemeral !== true && rec?.viewKind !== "subagent",
        scope: !cur.creating && id ? JSON.stringify([cur.authScopeKey || "local", id, cur.connectionGeneration]) : "",
      };
    };
    bgTaskWatcherRef.current = createBackgroundTaskWatcher({
      reader,
      getContext: readWatcherCtx,
      onChange: probed => {
        const ctx = readWatcherCtx();
        const id = ctx.id;
        // 已确认的能力限制由任务记录页说明，不把它显示为会话菜单的临时连接错误。（LP-0331 按 6072e9be6 恢复）
        const nextErr = ctx.poll && probed.supported !== false && probed.items === null ? probed.reason : "";
        const menuOwnerId = sideMenuOwnerIdentityRef.current.threadId;
        const canWriteMenuError = Boolean(id && menuOwnerId === id);
        if (ctx.poll && Array.isArray(probed.items) && id) {
          sidebar.applyThreadBackgroundTasks(id, probed.items);
          workspaceStores.threadLive.getState().ingestThreadMeta(id, { backgroundTaskItems: probed.items, backgroundTasks: null });
          const nextItems = probed.items;
          useWorkspaceAuxStore.getState().setSideMenu(prev => ({
            ...prev,
            ...(canWriteMenuError ? { ownerThreadId: id, backgroundListError: nextErr } : {}),
            snapshot:
              prev.snapshot && prev.snapshot.threadId === id
                ? { ...prev.snapshot, backgroundTasks: nextItems, backgroundTasksSummary: undefined }
                : prev.snapshot,
          }));
        } else if (!ctx.connected && id) {
          sidebar.applyThreadBackgroundTasks(id, []);
          workspaceStores.threadLive.getState().ingestThreadMeta(id, { backgroundTaskItems: [], backgroundTasks: null });
          useWorkspaceAuxStore.getState().setSideMenu(prev => ({
            ...prev,
            ...(canWriteMenuError ? { ownerThreadId: id, backgroundListError: nextErr } : {}),
            snapshot:
              prev.snapshot && prev.snapshot.threadId === id ? { ...prev.snapshot, backgroundTasks: [], backgroundTasksSummary: undefined } : prev.snapshot,
          }));
        } else if (canWriteMenuError) {
          useWorkspaceAuxStore.getState().setSideMenu(prev => ({
            ...prev,
            ownerThreadId: id,
            backgroundListError: nextErr,
          }));
        }
      },
    });
  }
  useEffect(() => {
    return runAfterMainFirstReveal(creating ? null : selectedThreadId, () => {
      bgTaskWatcherRef.current?.value();
    });
  }, [
    activeBackend,
    authScopeKey,
    connectionGeneration,
    creating,
    selectedThreadId,
    threadRec?.ephemeral,
    threadRec?.id,
    threadRec?.viewKind,
    transportConnected,
  ]);
  useEffect(() => {
    return reader.subscribeReaderEvent(event => {
      if (event.method === "remote/reconnected") {
        setConnectionGeneration(prev => prev + 1);
        return;
      }
      const params = event.params && typeof event.params === "object" ? (event.params as Record<string, unknown>) : null;
      if (!params) return;
      const turn = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      const thread = params.thread && typeof params.thread === "object" ? (params.thread as Record<string, unknown>) : null;
      const tid =
        (typeof params.threadId === "string" && params.threadId) ||
        (typeof turn?.threadId === "string" && turn.threadId) ||
        (typeof thread?.id === "string" && thread.id) ||
        "";
      if (!tid) return;
      if (event.method === "thread/status/changed" && Array.isArray(params.backgroundTaskItems)) {
        const nextTasks = params.backgroundTaskItems as readonly ReaderBackgroundTaskItem[];
        if (!bgTaskWatcherDepsRef.current.creating && tid === sideMenuOwnerThreadIdRef.current) {
          const runningOnly = nextTasks.filter(entry => entry?.status === "running");
          // 首读 refreshSideMenuData 尚未返回（prev 为空或不属于当前会话）时保持返回 prev，
          // 仅靠 syncedBackgroundTasks 即时点亮菜单呼吸图标，避免空列表遮蔽 sideMenuPrevSnapshot。
          useWorkspaceAuxStore.getState().setSideMenu(prev => ({
            ...prev,
            ownerThreadId: tid,
            syncedBackgroundTasks: runningOnly,
            snapshot:
              prev.snapshot && prev.snapshot.threadId === tid
                ? { ...prev.snapshot, backgroundTasks: nextTasks, backgroundTasksSummary: undefined }
                : prev.snapshot,
          }));
        }
      }
      const item = params.item && typeof params.item === "object" ? (params.item as { readonly type?: string; readonly id?: string }) : null;
      bgTaskWatcherRef.current?.observe(tid, event.method, item);
    });
  }, [reader]);
  useEffect(() => {
    return () => {
      bgTaskWatcherRef.current?.dispose();
      bgTaskWatcherRef.current = null;
    };
  }, []);

  const handleSideMenuBackgroundTasksSync = useCallback((runningTasks: ReadonlyArray<ReaderBackgroundTaskItem>) => {
    useWorkspaceAuxStore.getState().setSideMenu({
      ownerThreadId: sideMenuOwnerThreadIdRef.current,
      syncedBackgroundTasks: runningTasks,
    });
  }, []);

  // 按 6072e9be6 恢复（LP-0338）：旧位置 assets/harness/features/shell.js:775-780；
  // 断线时同步清理当前会话过期后台任务态，避免编辑框/菜单已熄灭但侧栏仍保留旧终端图标。
  useEffect(() => {
    if (transportConnected || creating || !selectedThreadId) return;
    useWorkspaceAuxStore.getState().setSideMenu({ ownerThreadId: selectedThreadId, syncedBackgroundTasks: [] });
    sidebar.applyThreadBackgroundTasks(selectedThreadId, []);
    workspaceStores.threadLive.getState().ingestThreadMeta(selectedThreadId, { backgroundTaskItems: [] });
  }, [creating, selectedThreadId, sidebar, transportConnected]);

  const currentMenuAuthKey = authState.authenticated && authState.phase === "connected" ? `${authScopeKey || "local"}:${readerAuthEpoch}` : "";
  useEffect(() => {
    if (!currentMenuAuthKey || !sideMenuOwnerThreadId) {
      sideMenuOwnerIdentityRef.current = { authKey: "", threadId: null };
      useWorkspaceAuxStore.getState().setSideMenu({
        ownerThreadId: null,
        snapshot: null,
        prevSnapshot: null,
        syncedBackgroundTasks: null,
        backgroundListError: "",
      });
      return;
    }
    const prevIdentity = sideMenuOwnerIdentityRef.current;
    const sameOwner = prevIdentity.authKey === currentMenuAuthKey && prevIdentity.threadId === sideMenuOwnerThreadId;
    sideMenuOwnerIdentityRef.current = { authKey: currentMenuAuthKey, threadId: sideMenuOwnerThreadId };
    if (!sameOwner && currentCreatedHandover?.threadId === sideMenuOwnerThreadId) {
      sidebar.applyThreadBackgroundTasks(sideMenuOwnerThreadId, []);
      workspaceStores.threadLive.getState().ingestThreadMeta(sideMenuOwnerThreadId, { backgroundTaskItems: [], backgroundTasks: null });
    }
    const cached =
      reader.getCachedRelatedSnapshot(sideMenuOwnerThreadId, { relatedScope: relatedScopeKey }) ??
      (currentCreatedHandover?.threadId === sideMenuOwnerThreadId
        ? reader.seedCreatedThreadRelatedSnapshot(sideMenuOwnerThreadId, {
            canCreateSideThread: currentCreatedHandover.backend !== "claude" && authState.capabilities.sideThreads !== false,
            relatedScope: relatedScopeKey,
          })
        : null);
    if (cached) {
      useWorkspaceAuxStore.getState().setSideMenu({
        ownerThreadId: sideMenuOwnerThreadId,
        prevSnapshot: cached,
        snapshot: cached,
        ...(!sameOwner ? { syncedBackgroundTasks: null } : {}),
      });
    } else if (!sameOwner) {
      useWorkspaceAuxStore.getState().setSideMenu({
        ownerThreadId: sideMenuOwnerThreadId,
        prevSnapshot: null,
        snapshot: null,
        syncedBackgroundTasks: null,
        backgroundListError: "",
      });
    }
    // 同一 (authScope, ownerThreadId) 仅因网络重连推进 connectionGeneration 时保留原快照做 stale-while-revalidate，
    // 待下方 refreshSideMenuData 返回新代次真值后原地替换，杜绝手机端返回或短重连时侧边会话列表先消失再弹回。
  }, [authState.capabilities.sideThreads, currentCreatedHandover, currentMenuAuthKey, reader, relatedScopeKey, sideMenuOwnerThreadId, sidebar]);

  useEffect(() => {
    if (!currentMenuAuthKey || !sideMenuOwnerThreadId) return;
    if (!transportConnected || isMenuCoveredForRefresh) return;
    // 阶段 2-3：非渲染期订阅主会话首屏揭示门控，正文落位后再拉关联会话，零根组件重算。
    return runAfterMainFirstReveal(sideMenuOwnerThreadId, () => {
      void refreshSideMenuData(sideMenuOwnerThreadId, sideMenuOwnerScopeKey, { quiet: true });
    });
  }, [currentMenuAuthKey, isMenuCoveredForRefresh, refreshSideMenuData, sideMenuOwnerScopeKey, sideMenuOwnerThreadId, transportConnected]);

  // 按 6072e9be6 恢复（LP-0684）：手机整页或主视图查看服务侧边会话时维持 30s sidePresence 续租，切换/登出时立即释放。
  useEffect(() => {
    if (!authState.authenticated || authState.phase !== "connected" || creating || !selectedThreadId) {
      controllers.sidePresence.syncMainSidePresence({ threadId: null, thread: null });
      return;
    }
    controllers.sidePresence.syncMainSidePresence({
      threadId: selectedThreadId,
      thread: (threadRec as Record<string, unknown> | null) ?? null,
    });
  }, [
    authState.authenticated,
    authState.phase,
    authState.capabilities.sideIdleRelease,
    controllers.sidePresence,
    creating,
    selectedThreadId,
    threadRec,
    transportConnected,
  ]);

  // 按 6072e9be6 恢复（LP-0023）：收到原生 relatedThreadsChanged 事件时立即刷新当前菜单归属主会话（含手机查看侧边期间静默更新父会话快照）。
  useEffect(() => {
    controllers.runtimeUiBridge.setHandlers({
      onRelatedThreadsInvalidated: parentThreadId => {
        const currentOwner = sideMenuOwnerThreadIdRef.current ?? workspaceStores.session.getState().selectedThreadId;
        if (!currentOwner) return;
        if (parentThreadId && parentThreadId !== currentOwner) return;
        void refreshSideMenuData(currentOwner, `thread:${currentOwner}`, { force: true, quiet: true });
      },
    });
    return () => {
      controllers.runtimeUiBridge.setHandlers({ onRelatedThreadsInvalidated: null });
    };
  }, [controllers.runtimeUiBridge, refreshSideMenuData]);

  // 按 6072e9be6 恢复（LP-0667）：桌面宽屏经 openDesktopSubagentTab 同步校验非法/自套目标；手机/Android 走 MobileReaderOverlay 整页（仍拒绝非法/自套目标）。
  const openSubagentTab = useCallback(
    (agent: ReaderSubagentItem) => {
      if (!activeScopeKey) return;
      const targetId = typeof agent?.id === "string" ? agent.id.trim() : "";
      if (!targetId || !isValidReaderThreadId(targetId) || targetId === selectedThreadId) return;
      if (!effectiveIsMobile && !isAndroidContainer) {
        openDesktopSubagentTab({
          store: useReaderStore,
          scopeKey: activeScopeKey,
          parentThreadId: selectedThreadId,
          item: agent,
          isMobileLayout: false,
          isAndroidContainer: false,
        });
        return;
      }
      const store = useReaderStore.getState();
      const opened = store.openTab(
        {
          kind: "subagent",
          threadId: targetId,
          title: agent.name || agent.title || "子智能体",
          mobileParentTabId: null,
          subagentData: {
            threadId: targetId,
            name: agent.name || agent.title,
            status: agent.status,
            outcome: agent.outcome,
            elapsedMs: agent.elapsedMs,
            startedAtMs: agent.startedAtMs,
            updatedAtMs: agent.updatedAtMs,
            completedAtMs: agent.completedAtMs,
            ephemeral: agent.ephemeral,
            colorToken: agent.colorToken,
          },
        },
        activeScopeKey,
      );
      if (opened) store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey, effectiveIsMobile, isAndroidContainer, selectedThreadId],
  );

  // 按 v0.1.3 基线还原（UIP-0129 / subagents.js:163-168）：主会话正文子智能体过程卡片点击后按 ID 在右侧标签页（手机端整页）打开只读子智能体详情。
  const handleOpenSubagentById = useCallback(
    (subagentId: string) => {
      const targetId = subagentId.trim();
      if (creating || !selectedThreadId || !activeScopeKey || !targetId) return;
      const liveMenuSnap = useWorkspaceAuxStore.getState().sideMenu.snapshot;
      const fromMenu = [...(liveMenuSnap?.subagents ?? []), ...(liveMenuSnap?.completedSubagents ?? [])].find(entry => entry.id === targetId);
      if (fromMenu) {
        openSubagentTab(fromMenu);
        return;
      }
      const toReaderSubagentStatus = (status: string, running?: boolean): "active" | "completed" | "unknown" =>
        running || status === "active" ? "active" : status === "unknown" ? "unknown" : "completed";
      for (const item of transcriptItems) {
        if (item.subagent?.subagentId === targetId) {
          openSubagentTab({ id: targetId, name: item.subagent.name, status: toReaderSubagentStatus(item.subagent.status, item.subagent.running) });
          return;
        }
        const nested = item.activityEntries?.find(entry => entry.kind === "subagent" && entry.subagent.subagentId === targetId);
        if (nested && nested.kind === "subagent") {
          openSubagentTab({
            id: targetId,
            name: nested.subagent.name,
            status: toReaderSubagentStatus(nested.subagent.status, nested.subagent.running),
          });
          return;
        }
      }
      openSubagentTab({ id: targetId, name: "子智能体" });
    },
    [activeScopeKey, creating, openSubagentTab, selectedThreadId, transcriptItems],
  );

  const openTaskTab = useCallback(
    (task: ReaderBackgroundTaskItem) => {
      if (!activeScopeKey) return;
      const store = useReaderStore.getState();
      store.openTab({ kind: "task", taskId: task.id, title: "任务详情", taskDetailData: task, mobileParentTabId: null }, activeScopeKey);
      store.setPanelOpen(true, activeScopeKey);
    },
    [activeScopeKey],
  );

  // 按 6072e9be6 恢复（LP-0023 / LP-0667）：PC 桌面端经 openDesktopSideThreadTab 打开右侧同文档标签，非法/自套目标同步拒绝且绝不回落至手机整页；
  // 手机与 Android 容器（含横屏触屏移动网页）拒绝桌面分栏，放行走整页关联视图并标已读；手机版打开侧边会话不聚焦编辑区。
  const openSideTab = useCallback(
    (side: ReaderSideSessionData, opts?: { readonly onViewReady?: () => void; readonly preparedView?: boolean }) => {
      const targetId = typeof side?.threadId === "string" ? side.threadId.trim() : "";
      if (!activeScopeKey || !targetId || !isValidReaderThreadId(targetId) || targetId === selectedThreadId) return;
      const isCoarseNoHoverMobileWeb =
        !isDesktopClient && typeof window !== "undefined" && window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
      const isMobileOrAndroid = effectiveIsMobile || isAndroidContainer || isCoarseNoHoverMobileWeb;
      if (!isMobileOrAndroid) {
        if (
          openDesktopSideThreadTab({
            store: useReaderStore,
            scopeKey: activeScopeKey,
            parentThreadId: selectedThreadId,
            item: side,
            isMobileLayout: false,
            isAndroidContainer: false,
          })
        ) {
          opts?.onViewReady?.();
        }
        return;
      }
      void dispatchOpenSideSession(side, {
        isMobileLayout: true,
        parentThreadId: selectedThreadId,
        openPanelTab: () => false,
        openMobilePage: async item => {
          const nextRelatedView = {
            kind: "side" as const,
            threadId: item.threadId,
            parentThreadId: selectedThreadId,
            openedFromThreadId: selectedThreadId,
          };
          // 按 6072e9be6 恢复（LP-0291）：旧位置 assets/harness/features/conversation/selection.js:215-248；
          // 打开关联侧边整页前经 canSelectRelatedView 核验能力与主会话显式 sideThreads 声明。
          if (
            !canSelectRelatedView(nextRelatedView, item.threadId, {
              currentThread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
              sessionCapabilities: authState.capabilities,
            })
          ) {
            return;
          }
          relatedEnterCleanupRef.current?.();
          relatedEnterCleanupRef.current = null;
          const isPrepared = opts?.preparedView === true;
          setRelatedSessionPrepared(isPrepared);
          let enterPromise: Promise<void> | null = null;
          if (!isPrepared && typeof document !== "undefined" && typeof window !== "undefined") {
            const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
            const workspaceEl = document.querySelector<HTMLElement>(".workspace");
            const convEl = workspaceEl?.querySelector<HTMLElement>(":scope > .conversation");
            if (workspaceEl && convEl && !reducedMotion) {
              const backdropLayer = document.createElement("div");
              backdropLayer.className = "related-session-enter-backdrop";
              backdropLayer.inert = true;
              backdropLayer.setAttribute("aria-hidden", "true");
              const backdropSnapshot = convEl.cloneNode(true) as HTMLElement;
              backdropSnapshot.removeAttribute("id");
              for (const el of backdropSnapshot.querySelectorAll("[id]")) el.removeAttribute("id");
              const originals = [convEl, ...convEl.querySelectorAll<HTMLElement>("*")];
              const copies = [backdropSnapshot, ...backdropSnapshot.querySelectorAll<HTMLElement>("*")];
              const scrollPositions: Array<readonly [HTMLElement, number, number]> = [];
              originals.forEach((src, idx) => {
                const dst = copies[idx];
                if (dst && (src.scrollTop || src.scrollLeft)) scrollPositions.push([dst, src.scrollTop, src.scrollLeft]);
              });
              backdropLayer.append(backdropSnapshot);
              workspaceEl.append(backdropLayer);
              for (const [dst, top, left] of scrollPositions) {
                dst.scrollTop = top;
                dst.scrollLeft = left;
              }
              const enterLifecycle = runRelatedEnterAnimationLifecycle({
                conversation: convEl,
                backdropLayer,
                onFinished: () => {
                  if (relatedEnterCleanupRef.current === enterLifecycle.finish) {
                    relatedEnterCleanupRef.current = null;
                  }
                },
              });
              relatedEnterCleanupRef.current = enterLifecycle.finish;
              enterPromise = enterLifecycle.promise;
            }
          }
          setRelatedSessionView({
            scope: authState.authScope || authState.deviceId || "local",
            threadId: item.threadId,
            kind: "side",
            parentThreadId: selectedThreadId,
            openedFromThreadId: selectedThreadId,
            name: item.title || "侧边会话",
            ephemeral: item.ephemeral,
            owner: relatedNavigationOwner,
            returnToParent: true,
          });
          await openSideFullPageWithFocusPolicy({
            isDesktopClient,
            enterPromise,
            editorHandle: composerEditorHandleRef.current,
            cancelPendingEndFocus: () => promptEndFocusRef.current?.cancel(),
            switchToSideThread: ({ focus }) =>
              switchSessionView({
                thread: { id: item.threadId, title: item.title || "侧边会话" },
                focus,
              }),
            isStillSelectedTarget: () => workspaceStores.session.getState().selectedThreadId === item.threadId,
          });
        },
        markRead: tid =>
          conversation.reportThreadRead(tid, {
            opened: true,
            onDeferredSidebarReload: handleDeferredSidebarReload,
            onMarkedRead: clearSideMenuThreadUnread,
          }),
        onViewReady: opts?.onViewReady,
      });
    },
    [
      activeScopeKey,
      authState.authScope,
      authState.capabilities,
      authState.deviceId,
      clearSideMenuThreadUnread,
      conversation,
      effectiveIsMobile,
      handleDeferredSidebarReload,
      isAndroidContainer,
      isDesktopClient,
      selectedThreadId,
      switchSessionView,
      threadRec,
    ],
  );

  const handleConfirmClearSideCreation = useCallback(
    (requestId: string) => {
      const safeReq = requestId.trim();
      if (!safeReq) return;
      const relatedCtrl = relatedOpCtrlRef.current;
      if (relatedCtrl) {
        for (const rec of relatedCtrl.getOperations().values()) {
          if (rec.id === safeReq) relatedCtrl.clearTerminalUnknownRelatedOperation(rec);
        }
      }
      const pcEntry = sideCreationHandlesRef.current.get(safeReq);
      if (pcEntry) {
        pcEntry.canceled = true;
        pcEntry.handle.close();
        sideCreationHandlesRef.current.delete(safeReq);
      }
      if (mobileSideCreation?.requestId === safeReq) {
        mobileSideCreationCanceledRef.current.add(safeReq);
        sideCreationTxRef.current?.clearTerminalUnknown(safeReq);
        setMobileSideCreation(null);
        setSideCreationView(null);
      }
      setCreateSidePending(false);
      if (selectedThreadId && activeScopeKey) {
        void refreshSideMenuData(selectedThreadId, activeScopeKey, { force: true, quiet: true });
      }
    },
    [activeScopeKey, mobileSideCreation?.requestId, refreshSideMenuData, selectedThreadId],
  );

  const handleSideCreationTabClose = useCallback((_scopeKey: string, requestId: string) => {
    const entry = sideCreationHandlesRef.current.get(requestId);
    if (!entry) return;
    entry.canceled = true;
    // 按 6072e9be6 恢复（LP-0683）：关闭右侧新建侧边等待标签后立即移除句柄并刷新主会话待确认横幅状态。
    sideCreationHandlesRef.current.delete(requestId);
    entry.handle.notifyTabClosed();
    setRelatedOpRevision(prev => prev + 1);
  }, []);

  const handleRequestMobileSideCreationBack = useCallback(() => {
    if (mobileSideCreation) {
      mobileSideCreationCanceledRef.current.add(mobileSideCreation.requestId);
      if (!sideCreationTxRef.current?.requestBack()) {
        setMobileSideCreation(null);
        if (sideCreationView) setSideCreationView(null);
      }
      return;
    }
    if (sideCreationView) setSideCreationView(null);
  }, [mobileSideCreation]);

  // 按 6072e9be6 恢复（LP-0178 / LP-0680 / LP-0683）：旧位置 assets/harness/features/session/related.js:1035-1305 & related-state.js:90-110；
  // 新建/关闭侧边统一走 createRelatedOperationController 回执防重状态机：提交前强制持久化 elves-related-operations、关闭前区分持久/临时二次确认、
  // 创建等待权限保存并冻结 model/reasoningEffort、严格校验回执载荷、2s 轮询 /api/receipts/:id 与 404/502 锁定横幅。
  const sideCreateWaitQueueRef = useRef<ReturnType<typeof createSideThreadCreationWaitQueue> | null>(null);
  if (!sideCreateWaitQueueRef.current) {
    sideCreateWaitQueueRef.current = createSideThreadCreationWaitQueue();
  }
  const sideCreateGuardStateRef = useRef({
    creating,
    authScope: authScopeKey,
    activeScopeKey,
    connected: transportConnected,
    readOnly: mainThreadReadOnly,
    sideThreadsEnabled: true,
    createSidePending,
    effectiveIsMobile,
    readerAuthEpoch,
    isDesktopClient,
    workspaceOpenInSupported,
    selectedModelId: modelState.selectedId,
    selectedEffort: modelState.effort,
    openSideTab,
    refreshSideMenuData,
    requestProtocolConfirm,
    showNotice,
    awaitPermissionWrite: (tid: string, scope: string) => aux.awaitPermissionWrite(tid, scope),
  });
  sideCreateGuardStateRef.current = {
    creating,
    authScope: authScopeKey,
    activeScopeKey,
    connected: transportConnected,
    readOnly: mainThreadReadOnly,
    sideThreadsEnabled: sideCreateGuardStateRef.current.sideThreadsEnabled,
    createSidePending,
    effectiveIsMobile,
    readerAuthEpoch,
    isDesktopClient,
    workspaceOpenInSupported,
    selectedModelId: modelState.selectedId,
    selectedEffort: modelState.effort,
    openSideTab,
    refreshSideMenuData,
    requestProtocolConfirm,
    showNotice,
    awaitPermissionWrite: (tid: string, scope: string) => aux.awaitPermissionWrite(tid, scope),
  };

  const relatedOpCtrlRef = useRef<ReturnType<typeof createRelatedOperationController> | null>(null);
  if (!relatedOpCtrlRef.current) {
    const syncRelatedOpState = () => {
      const ops = relatedOpCtrlRef.current?.getOperations();
      const hasPendingCreate = Boolean(ops && [...ops.values()].some(rec => rec.action === "createSideThread"));
      setCreateSidePending(hasPendingCreate);
      setRelatedOpRevision(prev => prev + 1);
    };
    relatedOpCtrlRef.current = createRelatedOperationController({
      randomId: () => generateIdempotencyKey("side-op"),
      isEnabled: () => sideCreateGuardStateRef.current.sideThreadsEnabled,
      isConnected: () => sideCreateGuardStateRef.current.connected,
      isReadOnly: () => sideCreateGuardStateRef.current.readOnly,
      isDocumentHidden: () => typeof document !== "undefined" && document.hidden === true,
      getScope: () => sideCreateGuardStateRef.current.authScope || "default",
      getMainSession: () => {
        const curSelected = workspaceStores.session.getState().selectedThreadId ?? "";
        const curLoaded = curSelected
          ? (workspaceStores.threadLive.getState().byThreadId[curSelected]?.thread as Record<string, unknown> | undefined)
          : undefined;
        return {
          selectedId: curSelected,
          threadId: readNonEmptyString(curLoaded?.id) ?? curSelected,
          selectionToken: selectionMetaRef.current.token,
        };
      },
      getRelatedSessionView: () => relatedSessionView,
      getRelatedView: threadId => {
        const safeId = threadId.trim();
        if (!safeId) return null;
        const parentId = workspaceStores.session.getState().selectedThreadId ?? "";
        const fromSnap = useWorkspaceAuxStore.getState().sideMenu.snapshot?.sideThreads.find(item => item.threadId === safeId);
        if (fromSnap) {
          return {
            threadId: safeId,
            kind: "side",
            parentThreadId: parentId,
            ephemeral: fromSnap.ephemeral,
          };
        }
        const curScopeKey = sideCreateGuardStateRef.current.activeScopeKey;
        const fromTab = curScopeKey
          ? useReaderStore.getState().sessions[curScopeKey]?.tabs.find(tab => tab.kind === "side" && tab.threadId === safeId)?.sideSessionData
          : null;
        if (fromTab) {
          return {
            threadId: safeId,
            kind: "side",
            parentThreadId: parentId,
            ephemeral: fromTab.ephemeral,
          };
        }
        return null;
      },
      getSelectedModel: () =>
        resolveSideCreationModelSettings({
          selectedModelId: sideCreateGuardStateRef.current.selectedModelId,
          selectedEffort: sideCreateGuardStateRef.current.selectedEffort,
        }).model ?? "",
      getSelectedReasoningEffort: () =>
        resolveSideCreationModelSettings({
          selectedModelId: sideCreateGuardStateRef.current.selectedModelId,
          selectedEffort: sideCreateGuardStateRef.current.selectedEffort,
        }).reasoningEffort ?? null,
      awaitPermissionWrite: (tid, scope) => sideCreateGuardStateRef.current.awaitPermissionWrite(tid, scope),
      confirmAction: req => sideCreateGuardStateRef.current.requestProtocolConfirm(req.title, req.message, req.confirmLabel, req.danger),
      mutate: async (action, payload, opts) => {
        if (action === "createSideThread") {
          const raw = await reader.createSideThreadRaw(String(payload.threadId ?? ""), {
            receiptId: opts.receiptId,
            ...(typeof payload.model === "string" ? { model: payload.model } : {}),
            ...(payload.reasoningEffort !== undefined ? { reasoningEffort: payload.reasoningEffort as string | null } : {}),
          });
          return (raw?.result && typeof raw.result === "object" ? raw.result : raw) as Record<string, unknown>;
        }
        const raw = await reader.closeSideThreadRaw(String(payload.threadId ?? ""), String(payload.parentThreadId ?? ""), {
          receiptId: opts.receiptId,
        });
        return (raw?.result && typeof raw.result === "object" ? raw.result : raw) as Record<string, unknown>;
      },
      fetchReceipt: async receiptId => {
        const received = await transport.readReceipt<Record<string, unknown>>(receiptId);
        return { state: received.state, result: received.result ?? undefined };
      },
      isSideCreationShowingRecord: record => sideCreationHandlesRef.current.has(record.id) || Boolean(sideCreationView?.record?.id === record.id),
      isSideCreationVisible: record => {
        const curScopeKey = sideCreateGuardStateRef.current.activeScopeKey;
        if (!curScopeKey || sideCreateGuardStateRef.current.effectiveIsMobile) return true;
        if (!sideCreationHandlesRef.current.has(record.id)) return true;
        const session = useReaderStore.getState().sessions[curScopeKey];
        return session?.open !== false;
      },
      onShowSideCreation: record => {
        pendingSideFocusRef.current.arm(record.id);
        const cur = sideCreateGuardStateRef.current;
        const coarseTouchMobile =
          !cur.isDesktopClient && typeof window !== "undefined" && window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
        if (!cur.effectiveIsMobile && !isAndroidContainer && !coarseTouchMobile && cur.activeScopeKey) {
          if (sideCreationHandlesRef.current.has(record.id)) return;
          // 按 6072e9be6 恢复（LP-0667）：桌面等待标签经 openDesktopSideCreationTab 守卫，手机/Android 同步返回 null 放行走整页等待。
          const handle = openDesktopSideCreationTab({
            store: useReaderStore,
            scopeKey: cur.activeScopeKey,
            parentThreadId: record.parentThreadId,
            requestId: record.id,
            isMobileLayout: cur.effectiveIsMobile,
            isAndroidContainer,
            createHandle: createSideCreationHandle,
            onClose: () => {
              const entry = sideCreationHandlesRef.current.get(record.id);
              if (entry) entry.canceled = true;
              sideCreationHandlesRef.current.delete(record.id);
              pendingSideFocusRef.current.cancel(record.id);
              setRelatedOpRevision(prev => prev + 1);
            },
          });
          if (handle) {
            sideCreationHandlesRef.current.set(record.id, { handle, canceled: false });
            return;
          }
        }
        mobileSideCreationCanceledRef.current.delete(record.id);
        setMobileSideCreation({
          requestId: record.id,
          parentThreadId: record.parentThreadId,
          unknown: record.state === "unknown",
          terminalUnknown: record.terminalUnknown === true,
          message: record.message ?? "",
        });
        setSideCreationView({ record: { id: record.id, parentThreadId: record.parentThreadId } });
      },
      onUpdateSideCreation: record => {
        const pcEntry = sideCreationHandlesRef.current.get(record.id);
        if (pcEntry) {
          pcEntry.handle.update(record.state === "unknown", {
            terminalUnknown: record.terminalUnknown === true,
            message: record.message ?? "",
          });
        } else {
          setMobileSideCreation(prev =>
            prev?.requestId === record.id
              ? { ...prev, unknown: record.state === "unknown", terminalUnknown: record.terminalUnknown === true, message: record.message ?? "" }
              : prev,
          );
        }
      },
      onDismissSideCreation: record => {
        const pcEntry = sideCreationHandlesRef.current.get(record.id);
        if (pcEntry) {
          sideCreationHandlesRef.current.delete(record.id);
          pcEntry.handle.close();
        }
        mobileSideCreationCanceledRef.current.delete(record.id);
        setMobileSideCreation(prev => (prev?.requestId === record.id ? null : prev));
        if (sideCreationView?.record?.id === record.id) setSideCreationView(null);
      },
      onOpenSideThread: async payload => {
        const cur = sideCreateGuardStateRef.current;
        const created: ReaderSideSessionData = {
          threadId: payload.threadId,
          parentThreadId: payload.parentThreadId,
          title: payload.title,
          ephemeral: payload.ephemeral,
          canPersist: payload.canPersist,
        };
        const pcEntry = [...sideCreationHandlesRef.current.entries()].find(([, entry]) => !entry.canceled);
        const coarseTouchMobile =
          !cur.isDesktopClient && typeof window !== "undefined" && window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
        if (!cur.effectiveIsMobile && !isAndroidContainer && !coarseTouchMobile && cur.activeScopeKey) {
          const store = useReaderStore.getState();
          if (pcEntry) {
            const [reqId, entry] = pcEntry;
            sideCreationHandlesRef.current.delete(reqId);
            const replaced = entry.handle.replaceWithSide(created);
            if (!replaced) {
              store.openTab({ kind: "side", threadId: created.threadId, title: created.title || "侧边会话", sideSessionData: created }, cur.activeScopeKey);
              if (payload.revealSidePanel) store.setPanelOpen(true, cur.activeScopeKey);
            } else if (!payload.revealSidePanel) {
              store.setPanelOpen(false, cur.activeScopeKey);
            }
            pendingSideFocusRef.current.consume(reqId, () => {
              if (typeof window === "undefined") return;
              window.requestAnimationFrame(() => {
                const target = document.querySelector<HTMLElement>(`[data-side-thread-id="${created.threadId}"] .prompt-editor`);
                target?.focus?.();
              });
            });
          } else {
            store.openTab({ kind: "side", threadId: created.threadId, title: created.title || "侧边会话", sideSessionData: created }, cur.activeScopeKey);
            if (payload.revealSidePanel) store.setPanelOpen(true, cur.activeScopeKey);
          }
          return;
        }
        if (workspaceStores.session.getState().selectedThreadId === payload.parentThreadId) {
          cur.openSideTab(created, { preparedView: Boolean(sideCreationView?.record) });
        }
      },
      onUpdateSideThreadList: payload => {
        const cur = sideCreateGuardStateRef.current;
        if (payload.remove) {
          void cur.refreshSideMenuData(payload.parentThreadId, `thread:${payload.parentThreadId}`, { force: true, quiet: true });
          return;
        }
        // 按 6072e9be6 恢复（LP-0029）：新建侧边完成时先原位合入本地快照与 reader 缓存，避免立刻重拉 /api/read/relatedThreads
        // 或手机端立刻跳进新侧边再返回时缺失新侧边行导致列表跳动。
        const nextTitle = payload.title?.trim() || "新建侧边会话";
        const nextItem: ReaderSideSessionData = {
          threadId: payload.threadId,
          parentThreadId: payload.parentThreadId,
          title: nextTitle,
          ephemeral: payload.ephemeral,
          canPersist: payload.canPersist,
        };
        reader.upsertCachedSideThread(payload.parentThreadId, nextItem);
        useWorkspaceAuxStore.getState().setSideMenu(state => {
          const prev = state.snapshot;
          if (!prev) {
            if (sideMenuOwnerThreadIdRef.current !== payload.parentThreadId) return state;
            return {
              ...state,
              ownerThreadId: payload.parentThreadId,
              snapshot: {
                threadId: payload.parentThreadId,
                subagents: [],
                completedSubagents: [],
                completedSubagentCount: 0,
                sideThreads: [nextItem],
                sideThreadsComplete: true,
                canCreateSideThread: true,
                loadedAtMs: Date.now(),
              },
            };
          }
          if (prev.threadId !== payload.parentThreadId) return state;
          const exists = prev.sideThreads.some(item => item.threadId === payload.threadId);
          return {
            ...state,
            snapshot: {
              ...prev,
              sideThreads: exists
                ? prev.sideThreads.map(item => (item.threadId === payload.threadId ? { ...item, ...nextItem } : item))
                : [nextItem, ...prev.sideThreads],
            },
          };
        });
      },
      onCloseSideTab: payload => {
        const cur = sideCreateGuardStateRef.current;
        const scopeKey = `thread:${payload.parentThreadId}`;
        useReaderStore.getState().closeThreadTab(payload.threadId, scopeKey, "side", cur.readerAuthEpoch);
        void cur.refreshSideMenuData(payload.parentThreadId, scopeKey, { force: true, quiet: true });
      },
      onRetireSideThreads: async (threadIds, opts) => {
        await controllers.retireClosedSideThreads(threadIds, opts);
        const cur = sideCreateGuardStateRef.current;
        const curOwner = sideMenuOwnerThreadIdRef.current ?? workspaceStores.session.getState().selectedThreadId;
        if (curOwner) {
          void cur.refreshSideMenuData(curOwner, `thread:${curOwner}`, { force: true, quiet: true });
        }
      },
      onNotice: (msg, isErr) => sideCreateGuardStateRef.current.showNotice(msg, isErr),
      onChange: syncRelatedOpState,
    });
  }

  // 按 6072e9be6 恢复（LP-0680 / LP-0683）：认证就绪或切授权域时恢复 sessionStorage["elves-related-operations"] 挂起回执并启动 2s 轮询。
  useEffect(() => {
    if (authState.phase !== "connected" || !authState.authenticated) return;
    relatedOpCtrlRef.current?.restoreRelatedOperations();
    setRelatedOpRevision(prev => prev + 1);
  }, [authScopeKey, authState.authenticated, authState.phase]);

  useEffect(() => {
    if (transportConnected) {
      relatedOpCtrlRef.current?.scheduleRelatedOperationCheck();
    }
  }, [authScopeKey, transportConnected]);

  useEffect(() => {
    return () => {
      relatedOpCtrlRef.current?.dispose();
      relatedOpCtrlRef.current = null;
    };
  }, []);

  const handleCreateSideThread = useCallback(async () => {
    if (creating || !selectedThreadId || !activeScopeKey) return;
    const ownerParentId = selectedThreadId;
    const ownerAuthScope = authScopeKey;
    await sideCreateWaitQueueRef.current?.run({
      ownerParentId,
      ownerAuthScope,
      awaitPermissionWrite: (tid, scope) => aux.awaitPermissionWrite(tid, scope),
      isStillEligible: () => {
        const cur = sideCreateGuardStateRef.current;
        const curSelected = workspaceStores.session.getState().selectedThreadId;
        const curLoaded = workspaceStores.threadLive.getState().byThreadId[ownerParentId]?.thread as Record<string, unknown> | undefined;
        return (
          !cur.creating &&
          curSelected === ownerParentId &&
          (!curLoaded || curLoaded.id === ownerParentId) &&
          !relatedSessionView &&
          cur.authScope === ownerAuthScope &&
          cur.connected &&
          !cur.readOnly
        );
      },
      execute: async () => {
        try {
          await relatedOpCtrlRef.current?.runRelatedOperation("createSideThread");
        } catch (error) {
          if ((error as { readonly name?: unknown } | null)?.name === "AbortError") return;
          showNotice(error instanceof Error ? error.message : "新建侧边会话失败", true);
        }
      },
    });
  }, [activeScopeKey, authScopeKey, aux, creating, selectedThreadId, showNotice]);

  const handleCloseSideThread = useCallback(
    async (side: ReaderSideSessionData) => {
      if (creating || !selectedThreadId || !activeScopeKey || !side.threadId) return;
      try {
        await relatedOpCtrlRef.current?.runRelatedOperation("closeSideThread", {
          id: side.threadId,
          ephemeral: side.ephemeral,
        });
      } catch (error) {
        if ((error as { readonly name?: unknown } | null)?.name === "AbortError") return;
        showNotice(error instanceof Error ? error.message : "关闭侧边会话失败", true);
      }
    },
    [activeScopeKey, creating, selectedThreadId, showNotice],
  );

  const persistingSideIdsRef = useRef<Set<string>>(new Set());
  const handlePersistSideThread = useCallback(
    async (side: ReaderSideSessionData) => {
      const sideId = typeof side?.threadId === "string" ? side.threadId.trim() : "";
      const fallbackParent =
        relatedSessionView?.kind === "side" && relatedSessionView.threadId === sideId
          ? relatedSessionView.parentThreadId
          : (sideMenuOwnerThreadIdRef.current ?? selectedThreadId);
      const parentId = (side?.parentThreadId || fallbackParent || "").trim();
      if (creating || !sideId || !parentId || sideId === parentId || persistingSideIdsRef.current.has(sideId)) return;
      persistingSideIdsRef.current.add(sideId);
      try {
        const result = await reader.persistSideThreadRaw(sideId, parentId);
        const serverThread = result.thread && typeof result.thread === "object" ? (result.thread as Record<string, unknown>) : null;
        workspaceStores.threadLive.getState().ingestThreadMeta(sideId, {
          ...(serverThread ?? {}),
          ephemeral: false,
          canPersist: false,
          attachedToThreadId: parentId,
        });
        const ownerScopeKey = `thread:${parentId}`;
        reader.syncSideThreadState(sideId, { ephemeral: false, canPersist: false }, { scopeKey: ownerScopeKey, source: "event" });
        if (relatedSessionView && relatedSessionView.threadId === sideId) {
          setRelatedSessionView({ ...relatedSessionView, ephemeral: false });
        }
        useWorkspaceAuxStore.getState().setSideMenu(state => {
          const prev = state.snapshot;
          if (!prev || prev.threadId !== parentId) return state;
          return {
            ...state,
            snapshot: {
              ...prev,
              sideThreads: prev.sideThreads.map(item => (item.threadId === sideId ? { ...item, ephemeral: false, canPersist: false } : item)),
            },
          };
        });
        void refreshSideMenuData(parentId, ownerScopeKey, { force: true, quiet: true });
        showNotice("已转为持久侧边会话");
      } catch (error) {
        if ((error as { readonly name?: unknown } | null)?.name === "AbortError") return;
        showNotice(error instanceof Error ? error.message : "转为持久侧边失败", true);
      } finally {
        persistingSideIdsRef.current.delete(sideId);
      }
    },
    [creating, reader, refreshSideMenuData, relatedSessionView, selectedThreadId, showNotice],
  );

  const handleCheckRelatedOperation = useCallback((record: RelatedOperationRecord) => {
    void relatedOpCtrlRef.current?.resolveRelatedOperation(record, { allowSelection: true });
  }, []);

  const handleClearRelatedOperation = useCallback((record: RelatedOperationRecord) => {
    relatedOpCtrlRef.current?.clearTerminalUnknownRelatedOperation(record);
  }, []);

  const handleSubmitRenameSideThread = useCallback(async () => {
    if (!renameSideTarget || renameSideTarget.busy) return;
    const nextTitle = renameSideTarget.draft.trim();
    if (!nextTitle) return;
    setRenameSideTarget(prev => (prev ? { ...prev, busy: true } : null));
    try {
      const ok = await sidebar.renameThread(renameSideTarget.item.threadId, nextTitle);
      if (ok && selectedThreadId) {
        await refreshSideMenuData(selectedThreadId, activeScopeKey, { force: true, quiet: true });
      }
      setRenameSideTarget(null);
    } catch (error) {
      if ((error as { readonly name?: unknown } | null)?.name !== "AbortError") {
        showNotice(error instanceof Error ? error.message : "重命名侧边会话失败", true);
      }
      setRenameSideTarget(prev => (prev ? { ...prev, busy: false } : null));
    }
  }, [activeScopeKey, refreshSideMenuData, renameSideTarget, selectedThreadId, showNotice, sidebar]);

  const handleReturnToParentSession = useCallback(async () => {
    const parentId = resolveReturnParentThreadId(threadRec, relatedSessionView);
    // 按 6072e9be6 恢复（LP-0023 / LP-0684）：手机整页侧边返回父会话前先释放当前侧边在线租约并清理 relatedSessionView。
    if (selectedThreadId) {
      controllers.sidePresence.releaseThreadSidePresences(selectedThreadId);
    }
    // 按 6072e9be6 恢复（LP-0682 分支 1）：手机整页关联会话返回时执行退场动画监听 animationend/animationcancel 并在结束后按真实状态恢复 inert。
    if (effectiveIsMobile && typeof document !== "undefined" && typeof window !== "undefined") {
      const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
      const workspaceEl = document.querySelector<HTMLElement>(".workspace");
      const convEl = workspaceEl?.querySelector<HTMLElement>(".conversation");
      if (workspaceEl && convEl && !reducedMotion) {
        const layer = document.createElement("div");
        layer.className = "related-session-exit-layer";
        layer.inert = true;
        layer.setAttribute("aria-hidden", "true");
        const snapshot = convEl.cloneNode(true) as HTMLElement;
        layer.append(snapshot);
        document.body.append(layer);
        const exitLifecycle = runRelatedExitAnimationLifecycle({
          workspace: workspaceEl,
          snapshot,
          layer,
          hasSideCreationOverlay: () => Boolean(mobileSideCreation),
        });
        const prevRelated = relatedSessionView;
        await protocolReturnToParentSession();
        if (parentId && workspaceStores.session.getState().selectedThreadId === selectedThreadId) {
          try {
            // 按 6072e9be6 恢复（LP-0726）：返回父主会话失败时恢复原关联视图并向上抛错，由顶栏弹出错误 Toast。
            await switchSessionView({ thread: { id: parentId, title: "会话" }, replaceHistory: true, throwOnLoadError: true });
          } catch (error) {
            if (prevRelated) setRelatedSessionView(prevRelated);
            await exitLifecycle.promise;
            throw error;
          }
        }
        setRelatedSessionView(null);
        await exitLifecycle.promise;
        return;
      }
    }
    const prevRelated = relatedSessionView;
    await protocolReturnToParentSession();
    if (parentId && workspaceStores.session.getState().selectedThreadId === selectedThreadId) {
      try {
        // 按 6072e9be6 恢复（LP-0726）：返回父主会话失败时恢复原关联视图并向上抛错，由顶栏弹出错误 Toast。
        await switchSessionView({ thread: { id: parentId, title: "会话" }, replaceHistory: true, throwOnLoadError: true });
      } catch (error) {
        if (prevRelated) setRelatedSessionView(prevRelated);
        throw error;
      }
    }
    setRelatedSessionView(null);
  }, [controllers.sidePresence, effectiveIsMobile, mobileSideCreation, selectedThreadId, switchSessionView, threadRec]);

  // 按 6072e9be6 恢复（LP-0023 / LP-0684）：手机整页查看的侧边会话被原生关闭事件标记 sideThreadClosed 后立即释放租约并退回父会话。
  useEffect(() => {
    const isSideThreadClosed = threadRec?.sideThreadClosed === true;
    if (creating || !selectedThreadId || !isSideThreadClosed) {
      if (closedSideAutoReturnRef.current && closedSideAutoReturnRef.current !== selectedThreadId) {
        closedSideAutoReturnRef.current = null;
      }
      return;
    }
    const viewingSide = relatedSessionView?.threadId === selectedThreadId || threadRec?.viewKind === "side";
    if (!viewingSide || closedSideAutoReturnRef.current === selectedThreadId) return;
    closedSideAutoReturnRef.current = selectedThreadId;
    controllers.sidePresence.releaseThreadSidePresences(selectedThreadId);
    void handleReturnToParentSession();
  }, [controllers.sidePresence, creating, handleReturnToParentSession, selectedThreadId, threadRec?.sideThreadClosed, threadRec?.viewKind]);

  // 按 6072e9be6 恢复（LP-0023 / LP-0684 / LP-0194）：稳定侧边状态同步与面板注册回调，避免每次渲染生成新引用触发 SideSessionView React #185 死循环，
  // 并经 reader.subscribeSideThreadState 持续把同文档侧边面板已读/状态确认同步至外层 SideSessionMenu 快照。
  const handleSyncSideState = useCallback(
    (tid: string, patch: Partial<ReaderSideSessionData>, source?: "pane" | "related" | "event", scopeKey?: string) => {
      reader.syncSideThreadState(tid, patch, { scopeKey: scopeKey ?? activeScopeKey ?? undefined, source });
    },
    [activeScopeKey, reader],
  );
  useEffect(() => {
    return reader.subscribeSideThreadState((tid, nextState) => {
      useWorkspaceAuxStore.getState().setSideMenu(state => {
        const prev = state.snapshot;
        if (!prev) return state;
        const idx = prev.sideThreads.findIndex(item => item.threadId === tid);
        if (idx < 0) return state;
        const nextSideThreads = prev.sideThreads.slice();
        nextSideThreads[idx] = { ...nextSideThreads[idx]!, ...nextState };
        return { ...state, snapshot: { ...prev, sideThreads: nextSideThreads } };
      });
    });
  }, [reader]);
  const handleRegisterSidePane = useCallback(
    (tid: string, handle: SidePaneRuntimeHandle) => controllers.runtimeUiBridge.registerSidePane(tid, handle),
    [controllers.runtimeUiBridge],
  );
  const handleReturnFromMobileSubagent = useCallback(() => {
    if (activeScopeKey) useReaderStore.getState().setPanelOpen(false, activeScopeKey);
  }, [activeScopeKey]);

  // 按 6072e9be6 恢复（LP-0845 / LP-0726）：手机端或整页模式进入关联会话时推导顶栏思考深度/只读徽章/返回按钮，透传异步 Promise 以便失败弹 toast。
  const relatedHeader = useMemo(
    () =>
      buildWorkspaceRelatedHeader({
        creating,
        selectedThreadId,
        thread: threadRec ?? null,
        relatedView: relatedSessionView,
        models: modelState.list,
        onReturnToParent: handleReturnToParentSession,
      }),
    [creating, handleReturnToParentSession, modelState.list, selectedThreadId, threadRec],
  );

  useEffect(() => {
    if (!relatedHeader) {
      relatedEnterCleanupRef.current?.();
      relatedEnterCleanupRef.current = null;
      if (relatedSessionPrepared) setRelatedSessionPrepared(false);
    }
  }, [relatedHeader, relatedSessionPrepared]);

  useEffect(() => () => relatedEnterCleanupRef.current?.(), []);

  // 按 6072e9be6 恢复（LP-0181 / UI-007）：同授权域同步缓存已确认的 Claude/Antigravity 子智能体与侧边能力，
  // 并将会话菜单能力与快照严格绑定至归属父主会话（sideMenuOwnerThreadId），避免手机端从侧边返回父会话首帧清空或先灰再亮。
  const relatedCapCacheRef = useRef<Map<string, { subagents?: boolean; sideThreads?: boolean }>>(new Map());
  const mainRelatedCapCacheKey = !creating && selectedThreadId ? JSON.stringify([authScopeKey, selectedThreadId]) : "";
  if (mainRelatedCapCacheKey && threadRec && threadRec.id === selectedThreadId) {
    const caps = threadRec.capabilities as Record<string, unknown> | undefined;
    const prev = relatedCapCacheRef.current.get(mainRelatedCapCacheKey) ?? {};
    relatedCapCacheRef.current.set(mainRelatedCapCacheKey, {
      subagents: caps?.subagents === true ? true : caps?.subagents === false ? false : prev.subagents,
      sideThreads:
        threadRec.viewKind === "side" || threadRec.serviceSide === true || caps?.sideThreads === true
          ? true
          : caps?.sideThreads === false
            ? false
            : prev.sideThreads,
    });
  }
  const renderCachedMenuSnapshot =
    currentMenuAuthKey && sideMenuOwnerThreadId ? reader.getCachedRelatedSnapshot(sideMenuOwnerThreadId, { relatedScope: relatedScopeKey }) : null;
  const liveMenuSnapNonReactive = useWorkspaceAuxStore.getState().sideMenu.snapshot;
  const effectiveSideMenuSnapshot =
    !currentMenuAuthKey || !sideMenuOwnerThreadId
      ? null
      : liveMenuSnapNonReactive?.threadId === sideMenuOwnerThreadId
        ? liveMenuSnapNonReactive
        : renderCachedMenuSnapshot;
  const ownerRelatedCapCacheKey = sideMenuOwnerThreadId ? JSON.stringify([authScopeKey, sideMenuOwnerThreadId]) : "";
  if (
    ownerRelatedCapCacheKey &&
    ((isViewingSideThread && sideMenuOwnerThreadId !== selectedThreadId) || (effectiveSideMenuSnapshot?.sideThreads.length ?? 0) > 0)
  ) {
    const prevOwnerCaps = relatedCapCacheRef.current.get(ownerRelatedCapCacheKey) ?? {};
    if (prevOwnerCaps.sideThreads !== true) {
      relatedCapCacheRef.current.set(ownerRelatedCapCacheKey, { ...prevOwnerCaps, sideThreads: true });
    }
  }

  const cachedRelatedCaps = mainRelatedCapCacheKey ? relatedCapCacheRef.current.get(mainRelatedCapCacheKey) : undefined;
  const mainSubagentsEnabled = resolveMainSubagentsEnabled({
    creating,
    selectedThreadId,
    backend: activeBackend,
    thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
    sessionCapabilities: authState.capabilities,
    cachedEnabled: cachedRelatedCaps?.subagents === true,
  });
  const mainSideThreadsEnabled = resolveMainSideThreadsEnabled({
    creating,
    selectedThreadId,
    backend: activeBackend,
    thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
    sessionCapabilities: authState.capabilities,
    cachedEnabled: cachedRelatedCaps?.sideThreads === true,
  });
  const sideMenuOwnerThreadRec = !sideMenuOwnerThreadId
    ? null
    : sideMenuOwnerThreadId === selectedThreadId
      ? ((threadRec as Readonly<Record<string, unknown>> | null) ?? null)
      : ((workspaceStores.threadLive.getState().byThreadId[sideMenuOwnerThreadId]?.thread as Readonly<Record<string, unknown>> | undefined) ?? null);
  const sideMenuOwnerBackend: ConversationBackend =
    !sideMenuOwnerThreadId || sideMenuOwnerThreadId === selectedThreadId
      ? activeBackend
      : (() => {
          const liveSb = readLiveProjectedSidebarData();
          return inferConversationBackend(
            readNonEmptyString(sideMenuOwnerThreadRec?.backend) ??
              liveSb.recent.find(item => item.id === sideMenuOwnerThreadId)?.backend ??
              liveSb.pinned.find(item => item.id === sideMenuOwnerThreadId)?.backend ??
              liveSb.groups.flatMap(g => g.threads ?? []).find(item => item.id === sideMenuOwnerThreadId)?.backend,
            sideMenuOwnerThreadId,
          );
        })();
  const cachedOwnerRelatedCaps = ownerRelatedCapCacheKey ? relatedCapCacheRef.current.get(ownerRelatedCapCacheKey) : undefined;
  const sideMenuSubagentsEnabled = resolveMainSubagentsEnabled({
    creating,
    selectedThreadId: sideMenuOwnerThreadId,
    backend: sideMenuOwnerBackend,
    thread: sideMenuOwnerThreadRec,
    sessionCapabilities: authState.capabilities,
    cachedEnabled: cachedOwnerRelatedCaps?.subagents === true,
  });
  const sideMenuSideThreadsEnabled = resolveMainSideThreadsEnabled({
    creating,
    selectedThreadId: sideMenuOwnerThreadId,
    backend: sideMenuOwnerBackend,
    thread: sideMenuOwnerThreadRec,
    sessionCapabilities: authState.capabilities,
    cachedEnabled: cachedOwnerRelatedCaps?.sideThreads === true,
  });
  const ownerThreadHasCapabilities = Boolean(
    sideMenuOwnerThreadRec &&
      sideMenuOwnerThreadRec.id === sideMenuOwnerThreadId &&
      sideMenuOwnerThreadRec.capabilities &&
      typeof sideMenuOwnerThreadRec.capabilities === "object",
  );
  const sideMenuAwaitingOwnerThread = Boolean(
    !creating &&
      sideMenuOwnerThreadId &&
      transportConnected &&
      threadLoadError?.threadId !== sideMenuOwnerThreadId &&
      !ownerThreadHasCapabilities &&
      (sideMenuOwnerBackend === "claude" || sideMenuOwnerBackend === "antigravity"),
  );
  sideCreateGuardStateRef.current.sideThreadsEnabled = mainSideThreadsEnabled;

  // 按 6072e9be6 恢复（LP-0845 / LP-0022）：向 WorkspaceApp 完整透传全局键盘/返回键仲裁钩子及侧边能力门禁。
  const globalInputHooks = useMemo(
    () =>
      createWorkspaceGlobalInputHooks({
        creating,
        selectedThreadId,
        readOnly: authState.readOnly,
        connected: transportConnected,
        sideThreadsEnabled: mainSideThreadsEnabled,
        createSidePending,
        onCreateSideThread: () => void handleCreateSideThread(),
        turns: threadSlice?.turns as readonly Readonly<Record<string, unknown>>[] | undefined,
        stopComputerUse: () => {
          if (!selectedThreadId) return;
          return composer.stopGeneration(OWNER, selectedThreadId, {
            backend: activeBackend,
            bindingEpoch: conversation.getPaneIdentity().bindingEpoch,
            getBindingEpoch: () => conversation.getPaneIdentity().bindingEpoch,
            getCurrentThreadId: () => workspaceStores.session.getState().selectedThreadId,
            reloadThread: id => conversation.reloadThread(id),
            onNotice: showNotice,
          });
        },
        isQueueDragging: () => Boolean(queueDrag?.active),
        finishQueueDrag: () => {
          if (queueDrag) setQueueDrag(null);
        },
        isRelatedSessionOpen: () => Boolean(relatedHeader || relatedSessionView),
        returnToParentSession: handleReturnToParentSession,
        isSideCreationOpen: () => {
          if (mobileSideCreation || sideCreationView) return true;
          if (!activeScopeKey) return false;
          const session = useReaderStore.getState().sessions[activeScopeKey];
          const active = session?.tabs.find(tab => tab.id === session.activeTabId);
          return Boolean(session?.open && active?.kind === "side-creation");
        },
        requestSideCreationBack: () => {
          if (mobileSideCreation || sideCreationView) handleRequestMobileSideCreationBack();
          if (!activeScopeKey) return;
          const store = useReaderStore.getState();
          const session = store.sessions[activeScopeKey];
          const active = session?.tabs.find(tab => tab.id === session.activeTabId);
          if (session?.open && active?.kind === "side-creation") {
            if (active.requestId) handleSideCreationTabClose(activeScopeKey, active.requestId);
            store.closeTab(active.id, activeScopeKey);
          }
        },
        dismissQuoteSelectionToolbar: () => {
          if (typeof document === "undefined") return false;
          const synthetic = new Event("elves-native-back", { cancelable: true });
          if (handleOverlayEscape(synthetic, { kinds: ["quote-preview", "quote-toolbar"] })) return true;
          return workspaceStores.overlay.getState().hasOpenOverlay() && workspaceStores.closeTopReactOverlay("native-back");
        },
        onSyncMobileSubagentPopstate: state => {
          if (!activeScopeKey) return;
          const rec = state && typeof state === "object" ? (state as Record<string, unknown>) : null;
          if (!rec || !("elvesSubagent" in rec)) return;
          const store = useReaderStore.getState();
          const session = store.sessions[activeScopeKey];
          const subagentsTab = session?.tabs.find(tab => tab.kind === "subagents");
          if (subagentsTab) store.selectTab(subagentsTab.id, activeScopeKey);
        },
        // 按 6072e9be6 恢复（LP-0317 尾项）：window.focus 不再无条件聚焦输入区，统一交由 PromptComposer 内
        // createPromptFocusSnapshotController 的 11 条件快照控制器决定是否恢复焦点与选区，避免强抢焦点。
        closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
        onError: msg => showNotice(msg, true),
      }),
    [
      activeBackend,
      activeScopeKey,
      authState.readOnly,
      composer,
      conversation,
      createSidePending,
      creating,
      handleCreateSideThread,
      handleReturnToParentSession,
      mainSideThreadsEnabled,
      relatedHeader,
      selectedThreadId,
      showNotice,
      threadSlice?.turns,
      transportConnected,
    ],
  );

  // 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀。（LP-0486 按 6072e9be6 恢复）
  // 用户要求仅在当前对应会话存在实时后台任务时点亮编辑框发光描边；切换会话、新建会话、断线或任务归零后立即熄灭。（LP-0486 按 6072e9be6 恢复）
  const mainHasBackgroundTasks =
    !relatedHeader &&
    resolveComposerHasBackgroundTasks({
      creating,
      connected: activeConnected,
      selectedThreadId,
      thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
      sessionCapabilities: authState.capabilities,
      sideMenuBackgroundTasks: effectiveSideMenuSnapshot?.backgroundTasks ?? null,
      sideMenuThreadId: effectiveSideMenuSnapshot?.threadId ?? null,
    });
  const fileMentionDepsRef = useRef({
    activeConnected,
    supportsMentionSearch: authState.capabilities.workspaceMentionSearch === true,
    scopeKey: `${authScopeKey}:${activeScopeKey ?? ""}`,
    activeScopeKey,
    searchRemote: (target: WorkspaceFileMentionTarget, query: string, opts: { readonly supportsMentionSearch: boolean; readonly signal: AbortSignal }) =>
      composer.searchFileMentions(target, query, { supportsMentionSearch: authState.capabilities.workspaceMentionSearch === true, signal: opts.signal }),
  });
  fileMentionDepsRef.current = {
    activeConnected,
    supportsMentionSearch: authState.capabilities.workspaceMentionSearch === true,
    scopeKey: `${authScopeKey}:${activeScopeKey ?? ""}`,
    activeScopeKey,
    searchRemote: (target, query, opts) =>
      composer.searchFileMentions(target, query, { supportsMentionSearch: authState.capabilities.workspaceMentionSearch === true, signal: opts.signal }),
  };
  const fileMentionSearchRef = useRef<ReturnType<typeof createWorkspaceFileMentionSearchController> | null>(null);
  if (!fileMentionSearchRef.current) {
    fileMentionSearchRef.current = createWorkspaceFileMentionSearchController({
      isOnline: () => fileMentionDepsRef.current.activeConnected,
      getSupportsMentionSearch: () => fileMentionDepsRef.current.supportsMentionSearch,
      getScopeKey: () => fileMentionDepsRef.current.scopeKey,
      readLocalOpenFilePaths: () => {
        const key = fileMentionDepsRef.current.activeScopeKey;
        if (!key) return [];
        const session = useReaderStore.getState().sessions[key];
        return (session?.tabs ?? []).filter(tab => tab.kind === "file" && Boolean(tab.path)).map(tab => tab.path as string);
      },
      readLocalCachedChanges: () => {
        const key = fileMentionDepsRef.current.activeScopeKey;
        if (!key) return [];
        const session = useReaderStore.getState().sessions[key];
        const changesTab = session?.tabs.find(tab => tab.kind === "changes" && Array.isArray(tab.changesData));
        return (changesTab?.changesData ?? []).map(entry => ({ path: entry.path, status: entry.status }));
      },
      searchRemote: (target, query, opts) => fileMentionDepsRef.current.searchRemote(target, query, opts),
      onStateChange: next =>
        setFileSearch(prev =>
          prev.phase === next.phase &&
          prev.loading === next.loading &&
          prev.errorMessage === next.errorMessage &&
          prev.list.length === 0 &&
          next.list.length === 0
            ? prev
            : next,
        ),
    });
  }
  const handleSearchWorkspaceFiles = useCallback(
    (query: string) => {
      const target = creating ? (selectedProjectId ? { projectId: selectedProjectId } : null) : selectedThreadId ? { threadId: selectedThreadId } : null;
      // 按 6072e9be6 恢复（LP-0530 / LP-0535）：旧位置 assets/harness/features/composer/session-menu-controller.js:1478-1763；
      // 经统一搜索控制器接管离线错误态、本地空查询兜底、80/100ms 防抖、AbortController 中止与 workspaceMentionSearch 能力降级。
      fileMentionSearchRef.current?.search(target, query);
    },
    [creating, selectedProjectId, selectedThreadId],
  );
  useEffect(() => {
    fileMentionSearchRef.current?.cancel();
    return () => {
      fileMentionSearchRef.current?.cancel();
    };
  }, [activeScopeKey, authScopeKey]);
  const fileMentionContextValue = useMemo(
    () => ({ phase: fileSearch.phase, errorMessage: fileSearch.errorMessage }),
    [fileSearch.errorMessage, fileSearch.phase],
  );

  // 按 6072e9be6 恢复（LP-0138 尾项）：旧位置 assets/harness/features/claude-notices.js:8,31-53
  const claudeGoalNotice = useMemo(
    () =>
      projectClaudeGoalNoticeBanner({
        backend: activeBackend,
        scope: authScopeKey,
        threadId: creating ? null : selectedThreadId,
        goalNotice: threadRec?.goalNotice,
      }),
    [activeBackend, authScopeKey, creating, selectedThreadId, threadRec?.goalNotice],
  );

  // 用户要求冷启动常驻无底板 Logo 页：仅在页面生命周期首次 connected 后等待恢复上次会话及首屏历史落地，
  // 避免先闪现新建会话欢迎页；一旦退出遮罩即永久关闭，不影响会话内正常切换占位。
  const [bootOverlayDismissed, setBootOverlayDismissed] = useState(false);
  const [bootOverlayLeaving, setBootOverlayLeaving] = useState(false);
  const [bootOverlaySlow, setBootOverlaySlow] = useState(false);
  const bootConnected = authState.authenticated && authState.phase === "connected";
  const isOfflineNow = typeof navigator !== "undefined" && navigator.onLine === false;
  const bootOverlayShouldSettle =
    bootConnected &&
    shouldSettleColdStartOverlay({
      bootRestoreState,
      creating,
      selectedThreadId,
      transcriptLength: transcriptItems.length,
      threadSliceId: threadSlice?.thread?.id ?? null,
      threadSliceSyncState: threadSlice?.syncState ?? null,
      threadSliceTranscriptChecking: threadSlice?.transcriptChecking === true,
      loadingThreadId,
      threadLoadErrorThreadId: threadLoadError?.threadId ?? null,
      missingThreadId,
      historyError: activeMainHistoryError || null,
      isOffline: isOfflineNow,
      instancesSettled: sessionInstancesLoaded || runtime.initialInstancesSettled,
    });

  useEffect(() => {
    if (!bootConnected || bootOverlayDismissed || bootOverlayLeaving) return;
    if (bootOverlayShouldSettle) {
      const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
      if (reducedMotion) {
        setBootOverlayDismissed(true);
      } else {
        setBootOverlayLeaving(true);
      }
    }
  }, [bootConnected, bootOverlayDismissed, bootOverlayLeaving, bootOverlayShouldSettle]);

  useEffect(() => {
    if (!bootOverlayLeaving || bootOverlayDismissed) return;
    const timer = setTimeout(() => setBootOverlayDismissed(true), BOOT_OVERLAY_EXIT_MS);
    return () => clearTimeout(timer);
  }, [bootOverlayDismissed, bootOverlayLeaving]);

  useEffect(() => {
    if (!bootConnected || bootOverlayDismissed || bootOverlayLeaving) return;
    const timer = setTimeout(() => setBootOverlaySlow(true), BOOT_SLOW_RECOVERY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [bootConnected, bootOverlayDismissed, bootOverlayLeaving]);

  // 无上次会话或尚在检查上次会话时保持与首帧一致的「正在加载工作区…」，仅命中具体会话时切到「正在加载最新消息…」，
  // 并在遮罩淡出期间冻结当前文案，消除「加载工作区 -> 打开上次会话 -> 加载工作区」反复跳字。
  const rawBootOverlayCaption = bootRestoreState.status === "opening-thread" ? "正在加载最新消息…" : "正在加载工作区…";
  const frozenBootCaptionRef = useRef(rawBootOverlayCaption);
  if (!bootOverlayLeaving) {
    frozenBootCaptionRef.current = rawBootOverlayCaption;
  }
  const bootOverlayCaption = bootOverlayLeaving ? frozenBootCaptionRef.current : rawBootOverlayCaption;
  const showBootOverlay = bootConnected && !bootOverlayDismissed;

  if (!authState.authenticated || authState.phase !== "connected") {
    return (
      <LoginScreen
        authState={authState}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        settingsRuntimeBridge={runtime.settingsRuntimeBridge}
        onSubmitAccessKey={auth.loginWithAccessKey}
        onCheckLoginStatus={auth.checkLoginStatus}
        onRetryNative={auth.recoverNativeAuth}
        onRetryConnection={auth.connectSession}
        onLogout={isDesktopClient ? undefined : opts => auth.logout(opts)}
        className={className}
      />
    );
  }

  // 按 6072e9be6 恢复（LP-0730）：打开退出确认框时快照当前 deviceId，确认期间若设备授权变更则中止登出。
  const requestLogout = isDesktopClient ? undefined : () => setConfirmDialog({ open: true, payload: { kind: "logout", expectedDeviceId: authState.deviceId } });
  const loggingOut = confirmBusy && confirmDialog.open && confirmState?.kind === "logout";
  const removeTarget = confirmDialog.open && confirmState?.kind === "remove-project" ? confirmState.project : null;
  const confirmDialogContent = resolveRootConfirmDialogContent(confirmState);
  const queuedIds = queuedMessages.map(m => m.id);
  const withThread =
    <A extends unknown[]>(fn: (tid: string, ...args: A) => unknown) =>
    (...args: A) => {
      if (selectedThreadId) void fn(selectedThreadId, ...args);
    };
  // 订阅 queueEditRecoveryTick / relatedOpRevision 确保核对/解锁后立即重绘；O(1) 映射读取无需 Hook（位于登录早退分支之后）。
  const queuedEditRecovery = queueEditRecoveryTick >= 0 && !creating && selectedThreadId ? approval.getQueuedEditRecoveryState(selectedThreadId) : null;
  const relatedOperationBanners =
    relatedOpRevision >= 0 && !creating && selectedThreadId ? (relatedOpCtrlRef.current?.selectBanners({ parentThreadId: selectedThreadId }) ?? []) : [];

  const notifyDockOutcome = (result: unknown, targetThreadId?: string | null) => {
    void Promise.resolve(result)
      .then(res => {
        if (!res || typeof res !== "object") return;
        const rec = res as { readonly status?: string; readonly error?: string };
        if ((rec.status === "failed" || rec.status === "validation_error") && rec.error) {
          emitThreadScopedNotice(targetThreadId, rec.error, true);
        }
      })
      .catch(err => {
        if (err instanceof Error && err.message) {
          emitThreadScopedNotice(targetThreadId, err.message, true, err);
        }
      });
  };
  const cancelOrDecline = (tid: string, id: string, kind: string, method?: string) =>
    kind === "cancel" ? approval.cancelElicitation(OWNER, tid, id, method) : approval.declineElicitation(OWNER, tid, id, method);
  const findQuestion = (id: string) => receiptOwner?.questions.find(q => q.id === id);

  // O(1) 侧边菜单访问纯计算，禁止在登录态早退分支后调用 React Hook（防止切入 connected 态触发 React error #310）。
  const sideMenuAccess = resolveSideSessionMenuAccess({
    creating,
    selectedThreadId,
    relatedHeader,
    threadViewKind: readNonEmptyString(threadRec?.viewKind),
    relatedViewKind: relatedSessionView?.kind ?? null,
  });
  const sideMenuCovered = resolveSideSessionMenuCovered({
    relatedHeader,
    hasRelatedSessionView: Boolean(relatedSessionView),
    isMobileLayout: effectiveIsMobile,
    isAndroidContainer,
    readerOpen,
    mobileSideCreationOpen: Boolean(mobileSideCreation),
  });

  // 按 6072e9be6 恢复（LP-0600 / LP-0128）：旧位置 assets/harness/features/goal/composer.js:78-101；
  // 推导单源目标模式 13 条阻断原因，驱动 + 菜单/斜杠菜单禁用说明与提交前阻断。
  const goalComposerReasonContext: GoalComposerReasonInput = {
    session:
      authState.sessionSnapshot ??
      (authState.authenticated ? { device: { id: authState.deviceId }, readOnly: authState.readOnly, capabilities: authState.capabilities } : null),
    creating,
    selectedThreadId: creating ? null : selectedThreadId,
    thread: creating ? null : (threadRec ?? null),
    backend: activeBackend,
    connected: activeConnected,
    busy: mainTargetBusy,
    stopping: isStoppingRun,
    readOnly: mainThreadReadOnly,
    readOnlyMessage: String(threadReadOnlyMessage(threadRec ?? null) || "当前只读"),
    temporarySide: Boolean(isViewingSideThread && threadRec?.ephemeral === true),
    editingMessage: Boolean(inlineOp.editId),
    editingQueued: aux.editingQueued,
    deletionLocked: selectedThreadDeleting,
    threadDeleted: Boolean(
      !creating && selectedThreadId && workspaceStores.sidebar.getState().isThreadDeleted(selectedThreadId, authState.deviceId || undefined),
    ),
    compactionLocked: compactionLocked || Boolean(!creating && selectedThreadId && isProtocolCompactionLocked(selectedThreadId)),
    activeThread: isRunning,
    hasPending: hasActivePendingReceipt,
    unknownGoalRecovery: Boolean(!creating && selectedThreadId && goalComposerRecoveries.get(selectedThreadId)?.recoveryState === "unknown"),
    // 按 6072e9be6 恢复（LP-0061 C2-0448 / LP-0488）：透传 creating、instanceId 与已加载的 modelState.nativeCapabilities，按当前 Claude 实例目录读取原生 goal 能力。
    claudeGoalSupported:
      activeBackend !== "claude" ||
      Boolean(
        claudeCommandSupported("goal", {
          creating,
          instanceId: activeInstanceId,
          backend: activeBackend,
          thread: threadRec,
          nativeCapabilities: modelState.nativeCapabilities,
        }),
      ),
    // 按 6072e9be6 恢复（LP-0213）：旧位置 scripts/harness-ui-state/13-context-menu-live-store.case.mjs:2676；
    // 经 composer.catalog.antigravityCommandSupported 按当前会话/项目工作区隔离判定 AGY 原生目标能力。
    antigravityGoalSupported:
      (void skillCatalogRevision,
      resolveMainAntigravityGoalSupported({
        backend: activeBackend,
        catalog: composer.catalog,
        creating,
        threadId: creating ? null : selectedThreadId,
        projectId: creating ? selectedProjectId : null,
        instanceId: activeInstanceId,
        cwd: readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarProjects.find(p => p.id === selectedProjectId)?.path ?? "",
        thread: creating ? null : threadRec,
      })),
  };
  goalComposerReasonContextRef.current = goalComposerReasonContext;
  const goalDisabledReason = activeInstanceDisabled ? activeInstanceDisabledReason : goalComposerReason({ ...goalComposerReasonContext, submitting: false });
  // 按 6072e9be6 恢复（LP-0600）：已进入 Codex 目标模式且上下文压缩锁定时，发送按钮提示改为提交态精确说明（「可继续编辑目标，压缩完成后再创建」），
  // 未进入目标模式时仍使用 + 菜单/斜杠菜单的启动态禁用原因（「请等待上下文压缩完成后再设置目标」）。
  const goalSubmitDisabledReason = activeInstanceDisabled
    ? activeInstanceDisabledReason
    : goalComposerReason({ ...goalComposerReasonContext, submitting: true });
  const effectivePaneGoalDisabledReason =
    mainDraftGoalMode && goalComposerReasonContext.compactionLocked && activeBackend === "codex" && goalSubmitDisabledReason
      ? goalSubmitDisabledReason
      : goalDisabledReason;

  // 按 6072e9be6 恢复（LP-0598）：旧位置 assets/harness/features/goal/composer-submission.js:238-346，推导目标输入提交恢复横幅与全套交互回调。
  void goalUiRevision;
  const currentGoalNewDraftKey = `new:${selectedProjectId || ""}:${activeBackend || "codex"}:${activeInstanceId || ""}`;
  const goalComposerRecoveryModel = resolveGoalComposerRecoveryModel({
    recoveries: goalComposerRecoveries as ReadonlyMap<string, GoalComposerRecoveryRecord>,
    selectedThreadId: creating ? null : selectedThreadId,
    creating,
    currentNewDraftKey: currentGoalNewDraftKey,
    currentDeviceId: authState.deviceId || "",
    activePendingId: mainTargetPending?.receiptId ?? mainTargetPending?.clientMessageId ?? null,
    threadPendingReceipt: mainTargetPending
      ? {
          id: mainTargetPending.receiptId ?? mainTargetPending.clientMessageId,
          receiptId: mainTargetPending.receiptId,
          threadId: mainTargetPending.threadId,
        }
      : null,
    hasUnfinishedGoal: Boolean(!creating && unfinishedGoal(rawThreadGoal)),
    connected: activeConnected,
    busy: mainTargetBusy,
    editingMessage: Boolean(inlineOp.editId),
    editingQueued: aux.editingQueued,
    readOnly: mainThreadReadOnly,
    deletionLocked: selectedThreadDeleting,
  });
  const goalComposerRecoveryProps: GoalComposerRecoveryBannerProps | null = goalComposerRecoveryModel
    ? {
        model: goalComposerRecoveryModel,
        onOpenCreatedThread: targetId => {
          void switchSessionView({ thread: { id: targetId, title: "会话" } });
        },
        onCheckReceipt: async record => {
          if (!record?.id) return;
          const livePending = workspaceStores.receipt.getState().findPendingByReceiptId(OWNER, record.id);
          if (livePending && (livePending.receiptId === record.id || livePending.clientMessageId === record.id)) {
            await composer.pollPendingReceipt(OWNER, record.id, { threadId: selectedThreadId }).finally(() => bumpGoalUiRevision());
            return;
          }
          try {
            const receipt = await transport.request(`/api/receipts/${record.id}`, { method: "GET" });
            await getPendingHostHooks().applyGoalComposerReceipt?.(record, receipt);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error ?? "未知错误");
            showNotice(`原目标回执尚未确认：${msg}`, true);
          } finally {
            bumpGoalUiRevision();
          }
        },
        onManualVerify: async record => {
          const recoveryThreadId = (goalRecordThreadId(record) as string | null) || null;
          const recoveryPayload = (record.payload ?? {}) as Record<string, unknown>;
          const recoveryTargetKey = buildReceiptTargetKey(
            recoveryThreadId
              ? { threadId: recoveryThreadId }
              : {
                  creating: true,
                  backend: typeof recoveryPayload.backend === "string" ? recoveryPayload.backend : activeBackend,
                  instanceId: typeof recoveryPayload.instanceId === "string" ? recoveryPayload.instanceId : activeInstanceId,
                  projectId: typeof recoveryPayload.projectId === "string" ? recoveryPayload.projectId : selectedProjectId,
                },
          );
          const livePending = recoveryTargetKey ? workspaceStores.receipt.getState().getPendingForTarget(OWNER, recoveryTargetKey) : null;
          const livePendingId = livePending?.receiptId ?? livePending?.clientMessageId ?? null;
          const sameThreadOtherPending = Boolean(
            livePending && (!recoveryThreadId || !livePending.threadId || livePending.threadId === recoveryThreadId) && livePendingId !== record.id,
          );
          if (sameThreadOtherPending) {
            showNotice("请先核对当前提交回执", true);
            return;
          }
          // 不得在确认弹窗前提前写入 savePending(record)，否则用户取消弹窗会污染 elves-pending 并劫持新建会话。（LP-0598 按 6072e9be6 恢复）
          await controllers.manuallyResolveGoalComposer(record).finally(() => bumpGoalUiRevision());
        },
        onRestoreDraft: record => {
          const busyNow = workspaceStores.receipt.getState().getActivityForTarget(OWNER, mainTargetKey).busy === true;
          if (busyNow || inlineOp.editId || aux.editingQueued || mainThreadReadOnly || selectedThreadDeleting) return;
          const cur = draftRef.current;
          const rawDraft = (record.draft ?? {}) as Record<string, unknown>;
          // 按 6072e9be6 恢复（LP-0599）：恢复目标草稿时完整保留 record.draft 中的 scheduledAtMs、queueInsertBeforeIds、permissionMode、permissionBackend 与 goalMode 标识。
          const restoredScheduledAtMs =
            typeof rawDraft.scheduledAtMs === "number" && Number.isFinite(rawDraft.scheduledAtMs) && rawDraft.scheduledAtMs > 0 ? rawDraft.scheduledAtMs : null;
          const restoredQueueInsertBeforeIds = Array.isArray(rawDraft.queueInsertBeforeIds)
            ? rawDraft.queueInsertBeforeIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            : null;
          const restoredPermissionMode =
            typeof rawDraft.permissionMode === "string" && rawDraft.permissionMode.trim() ? rawDraft.permissionMode.trim() : undefined;
          const restoredPermissionBackend =
            rawDraft.permissionBackend === "codex" || rawDraft.permissionBackend === "claude" || rawDraft.permissionBackend === "antigravity"
              ? rawDraft.permissionBackend
              : undefined;
          const restoredGoalMode = (typeof rawDraft.goalMode === "string" && rawDraft.goalMode.trim() ? rawDraft.goalMode.trim() : true) as unknown as boolean;
          const nextDraft: ComposerDraftPayload = {
            ...EMPTY_COMPOSER_DRAFT,
            text: typeof rawDraft.text === "string" ? rawDraft.text : "",
            skills: Array.isArray(rawDraft.skills) ? rawDraft.skills : [],
            fileMentions: Array.isArray(rawDraft.fileMentions) ? rawDraft.fileMentions : [],
            inlineQuotes: Array.isArray(rawDraft.inlineQuotes) ? rawDraft.inlineQuotes : [],
            quotes: Array.isArray(rawDraft.quotes) ? rawDraft.quotes : [],
            attachments: Array.isArray(rawDraft.attachments) ? rawDraft.attachments : [],
            goalMode: restoredGoalMode,
            scheduledAtMs: restoredScheduledAtMs,
            ...(restoredQueueInsertBeforeIds && restoredQueueInsertBeforeIds.length > 0 ? { queueInsertBeforeIds: restoredQueueInsertBeforeIds } : {}),
            ...(restoredPermissionMode ? { permissionMode: restoredPermissionMode } : {}),
            ...(restoredPermissionBackend ? { permissionBackend: restoredPermissionBackend } : {}),
          };
          const hasOtherDraft = !areDraftContentsEqual(cur, nextDraft) && Boolean(cur.text || cur.skills.length || cur.attachments.length || cur.goalMode);
          if (hasOtherDraft) {
            showNotice("当前输入已有其他草稿，请先保留该草稿，再恢复本次目标。", true);
            return;
          }
          applyMainDraft(nextDraft, { dirty: true });
          void composer.saveDraft(creating ? null : selectedThreadId, nextDraft, { force: true }).catch(() => {});
          focusPromptEditorAtEnd(composerEditorHandleRef.current);
        },
        onDismiss: record => {
          // 按 6072e9be6 恢复（LP-0600）：统一走 protocol/conversation/pending.ts 单源 dismissGoalComposerRecovery（含守卫、去重落盘与 recoveryStore 清理）。
          const activePendingId = mainTargetPending?.receiptId ?? mainTargetPending?.clientMessageId ?? null;
          dismissGoalComposerRecovery(record, {
            deviceId: authState.deviceId || "",
            activePendingId,
            scope: authState.authScope || authState.deviceId || null,
            onNotice: showNotice,
          });
          bumpGoalUiRevision();
        },
      }
    : null;

  const activeConversationWslDistro =
    (typeof threadRec?.wslDistribution === "string" && threadRec.wslDistribution.trim() ? threadRec.wslDistribution : null) ??
    sessionInstances.find(inst => inst.id === activeInstanceId)?.wslDistribution ??
    null;
  const activeConversationIsWsl = !creating && isWslExecutionInstance(activeInstanceId, activeConversationWslDistro);

  return (
    <ComposerFileMentionStateContext.Provider value={fileMentionContextValue}>
      <WorkspaceApp
        className={className}
        activeRoute={activeRoute}
        relatedHeader={relatedHeader}
        relatedPrepared={relatedSessionPrepared}
        globalInputHooks={globalInputHooks}
        conversationTitle={activeConversationTitle}
        conversationSubtitle={activeConversationSubtitle}
        conversationBackend={creating ? null : activeBackend}
        conversationIsWsl={activeConversationIsWsl}
        creatingConversation={creating}
        handoverEnteringThreadId={currentCreatedHandover?.threadId ?? null}
        connectionIndicator={{
          ...runtime.connectionIndicator,
          subscribeMainAuxStore: true,
          onProbe: () => void runtime.refreshConnection(),
        }}
        sessionTools={{
          hidden: !activeScopeKey,
          onOpenChanges: () => openReaderTab("changes"),
          onOpenFiles: () => openReaderTab("files"),
          onOpenBackgroundTasks: !creating && Boolean(selectedThreadId) ? () => openReaderTab("records") : undefined,
          onOpenSubagents: () => openReaderTab("subagents"),
          subagentsEnabled: mainSubagentsEnabled,
          sideThreadsEnabled: mainSideThreadsEnabled,
          canCreateSideThread: mainSideThreadsEnabled && !authState.readOnly,
        }}
        sideSessionMenu={{
          subscribeMainAuxStore: true,
          ownerThreadId: sideMenuOwnerThreadId,
          snapshot: renderCachedMenuSnapshot,
          previousSnapshot: renderCachedMenuSnapshot,
          backgroundScope: backgroundScopeKey,
          backgroundListError: "",
          connected: transportConnected,
          // 按 6072e9be6 恢复（LP-0168）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:1486-1567 & session-menu.js:1102
          covered: sideMenuCovered,
          // 按 6072e9be6 恢复（LP-0769）：旧位置 assets/harness/session-menu.js:869
          sideThreadView: sideMenuAccess.sideThreadView,
          readOnly: authState.readOnly,
          hasSelectedThread: !creating && Boolean(sideMenuOwnerThreadId),
          keepPendingSubagents: sideMenuAwaitingOwnerThread,
          keepPendingSideThreads: sideMenuAwaitingOwnerThread && sideMenuOwnerBackend === "antigravity",
          authEpoch: readerAuthEpoch,
          isDesktopClient,
          isAndroidContainer,
          subagentsEnabled: sideMenuSubagentsEnabled,
          sideThreadsEnabled: sideMenuSideThreadsEnabled,
          createSidePending,
          onBackgroundTasksSync: handleSideMenuBackgroundTasksSync,
          onOpenChange: nextOpen => {
            if (nextOpen && !sideMenuCovered && !creating && sideMenuOwnerThreadId && transportConnected) {
              // 用户要求会话菜单的子智能体与侧边会话静默读取加载，展开刷新失败时不弹错误提示也不在菜单内展示失败文案。
              void refreshSideMenuData(sideMenuOwnerThreadId, sideMenuOwnerScopeKey, { force: true, quiet: true });
            }
          },
          onOpenChanges: () => openReaderTab("changes"),
          onOpenFiles: () => openReaderTab("files"),
          // 按 6072e9be6 恢复（LP-0729）：旧位置 assets/harness/features/shell.js:959-968，手机/Android 会话菜单浏览器入口校验 FRP 后拉起内置浏览器。
          onOpenBrowser: () => {
            void openSideMenuAndroidBrowser({
              routes: remoteChannelRoutes(),
              creating,
              selectedThreadId,
              relatedSessionView,
              onNotice: showNotice,
              openBrowser: openAndroidBrowser,
            });
          },
          onOpenTaskRecords: !creating && Boolean(selectedThreadId) ? () => openReaderTab("records") : undefined,
          onOpenTask: openTaskTab,
          onOpenSubagent: openSubagentTab,
          onOpenSubagentsList: () => openReaderTab("subagents"),
          onOpenSideThread: openSideTab,
          onCreateSideThread: () => void handleCreateSideThread(),
          onRenameSideThread: side => setRenameSideTarget({ item: side, draft: side.title || "", busy: false }),
          onPersistSideThread: side => void handlePersistSideThread(side),
          onCloseSideThread: side => void handleCloseSideThread(side),
        }}
        openIn={
          isDesktopClient
            ? {
                workspaceOpenIn: workspaceOpenInSupported,
                isDesktopClient,
                authScope: authState.authScope || "local",
                explorerIconFallback,
                creating,
                readOnlyApartFromOwnership: authState.readOnly,
                elvesOwnsSession: Boolean(!creating && selectedThreadId && !threadSlice?.externalWriter),
                fallbackThreadMeta,
                thread: activeThreadMeta
                  ? {
                      id: activeThreadMeta.id,
                      cwd: readNonEmptyString(activeThreadMeta.cwd) ?? null,
                      backend: readNonEmptyString(activeThreadMeta.backend) ?? null,
                      instanceId: readNonEmptyString(activeThreadMeta.instanceId) ?? null,
                      wslDistribution: readNonEmptyString((activeThreadMeta as Record<string, unknown>).wslDistribution) ?? null,
                      externalWriter: threadSlice?.externalWriter === true ? { owner: "external" } : null,
                      running: isRunning,
                    }
                  : null,
                onFetchTargets: async (signal, opts) => await reader.loadOpenInTargets(readerIdentity, undefined, { signal, force: opts?.force === true }),
                onOpenTarget: async (target, opts) => {
                  const res = await reader.openInApplication(readerIdentity, target.target, {
                    releaseHarness: opts?.releaseElvesOwnership === true,
                  });
                  // 对齐 6072e9be6 features/session/open-in.js:247-252：终端 CLI 启动并登记占用需 1~2 秒，稍后静默刷新会话状态以同步占用提示。
                  if (OPEN_IN_INSTANCE_CLI_IDS.has(target.target) && selectedThreadId) {
                    const tid = selectedThreadId;
                    for (const delay of [2500, 7000]) {
                      setTimeout(() => {
                        if (workspaceStores.session.getState().selectedThreadId === tid) {
                          void conversation
                            .selectAndLoadThread(tid, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true })
                            .catch(() => {});
                        }
                      }, delay);
                    }
                  }
                  return res;
                },
                onNoticeError: msg => showNotice(msg, true),
              }
            : undefined
        }
        onSelectRoute={nextRoute => void handleSelectRoute(nextRoute)}
        navigation={{
          platform,
          osPlatform,
          desktopRemoteAccess: authState.capabilities.desktopRemoteAccess !== false,
          isSessionWindow,
          desktopUpdate: runtime.desktopUpdate,
          onTriggerDesktopUpdate: () => void runtime.triggerDesktopUpdate(),
          onLogout: requestLogout,
          loggingOut,
        }}
        sidebar={{
          subscribeSessionSidebar: true,
          projectSessionSidebar,
          groups: [],
          recentThreads: [],
          pinnedThreads: [],
          instances: sessionInstances,
          selectedThreadId: creating ? null : selectedThreadId,
          enteringThreadId: currentCreatedHandover?.threadId ?? null,
          // 按 6072e9be6 恢复（LP-0049）：旧位置 assets/harness/features/sidebar/list.js:673-688；
          // 透传所属主会话聚焦 ID，支持手机/整页进入侧边或子智能体时主会话原地保位，切往设置/远程会话或新建态时进入切离缓冲。
          focusedThreadId: resolvePriorityFocusedThreadId({
            activeRoute,
            creating,
            selectedThreadId,
            relatedSessionView,
            threadMeta: threadRec as { readonly parentThreadId?: string | null; readonly openedFromThreadId?: string | null } | null,
          }),
          // 按 6072e9be6 恢复（LP-0733）：旧位置 assets/harness/features/sidebar/filters.js:47-82；受控读写共享设置 sessionFilter。
          instanceFilter: effectiveSessionFilter,
          activeProjectId: selectedProjectId,
          readOnly: authState.readOnly,
          anyBackendConnected,
          isThreadBackendConnected,
          canOpenInWindow: hasDesktopWindowOpenBridge,
          // 按 v0.1.3 基线还原（UIP-0099 / UIP-0100）：本机桌面项目右键第 3 项显示「在资源管理器中打开」并复用彩色 File Explorer PNG；远程 PC、手机、PWA 与 Android 不提供。
          canOpenInExplorer: isDesktopClient && workspaceOpenInSupported,
          explorerIconFallback,
          canOpenInLocalApp: isDesktopClient && workspaceOpenInSupported,
          // 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:671；
          // 必须同时核对 conversationNamingMessages === true 与共享设置 conversationNaming.enabled。
          canAutoNameThread: canShowThreadAutoNamingActions({
            capabilities: authState.capabilities,
            sharedSettings: sharedSettingsSnap,
            currentScope: sharedSettingsScopeKey,
          }),
          hasUnsentDraft: checkThreadHasUnsentDraft,
          priorityClearing,
          onSelectThread: thread => void switchSessionView({ thread }),
          onInstanceFilterChange: nextFilter => void sidebar.setSessionFilter(nextFilter, saveSharedSettings),
          onViewModeChange: mode => void sidebar.setViewMode(mode),
          onToggleShowPinnedInRecent: show => void sidebar.setShowPinned(show),
          onPrioritySortChange: sort => void sidebar.setPrioritySort(sort),
          onClearPriorityRead: ids => void sidebar.clearRecentPriority(ids, { allowError: true }),
          onLoadMore: () => void sidebar.loadMoreSidebar(),
          onNewSession: () => void switchSessionView({ projectId: resolveSelectedThreadProjectId() }),
          onNewSessionInProject: project => void switchSessionView({ projectId: project.id }),
          onAddProject: isDesktopClient ? () => void runtime.requestAddFolder() : undefined,
          onTogglePinThread: thread => void sidebar.togglePinThread(thread.id, !thread.pinned),
          onTogglePinProject: project => void sidebar.togglePinProject(project.id, !project.pinned),
          onRemoveProject: project => setConfirmDialog({ open: true, payload: { kind: "remove-project", project } }),
          onOpenProjectInExplorer:
            isDesktopClient && workspaceOpenInSupported
              ? project => {
                  void reader.openInApplication({ scopeKey: `project:${project.id}`, projectId: project.id }, "fileManager").catch(err => {
                    if ((err as { readonly name?: unknown } | null)?.name === "AbortError") return;
                    showNotice(err instanceof Error ? err.message : "无法打开工作区应用。", true);
                  });
                }
              : undefined,
          onToggleReadThread: thread => void sidebar.toggleThreadUnread(thread.id, !thread.hasUnreadTurn),
          // 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:674-699,738-773；
          // 不吞 renameThread 返回值：不可修改且授权未变时抛错阻止误关弹窗，顶部标题刷新直连 conversation.reloadThread 以便捕获并提示失败原因。
          onSubmitRenameThread: async (thread, title) => {
            const startScope = controllers.auth.getState().authScope || "";
            const ok = await sidebar.renameThread(thread.id, title, {
              reloadSelectedThread: () => conversation.reloadThread(thread.id),
            });
            if (ok) return true;
            if ((controllers.auth.getState().authScope || "") !== startScope) return true;
            throw new Error("当前无法修改此会话名称，请检查连接和授权后重试。");
          },
          onAutoNameThread: async (thread, mode) => {
            const startScope = controllers.auth.getState().authScope || "";
            const ok = await sidebar.triggerConversationNaming(thread.id, mode);
            if (ok) return true;
            if ((controllers.auth.getState().authScope || "") !== startScope) return true;
            return false;
          },
          onOpenThreadInWindow: isDesktopClient ? thread => void runtime.openThreadInWindow(thread.id) : undefined,
          onLoadThreadOpenInTargets: isDesktopClient ? async thread => (await reader.loadOpenInTargets({ threadId: thread.id })).targets : undefined,
          onOpenThreadInTarget: isDesktopClient
            ? async (thread, target) => {
                // 按 6072e9be6 恢复（LP-0196）：旧位置 features/session/open-in.js:211-265,580-610；
                // 会话右键「打开方式」经 executeThreadContextOpenIn 执行实时 occupancy 强刷、确认释放、五维归属复核与延时重载。
                const findThreadInSidebar = (tid: string): SidebarThreadEntry | null => {
                  const data = readLiveProjectedSidebarData();
                  for (const entry of [...data.recent, ...data.pinned]) {
                    if (entry.id === tid) return entry;
                  }
                  for (const group of data.groups) {
                    const hit = (group.threads ?? []).find(entry => entry.id === tid);
                    if (hit) return hit;
                  }
                  return null;
                };
                await executeThreadContextOpenIn({
                  thread,
                  target,
                  getContextSnapshot: () => {
                    const cur = sideCreateGuardStateRef.current;
                    const liveEntry = findThreadInSidebar(thread.id);
                    return {
                      authScope: cur.authScope,
                      transport: cur.isDesktopClient ? "desktop" : "remote",
                      workspaceOpenIn: cur.workspaceOpenInSupported,
                      isThreadAvailable: () => Boolean(liveEntry),
                      currentInstanceId: liveEntry?.instanceId ?? "",
                    };
                  },
                  loadFreshTargets: async item => (await reader.loadOpenInTargets({ threadId: item.id }, undefined, { force: true })).targets,
                  confirmRelease: (title, body, confirmLabel) => requestProtocolConfirm(title, body, confirmLabel, false, "open-in"),
                  openInApplication: (tid, appTarget, opts) => reader.openInApplication({ threadId: tid }, appTarget, opts),
                  onNotice: showNotice,
                  scheduleReload: (tid, delays) => {
                    for (const delay of delays) {
                      setTimeout(() => {
                        if (workspaceStores.session.getState().selectedThreadId === tid) {
                          void conversation
                            .selectAndLoadThread(tid, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true })
                            .catch(() => {});
                        }
                      }, delay);
                    }
                  },
                });
              }
            : undefined,
          onCopyProjectPath: project => copyText((project.cwd ?? project.path)?.trim() || ""),
          onCopyThreadCwd: thread => copyText(thread.cwd || ""),
          // 按 6072e9be6 恢复（LP-0017）：旧位置 assets/harness/session-id-copy.js:127；经统一封装按后端/WSL 格式化会话 ID 并拒绝不完整 ID。
          onCopyThreadSessionId: thread =>
            void copySessionId(thread, {
              writeText: async text => {
                const ok = await copyTextToClipboard(text).catch(() => false);
                showNotice(ok ? "已复制" : "无法复制，请手动选择内容。", !ok);
                return Boolean(ok);
              },
            }),
          onRemoveThreadFromPriority: thread => void sidebar.clearRecentPriority([thread.id], { single: true, allowError: true }),
          onDeleteThread: thread => {
            // 按 6072e9be6 恢复（LP-0198 / LP-0838 / LP-0743）：旧位置 assets/harness/features/sidebar/thread-deletion.js:194-216，
            // 打开删除确认弹窗前先核对登录、只读、在线、并发写冲突（hasDeletionConflict）与 nativePermanentDeletion 能力，再登记 confirming 锁防重入。
            beginGuardedThreadDeletionConfirm({
              authenticated: authState.authenticated,
              readOnly: authState.readOnly,
              anyBackendConnected,
              nativePermanentDeletionSupported: authState.capabilities.nativePermanentDeletion === true,
              hasDeletionConflict: sidebar.hasDeletionConflict,
              sidebarStore: workspaceStores.sidebar,
              deviceId: authState.deviceId || undefined,
              thread,
              openConfirm: () => setConfirmDialog({ open: true, payload: { kind: "delete", thread, expectedDeviceId: authState.deviceId } }),
              onNotice: showNotice,
            });
          },
          onCheckThreadDeletion: (_thread, record) => void sidebar.checkThreadDeletion(record),
          onOpenSettings: () => void handleSelectRoute("settings"),
          onLogout: requestLogout,
          loggingOut,
        }}
        conversation={{
          pane: paneIdentity,
          items: transcriptItems,
          scrollAnchorRef: mainScrollAnchorRef,
          onAutoFollowChange: handleMainAutoFollowChange,
          windowMode: threadSlice?.windowMode ?? "live_tail",
          onReturnToLatest: withThread(tid => conversation.returnToLiveTail(tid)),
          onMarkRead: handleMarkRead,
          isStreaming: isRunning,
          confirmedRunning: selectedThreadId ? isRunning : false,
          sending: mainTargetSending,
          sendStatusText: mainTargetSending && mainTargetActivity.sendingPhase === "syncing" ? "同步中…" : undefined,
          deleting: selectedThreadDeleting,
          hasOlderItems: threadSlice?.hasOlder === true,
          onAtTopLoadOlder: () => (selectedThreadId ? conversation.loadOlderHistory(selectedThreadId).then(() => undefined) : undefined),
          // 按 6072e9be6 恢复（LP-0565）：接入单轮较早过程记录补载，携带 turnId 与 itemCursor 请求 /api/read/history。
          onLoadOlderTurnItems: (turnId, cursor) =>
            selectedThreadId ? conversation.loadOlderTurnItems(selectedThreadId, turnId, cursor).then(() => undefined) : undefined,
          queuedMessages,
          queuedEditRecovery,
          // 按 6072e9be6 恢复（LP-0062 / LP-0644）：真实透传 thread.capabilities.remoteQueue 与 queueSendNow，并同步队列写操作忙锁。
          supportsRemoteQueue: threadCapsRec?.remoteQueue === true,
          queueSendNowSupported: threadCapsRec?.queueSendNow === true,
          queueBusy: Boolean(mainTargetBusy || isStoppingRun || hasActivePendingReceipt || mainWithdrawingQueued || displayFallback.fromDisplayCache),
          // 按 6072e9be6 恢复（LP-0057）：旧位置 queued-edit-recovery.js:122，仅反映在途写活动，排除待确认回执本身以避免「已人工确认」死锁。
          queuedEditRecoveryBusy: Boolean(mainTargetBusy || isStoppingRun || mainWithdrawingQueued || displayFallback.fromDisplayCache),
          // 按 6072e9be6 恢复（LP-0642 / LP-0645 / LP-0078）：队列写操作异常与失败结果经 notifyDockOutcome 按 threadId 隔离提示，后台不串显。
          onReorderQueued: withThread((tid, ids: readonly string[]) => notifyDockOutcome(approval.reorderQueuedMessages(OWNER, tid, queuedIds, ids), tid)),
          onSteerQueued: withThread((tid, item: QueueDisplayItem) => {
            const promise = approval.steerQueuedMessage(OWNER, tid, item.id);
            notifyDockOutcome(promise, tid);
            void promise.then(outcome => {
              if (
                outcome.status === "completed" &&
                workspaceStores.session.getState().selectedThreadId === tid &&
                workspaceStores.threadLive.getState().byThreadId[tid]?.windowMode === "detached"
              ) {
                void conversation.returnToLiveTail(tid).catch(() => {});
              }
            });
          }),
          onPauseQueued: withThread((tid, item: QueueDisplayItem) => notifyDockOutcome(approval.pauseQueuedMessage(OWNER, tid, item.id), tid)),
          onResumeQueued: withThread((tid, item: QueueDisplayItem) => {
            const wasActive = isThreadSliceActive(workspaceStores.threadLive.getState().byThreadId[tid]);
            const promise = approval.resumeQueuedMessage(OWNER, tid, item.id);
            notifyDockOutcome(promise, tid);
            void promise.then(outcome => {
              // 按 6072e9be6 恢复（LP-0062 C2-0466）：空闲态单条恢复暂停后安排刷新以同步自动派发。
              if (outcome.status === "completed" && !wasActive) {
                void conversation.reloadThread(tid).catch(() => {});
              }
            });
          }),
          goalComposerRecovery: goalComposerRecoveryProps,
          relatedOperationBanners,
          onCheckRelatedOperation: handleCheckRelatedOperation,
          onClearRelatedOperation: handleClearRelatedOperation,
          onEditQueued: item => void handleMainWithdrawQueuedToDraft(item),
          onRecallLastQueuedMessage: () => {
            // 按 6072e9be6 恢复（LP-0651）：空框按 ↑ 跳过压缩项、已投递 accepted 项及非 queued 项，直接取回最后一条可取回排队消息。
            const liveQueue = selectedThreadId ? (workspaceStores.threadLive.getState().byThreadId[selectedThreadId]?.queue.messages ?? []) : [];
            const last = selectRecallableLastQueuedMessage((liveQueue.length > 0 ? liveQueue : queuedMessages) as readonly Readonly<Record<string, unknown>>[]);
            if (last) void handleMainWithdrawQueuedToDraft(last);
          },
          editingMessage: Boolean(inlineOp.editId),
          editingQueued: aux.editingQueued,
          queuedEditState: aux.queuedEditState,
          permissionsSaving: aux.permissionSaving,
          fastSaving: aux.fastMode?.saving === true,
          quotaLimited: threadRec?.quotaLimited === true,
          compactionInProgress,
          onUndoQueuedEdit: () => aux.clearQueuedEditMeta(),
          onDeleteQueued: withThread((tid, itemId: string) => notifyDockOutcome(approval.removeQueuedMessage(OWNER, tid, itemId), tid)),
          // 按 6072e9be6 恢复（LP-0646 / LP-0647 / LP-0648 / LP-0649）：接入待确认旧队列编辑核对、复制草稿、继续、结束与人工解锁闭环。
          onCheckQueuedEdit: withThread((tid, editId: string) => approval.checkQueuedMessageEdit(tid, editId)),
          onCopyRecoveryDraft: draftText => void copyText(draftText),
          onResumeQueuedEdit: withThread((tid, editId: string) => approval.resumePendingQueuedMessageEdit(OWNER, tid, editId)),
          onDismissQueuedEdit: withThread((tid, editId: string) => approval.dismissQueuedMessageEdit(OWNER, tid, editId)),
          onManualUnlockQueuedEdit: withThread((tid, editId: string) => approval.manualUnlockQueuedMessageEdit(OWNER, tid, editId)),
          approvals,
          questions,
          elicitations,
          dockRequestOrder,
          dockMode,
          onDockModeChange: setDockMode,
          // 按 6072e9be6 恢复（LP-0456 / LP-0228）：完整透传 optionId / optionIndex / feedback，并核对主面板只读与审批权限。
          onApproveDecision: withThread((tid, id: string, decision, extra?: ApprovalDecisionExtra) => {
            if (mainThreadReadOnly || !mainCanApprove) return;
            const raw = receiptOwner?.approvals.find(a => a.id === id);
            if (!raw) return;
            notifyDockOutcome(approval.submitApproval(OWNER, tid, raw, buildApprovalSubmitOptions(decision, extra)));
          }),
          onSubmitQuestion: withThread((tid, payload) => {
            if (mainThreadReadOnly || !mainCanApprove) return;
            const raw = findQuestion(payload.requestId);
            if (!raw) return;
            const projected = questions.find(q => q.id === payload.requestId);
            const questionIds = projected?.questions.map(q => q.id);
            const map = buildQuestionAnswerMap(payload.answers, payload.customInputs, questionIds);
            notifyDockOutcome(
              raw.isAsync
                ? approval.submitAsyncQuestion(OWNER, tid, raw, map, { fields: projected?.questions })
                : approval.submitBlockingQuestion(OWNER, tid, raw, map, projected?.questions),
            );
          }),
          onSkipQuestion: withThread((tid, id: string) => {
            if (mainThreadReadOnly || !mainCanApprove) return;
            const raw = findQuestion(id);
            if (!raw) return;
            notifyDockOutcome(
              raw.isAsync
                ? approval.submitAsyncQuestion(OWNER, tid, raw, null, { skip: true })
                : raw.method === "item/tool/requestUserInput"
                  ? approval.skipBlockingQuestion(OWNER, tid, raw)
                  : cancelOrDecline(tid, id, "cancel", raw.method),
            );
          }),
          onCancelQuestion: withThread((tid, id: string, kind) => {
            if (mainThreadReadOnly || !mainCanApprove) return;
            const raw = findQuestion(id);
            if (!raw) return;
            notifyDockOutcome(
              raw.isAsync
                ? approval.submitAsyncQuestion(OWNER, tid, raw, null, { skip: true })
                : raw.method === "item/tool/requestUserInput"
                  ? approval.skipBlockingQuestion(OWNER, tid, raw)
                  : cancelOrDecline(tid, id, kind, raw.method),
            );
          }),
          // 按 6072e9be6 恢复（LP-0452 / LP-0175 C2-0506）：旧位置 assets/harness/features/approvals.js:139-186 & approval-requests.js:332
          // 查询既有异步问答回执不依赖原生连接（原生断开或只读仍允许只读核对），绝不重发；点击「已人工确认」解除锁定并在线刷新会话与侧栏。
          onCheckAsyncReceipt: withThread(() => {
            void approval.recoverAsyncQuestionReceipts().catch(() => {});
          }),
          onUnlockAsyncReceipt: withThread((tid, id: string) => {
            approval.dismissAsyncQuestionReceipt(tid, id);
            if (activeConnected) {
              void conversation.reloadThread(tid).catch(() => {});
              void sidebar.loadSidebar({ fresh: true }).catch(() => {});
            }
          }),
          onSubmitElicitation: withThread((tid, payload) => {
            if (mainThreadReadOnly || !mainCanApprove) return;
            const raw = elicitations.find(e => e.id === payload.requestId);
            if (payload.action === "accept" && raw) {
              notifyDockOutcome(approval.submitElicitationForm(OWNER, tid, raw, payload.content ?? {}));
              return;
            }
            notifyDockOutcome(cancelOrDecline(tid, payload.requestId, payload.action, raw?.method));
          }),
          collectedQuoteCount: mainCollectedQuoteCount,
          scheduledAtMs: mainDraftScheduledAtMs,
          compactMode: mainDraftCompactMode,
          goalMode: mainDraftGoalMode,
          goalDisabledReason: effectivePaneGoalDisabledReason,
          onComposerTextChange: text => {
            updateDraft(p => ({ ...p, text }));
            // 跨后端统一预热（用户要求 2026-12-24）：主会话已有与已选项目的新建会话共用同一 warmSessionOnInput 入口。
            composer.warmSessionOnInput({
              threadId: creating ? null : selectedThreadId,
              backend: activeBackend,
              instanceId: activeInstanceId,
              projectId: creating ? selectedProjectId : null,
              permissionMode: creating ? aux.permissionMode : undefined,
              text,
              creating,
              capabilities: authState.capabilities,
            });
          },
          // 同步 ProseMirror 完整文档快照（含 text/skills/fileMentions/inlineQuotes/hasGoal/scheduledAtMs 及 _offset/_order），
          // 修复退格删除行内引用/芯片后 React 草稿残留导致后续引用或输入时旧胶囊复活（2026-12-18 补充 Bug 2）。
          onEditorSnapshotSync: snapshot => {
            const blockedGoal =
              snapshot.hasGoal &&
              shouldBlockClaudeGoalToggleWithAttachments(activeBackend, Boolean(draftRef.current.goalMode), draftRef.current.attachments, showNotice);
            updateDraft(p => ({
              ...p,
              text: snapshot.text,
              skills: snapshot.skills,
              fileMentions: snapshot.fileMentions,
              inlineQuotes: snapshot.inlineQuotes,
              goalMode: blockedGoal ? false : snapshot.hasGoal,
              scheduledAtMs: snapshot.scheduledAtMs,
              compactMode: Boolean(snapshot.scheduledAtMs && snapshot.hasCompact),
            }));
            composer.warmSessionOnInput({
              threadId: creating ? null : selectedThreadId,
              backend: activeBackend,
              instanceId: activeInstanceId,
              projectId: creating ? selectedProjectId : null,
              permissionMode: creating ? aux.permissionMode : undefined,
              text: snapshot.text,
              creating,
              capabilities: authState.capabilities,
            });
          },
          onComposerBlur: handleComposerBlur,
          onComposerCompositionChange: setDraftComposing,
          composerEditorHandleRef,
          onRegisterExpandComposerForQuote: handleRegisterExpandComposerForQuote,
          onRemoveFileMention: path => updateDraft(p => ({ ...p, fileMentions: p.fileMentions.filter(i => i.path !== path) })),
          onRemoveSkill: t => updateDraft(p => ({ ...p, skills: p.skills.filter(i => i.name !== t.name || i.path !== t.path) })),
          onRemoveInlineQuote: id => updateDraft(p => ({ ...p, inlineQuotes: p.inlineQuotes.filter(i => i.id !== id) })),
          onRemoveQuote: id => updateDraft(p => ({ ...p, quotes: p.quotes.filter(i => i.id !== id) })),
          // 按 6072e9be6 恢复（LP-0120）：旧位置 scripts/quote-references.test.mjs:855；规范见 docs/product-standards/sessions/composer.md#多源内容引用；仅清空顶部引用栏，绝不误删上传附件与正文行内短引用（inlineQuotes）。
          onClearAllQuotes: () => updateDraft(clearTopQuotesOnlyFromDraft),
          onRemoveAttachment: id => updateDraft(p => ({ ...p, attachments: p.attachments.filter(i => i.id !== id) })),
          onAddAttachments: (next, notice) => {
            if (shouldBlockClaudeGoalAddingAttachments(activeBackend, Boolean(draftRef.current.goalMode), next, showNotice)) return;
            updateDraft(p => ({ ...p, attachments: [...p.attachments, ...next] }));
            if (notice) showNotice(notice);
          },
          onQuoteMessage: aux.handleQuoteMessage,
          onClearGoalMode: () => updateDraft(p => ({ ...p, goalMode: false })),
          onToggleGoalMode: () => {
            if (shouldBlockClaudeGoalToggleWithAttachments(activeBackend, Boolean(draftRef.current.goalMode), draftRef.current.attachments, showNotice)) {
              return;
            }
            updateDraft(p => ({ ...p, goalMode: !p.goalMode }));
          },
          onClearScheduledAt: () => updateDraft(p => ({ ...p, scheduledAtMs: null, compactMode: false })),
          onClearCompactMode: () => updateDraft(p => ({ ...p, compactMode: false })),
          onToggleCompactMode: () =>
            updateDraft(p => {
              if (!p.scheduledAtMs) return p;
              return p.compactMode ? { ...p, compactMode: false } : applyScheduledPromptSpacing({ ...p, compactMode: true }, p.scheduledAtMs).draft;
            }),
          onSetScheduledAt: scheduledAtMs => updateDraft(p => applyScheduledPromptSpacing(p, scheduledAtMs).draft),
          supportsScheduled: supportsScheduledMessages,
          scheduledMessagesController: creating ? null : scheduledMsgCtrl,
          useMainAuxStore: true,
          mainBackgroundTasksContext: {
            enabled: !relatedHeader,
            thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
            sessionCapabilities: authState.capabilities as Readonly<Record<string, unknown>>,
            sideMenuOwnerThreadId,
            hideQuotaSummary: isViewingSideThread,
          },
          onEditScheduledMessage: supportsScheduledWithdrawal
            ? item => {
                void executeScheduledMessageWithdrawToDraft({
                  item,
                  scheduledMsgCtrl,
                  getCurrentDraft: () => draftRef.current,
                  isDraftEmpty: isComposerDraftEmpty,
                  onApplyDraft: async nextDraft => {
                    applyMainDraft(nextDraft, { dirty: true });
                    if (selectedThreadId) {
                      await composer.saveDraft(selectedThreadId, nextDraft).catch(() => {});
                    }
                    composerEditorHandleRef.current?.focus?.();
                  },
                });
              }
            : undefined,
          onCancelScheduledMessage: itemId => {
            const target = scheduledMsgCtrl.getSnapshot().items.find(entry => entry.id === itemId);
            void scheduledMsgCtrl.cancelScheduledMessage(target ?? { id: itemId, threadId: selectedThreadId ?? undefined });
          },
          connected: activeConnected,
          hasProject: Boolean(creating ? selectedProjectId : activeThreadMeta?.cwd),
          gitBranch: aux.gitBranch,
          fastMode: aux.fastMode,
          onToggleFastMode: aux.onToggleFastMode,
          promptOptimization: aux.promptOptimization,
          promptOptimizationDefaultSystemPrompt: aux.promptOptimizationDefaultSystemPrompt,
          onTriggerPromptOptimization: aux.onTriggerPromptOptimization,
          onCancelPromptOptimization: aux.onCancelPromptOptimization,
          onUndoPromptOptimization: aux.onUndoPromptOptimization,
          onSavePromptOptimizationSettings: aux.onSavePromptOptimizationSettings,
          // UI-011：三个实例共用当前会话的单次上下文，压缩后的未知值和显式 0 均须立即反映到圆环。
          contextWindowInfo: creating ? null : ((threadSlice?.thread?.tokenUsage as ContextWindowUsageInput | null | undefined) ?? null),
          // 用户要求：侧边会话底部不能显示额度信息（桌面与手机/Android 整页查看侧边会话一致），切回主会话自动恢复展示。
          onQuotaRefresh: isViewingSideThread ? undefined : aux.onQuotaRefresh,
          // 按 6072e9be6 恢复（LP-0170）：手机端整页查看侧边会话时隐藏主面板权限按钮，切回主会话恢复展示。
          sessionPermissionsSupported: sessionPermissionsSupported && !isViewingSideThread,
          onCopyImageNotice: (message, isError) => showNotice(message, isError),
          onOpenFileMention: (path, opts) => {
            const crossProjectId = opts?.projectId?.trim() || "";
            const targetId = crossProjectId
              ? { scopeKey: readerIdentity.scopeKey || `new:${crossProjectId}`, projectId: crossProjectId, sourceProjectId: crossProjectId }
              : readerIdentity;
            if (!targetId.scopeKey) return;
            if (opts?.isDir) void reader.openFilesTab(targetId, { path, mobileParentTabId: null });
            else void reader.openFileTab(targetId, path, { mobileParentTabId: null });
          },
          // 按 6072e9be6 恢复（LP-0266 / LP-0622）：按所属轮次精准重读并校验 threadId/selectionEpoch/authEpoch/deviceId，并透传 mediaReadVersion 触发版本推进自动重载。
          ...({ mediaReadVersion: mainMediaReadVersion } as Record<string, unknown>),
          retryOwnerKey: buildMediaRetryOwnerKey({
            authenticated: authState.authenticated,
            authEpoch: authState.authEpoch,
            deviceId: authState.deviceId,
            selectionEpoch: conversation.getPaneIdentity().bindingEpoch,
            threadId: creating ? null : selectedThreadId,
          }),
          onRetryMedia: async (asset, item) => {
            const targetThreadId = creating ? null : selectedThreadId;
            if (!targetThreadId || !item?.turnId || !item?.id) return null;
            const source = (asset as { readonly source?: string }).source || asset.url;
            if (!source) return null;
            return conversation.refreshTurnMediaAsset({
              threadId: targetThreadId,
              turnId: item.turnId,
              itemId: item.id,
              source,
              expectedSelectionEpoch: conversation.getPaneIdentity().bindingEpoch,
              expectedAuthEpoch: authState.authEpoch,
              expectedDeviceId: authState.deviceId || null,
            });
          },
          // 按 6072e9be6 恢复（LP-0082）：实时消费共享发送快捷键与执行中发送方式，透传至主输入区与行内消息编辑框。
          ...(() => {
            const prefs = resolveMainSendPreferences({
              sharedSettingsSnap,
              currentScope: sharedSettingsScopeKey,
              capabilities: authState.capabilities,
              backend: activeBackend,
              thread: (threadRec as Readonly<Record<string, unknown>> | null) ?? null,
              creating,
              isRunning,
              compacting: compactionInProgress,
              hasPendingRequests: hasPendingDockRequests,
            });
            return {
              sendShortcut: prefs.sendShortcut,
              sendMode: prefs.sendMode,
              canSteerOnSend: prefs.canSteerOnSend,
              hasPendingRequests: hasPendingDockRequests,
            };
          })(),
          models: modelState.list,
          selectedModelId: modelState.selectedId,
          onModelChange: selectedId => {
            const next = modelState.selectModel(selectedId);
            if (creating) rememberNewChatSettings({ model: next.modelId, reasoningEffort: next.effort });
          },
          reasoningEffort: modelState.effort,
          onReasoningEffortChange: effort => {
            const next = modelState.selectEffort(effort);
            if (creating && next.modelId) rememberNewChatSettings({ model: next.modelId, reasoningEffort: next.effort });
          },
          allowUltraEffort: modelState.allowUltra,
          permissionMode: aux.permissionMode,
          supportedPermissionModes: aux.supportedPermissionModes,
          allowBypassPermission: aux.allowBypassPermission,
          permissionPendingMode: aux.permissionPendingMode,
          permissionEffectiveMode: aux.permissionEffectiveMode,
          // 按 6072e9be6 恢复（LP-0171 尾项）：透传权限待生效原因、目录错误与打开权限菜单显式重读回调
          permissionPendingReason: aux.permissionPendingReason,
          permissionCatalogError: aux.permissionCatalogError,
          onPermissionOpenIntent: aux.onPermissionOpenIntent,
          onPermissionModeChange: aux.onPermissionModeChange,
          // 按 6072e9be6 恢复（LP-0181）：透传当前在线匹配会话的实时后台任务状态以驱动编辑框发光描边与全提示前缀
          hasBackgroundTasks: mainHasBackgroundTasks,
          // 按 6072e9be6 恢复（LP-0138 尾项）：透传 Claude 目标暂停/未完成/异常结束折叠横幅模型
          claudeGoalNotice,
          instanceDisabled: activeInstanceDisabled,
          onSubmitPrompt: payload => void handleSubmitPrompt(payload),
          onStopRun: withThread(tid =>
            composer.stopGeneration(OWNER, tid, {
              backend: activeBackend,
              connected: activeConnected,
              readOnly: mainThreadReadOnly,
              deleting: selectedThreadDeleting,
              editingMessage: Boolean(inlineOp.editId),
              editingQueued: aux.editingQueued,
              bindingEpoch: conversation.getPaneIdentity().bindingEpoch,
              getBindingEpoch: () => conversation.getPaneIdentity().bindingEpoch,
              getCurrentThreadId: () => workspaceStores.session.getState().selectedThreadId,
              reloadThread: id => conversation.reloadThread(id),
              onNotice: showNotice,
            }),
          ),
          createPromptEditor: hostDeps.createPromptEditor,
          creating,
          projects: sidebarProjects,
          selectedProjectId,
          onProjectChange: nextProjectId => {
            const plan = planNewChatProjectSwitch({ creating, currentProjectId: selectedProjectId, nextProjectId });
            if (!plan.shouldSwitch) return;
            // 用户要求对齐 Codex App（方案 B）：新建会话全局单一草稿 `$new`，切项目时不切草稿槽位、不清空正文、图片、附件、`@file` 与工作区引用；（LP-0503 按 6072e9be6 恢复）
            if (authState.authenticated) void composer.saveDraft(null, draftRef.current).catch(() => {});
            if (plan.dismissQuoteOverlays && typeof Event === "function") {
              handleOverlayEscape(new Event("elves-native-back", { cancelable: true }), { kinds: ["quote-preview", "quote-toolbar"] });
            }
            runNewChatTargetSwitch({
              bumpBinding: () => {
                const nextEpoch = selectionMetaRef.current.epoch + 1;
                selectionMetaRef.current = { epoch: nextEpoch, token: `sel-${nextEpoch}` };
              },
              syncReceiptSelection: () => {
                syncReceiptSelection();
              },
              clearCreationDefaults: bumpDefaultsCatalogVersion,
              applyTarget: () => {
                setSelectedProjectId(plan.nextProjectId);
                syncProtocolCreationTarget({ projectId: plan.nextProjectId, backend: activeBackend, instanceId: activeInstanceId });
              },
            });
            if (plan.refreshFileMentions && typeof window !== "undefined" && typeof CustomEvent === "function") {
              window.dispatchEvent(new CustomEvent("elves:refresh-file-mentions", { detail: { projectId: plan.nextProjectId } }));
            }
          },
          instances: enabledInstances,
          selectedInstanceId: activeInstanceId,
          onInstanceChange: nextInstanceId => {
            const plan = planNewChatInstanceSwitch({
              creating,
              currentInstanceId: activeInstanceId,
              currentBackend: activeBackend,
              nextInstanceId,
              instances: enabledInstances,
            });
            if (!plan.shouldSwitch || !plan.target) return;
            const targetInstance = plan.target;
            // 用户要求对齐 Codex App（方案 B）：新建会话共用单一草稿 `$new`，切换实例时保留正文、图片/外部文件附件、`@file` 文件提及与工作区引用，清理原实例专属权限与目标态后再落盘（LP-0503 按 6072e9be6 恢复）
            const adaptedDraft: ComposerDraftPayload = {
              ...draftRef.current,
              ...buildNewChatInstanceSwitchDraftPatch(draftRef.current, { previousBackend: activeBackend, nextBackend: targetInstance.backend }),
            };
            draftRef.current = adaptedDraft;
            if (plan.closeOverlays) {
              workspaceStores.closeTopReactOverlay("instance-switch");
              if (typeof Event === "function") {
                handleOverlayEscape(new Event("elves-native-back", { cancelable: true }), { kinds: ["quote-preview", "quote-toolbar"] });
              }
            }
            runNewChatTargetSwitch({
              bumpBinding: () => {
                const nextEpoch = selectionMetaRef.current.epoch + 1;
                selectionMetaRef.current = { epoch: nextEpoch, token: `sel-${nextEpoch}` };
              },
              syncReceiptSelection: () => {
                syncReceiptSelection();
              },
              clearCreationDefaults: bumpDefaultsCatalogVersion,
              applyTarget: () => {
                setSelectedInstanceId(targetInstance.id);
                syncProtocolCreationTarget({ projectId: selectedProjectId, backend: targetInstance.backend, instanceId: targetInstance.id });
                // 按 6072e9be6 恢复（LP-0085 C2-0016/C2-0017）：旧位置 assets/harness/features/composer/model-catalog.js:55-105；
                // 切实例时同步命中热缓存或登记在途 promise，确保首帧渲染前 PromptComposer 已感知加载态、不闪“模型信息暂不可用”。
                if (authState.authenticated) {
                  composer.catalog.syncBackendModels({
                    backend: targetInstance.backend,
                    instanceId: targetInstance.id,
                    projectId: selectedProjectId || undefined,
                    creating: true,
                  });
                }
              },
            });
            if (plan.resetPermissionAndFast) resetNewChatDraftAux();
            if (plan.resetModelChoice) setCreationResetToken(v => v + 1);
            updateDraft(prev => ({
              ...prev,
              ...buildNewChatInstanceSwitchDraftPatch(prev, { previousBackend: activeBackend, nextBackend: targetInstance.backend }),
            }));
            if (authState.authenticated) void composer.saveDraft(null, adaptedDraft).catch(() => {});
          },
          externalWriter: threadSlice?.externalWriter === true,
          externalWriterDescription: externalOwnership.description,
          canReleaseExternalWriter: externalOwnership.canRelease,
          externalWriterReleaseConfirmDescription: externalOwnership.releaseConfirmDescription,
          externalWriterRetrying: externalOwnership.retrying,
          externalWriterReleasing: externalOwnership.releasing,
          onRetryExternalWriter: externalOwnership.onRetry,
          onReleaseExternalWriter: externalOwnership.onRelease,
          pendingReceipts: combinedPendingReceipts,
          onCheckPendingReceipt: r => {
            if (!activeConnected) return;
            void composer.pollPendingReceipt(OWNER, r.id, { threadId: selectedThreadId });
          },
          onManualConfirmPendingReceipt: r => {
            const pendingEntry = mainTargetPending;
            if (r.useGoalManualResolve && pendingEntry) {
              // 按 6072e9be6 恢复（LP-0519）：主会话 fullGoalControls 目标提交待确认回执走 manuallyResolveGoalComposer。
              void controllers.manuallyResolveGoalComposer({
                ...pendingEntry,
                id: pendingEntry.receiptId || pendingEntry.clientMessageId,
                deviceId: pendingEntry.deviceId ?? authState.deviceId,
                payload: {
                  threadId: pendingEntry.threadId ?? undefined,
                  projectId: pendingEntry.projectId ?? undefined,
                  backend: pendingEntry.backend ?? activeBackend,
                  instanceId: pendingEntry.instanceId ?? activeInstanceId,
                  goalMode: true,
                },
              });
              return;
            }
            // 按 6072e9be6 恢复（LP-0520）：非 Claude/AGY 不可用/未知/404 回执弹二次确认框并在代次未变时清回执、在线重刷队列/会话。
            void composer.manualConfirmPendingReceipt(OWNER, {
              expectedReceiptId: r.id,
              targetKey: mainTargetKey,
              threadId: creating ? null : selectedThreadId,
              isOnline: () => activeConnected,
              getCurrentThreadId: () => workspaceStores.session.getState().selectedThreadId,
            });
          },
          onGiveUpPendingReceipt: r => {
            // 按 6072e9be6 恢复（LP-0520 / LP-0521）：Claude/AGY 满 180 秒二次确认「放弃并恢复输入」，先恢复原输入草稿再清回执，失败保留回执并还原编辑态。
            void composer.giveUpPendingReceipt(OWNER, {
              expectedReceiptId: r.id,
              targetKey: mainTargetKey,
              threadId: creating ? null : selectedThreadId,
              allowEdit: true,
              editingThreadId: inlineOpRef.current.editThreadId,
              onClearEditingMessage: () => {
                const prev = inlineOpRef.current;
                clearInlineEditState();
                return prev;
              },
              onRestoreEditingMessage: prev => {
                if (prev && typeof prev === "object") {
                  inlineOpRef.current = prev as InlineOpState;
                  setInlineOp(prev as InlineOpState);
                }
              },
              onAfterEditCleared: () => setInlineErrorRevision(v => v + 1),
            });
          },
          workspaceFiles: fileSearch.list,
          loadingWorkspaceFiles: fileSearch.loading,
          onSearchWorkspaceFiles: handleSearchWorkspaceFiles,
          onRefreshAntigravityCatalog: () => {
            if (activeBackend !== "antigravity" || !activeConnected || mainThreadReadOnly) return;
            const targetThreadId = creating ? undefined : (selectedThreadId ?? undefined);
            const targetProjectId = creating ? (selectedProjectId ?? undefined) : undefined;
            if (!targetThreadId && !targetProjectId) return;
            void composer
              .loadSkills({
                backend: "antigravity",
                instanceId: activeInstanceId,
                threadId: targetThreadId,
                projectId: targetProjectId,
                cwd: readNonEmptyString(threadRec?.cwd),
                interactive: true,
                background: false,
                forceReload: true,
              })
              .catch(() => {});
          },
          // 按 6072e9be6 恢复（LP-0193）：向 ConversationPane 完整透传运行态与会话能力供 describeMessageObject 单源裁决。
          busy: mainTargetBusy,
          stopping: isStoppingRun,
          hasPendingReceipt: hasActivePendingReceipt,
          threadCapabilities: threadCapsRec ?? null,
          forkHistorySupported: threadCapsRec?.forkHistory !== false,
          onCopyMessageText: handleCopyMessageText,
          onCopyCode: copyText,
          onEditAndResend: item => {
            const extracted = extractEditableQuotesFromMessage(item);
            editDraftRef.current = { text: extracted.promptText, quotes: extracted.topQuotes };
            const nextEditFields = {
              ...IDLE_INLINE_EDIT_FIELDS,
              editId: item.id,
              editTurnId: item.turnId ?? null,
              editThreadId: selectedThreadId,
              editHistoryHead: readNonEmptyString(threadRec?.editHistoryHead) ?? null,
              editOriginalText: extracted.promptText,
              editOriginalQuotes: extracted.topQuotes,
            };
            inlineOpRef.current = { ...nextEditFields, retryId: inlineOpRef.current.retryId };
            setInlineOp(prev => ({ ...nextEditFields, retryId: prev.retryId }));
            // 跨后端统一编辑预热（用户要求 2026-12-24）：点开行内编辑框即按 edit 意图预热（含纯图/纯引用消息）。
            composer.warmSessionOnInput({
              threadId: selectedThreadId,
              backend: activeBackend,
              text: extracted.promptText,
              creating: false,
              intent: "edit",
              allowEmptyText: true,
              capabilities: authState.capabilities,
            });
          },
          editingMessageId: scopedEditingMessageId,
          editingSubmitting,
          threadModelId: threadSlice?.thread?.model ?? null,
          threadReasoningEffort: threadSlice?.thread?.reasoningEffort ?? null,
          editingCapabilities,
          editingLocked,
          editingPending,
          editingUnavailable,
          editingError: inlineOp.editError,
          editingProgressStage: inlineOp.editProgressStage,
          editingOnboarding: inlineOp.editOnboarding,
          onClearEditingError: () => setInlineOp(prev => (prev.editError ? { ...prev, editError: null } : prev)),
          onWarmMessageEdit: text => {
            composer.warmSessionOnInput({
              threadId: selectedThreadId,
              backend: activeBackend,
              text,
              creating: false,
              intent: "edit",
              capabilities: authState.capabilities,
            });
          },
          onMessageEditDraftChange: nextDraft => {
            editDraftRef.current = {
              text: nextDraft.text,
              quotes: nextDraft.quotes,
              ...(typeof nextDraft.draftText === "string" ? { draftText: nextDraft.draftText } : {}),
              ...(nextDraft.skills ? { skills: nextDraft.skills } : {}),
              ...(nextDraft.fileMentions ? { fileMentions: nextDraft.fileMentions } : {}),
              ...(nextDraft.draftInlineQuotes ? { draftInlineQuotes: nextDraft.draftInlineQuotes } : {}),
            };
          },
          onLaunchEditingOnboardingTerminal: handleLaunchEditingOnboardingTerminal,
          onCopyEditingOnboardingCommand: handleCopyEditingOnboardingCommand,
          onCancelMessageEdit: () => {
            if (editingLocked) return;
            clearInlineEditState();
          },
          onSaveMessageEdit: async ({ item, text, quotes, inlineQuotes, skills, fileMentions, draftText, draftSkills, draftInlineQuotes }) => {
            const targetThreadId = selectedThreadId;
            const startEpoch = selectionMetaRef.current.epoch;
            const startBindingEpoch = conversation.getPaneIdentity().bindingEpoch;
            const startScope = authState.authScope;
            const editThreadCwd = readNonEmptyString(threadRec?.cwd) ?? "";
            const originalTextForMentionFilter = inlineOpRef.current.editOriginalText || item.text || "";
            const originalQuotedRefs = (item.quotes ?? []).map(q => ({ ...q, path: q.sourcePath }));
            const isQuoteOrInlineFileMention = (part: Record<string, unknown>): boolean =>
              part.type === "mention" &&
              typeof part.path === "string" &&
              ((originalQuotedRefs.length > 0 && isMentionOwnedByWorkspaceQuotes(part.path, originalQuotedRefs, editThreadCwd)) ||
                isMentionOwnedByInlineFileMentions(part.path, originalTextForMentionFilter, editThreadCwd));
            const itemRec = item as unknown as {
              readonly content?: readonly unknown[];
              readonly media?: readonly unknown[];
              readonly fileAttachments?: readonly unknown[];
              readonly remoteImages?: readonly unknown[];
              readonly remoteVideos?: readonly unknown[];
            };
            const preservedContent = Array.isArray(itemRec.content)
              ? itemRec.content.filter(part => {
                  if (!part || typeof part !== "object") return false;
                  const rec = part as Record<string, unknown>;
                  if (rec.type === "text") return false;
                  if (Array.isArray(skills) && rec.type === "skill") return false;
                  if (isQuoteOrInlineFileMention(rec)) return false;
                  return true;
                })
              : [];
            const preservedFileAttachments = Array.isArray(itemRec.fileAttachments)
              ? itemRec.fileAttachments.filter(file => {
                  if (!file || typeof file !== "object") return true;
                  const rec = file as Record<string, unknown>;
                  return !isQuoteOrInlineFileMention({ type: "mention", path: rec.path });
                })
              : [];
            const originalAttachments: MessageEditOriginalAttachments | null =
              preservedContent.length > 0 ||
              preservedFileAttachments.length > 0 ||
              ((itemRec.remoteImages ?? itemRec.media)?.length ?? 0) > 0 ||
              (itemRec.remoteVideos?.length ?? 0) > 0
                ? {
                    ...(preservedContent.length > 0 ? { content: preservedContent } : {}),
                    ...(preservedFileAttachments.length > 0 ? { fileAttachments: preservedFileAttachments } : {}),
                    ...((itemRec.remoteImages ?? itemRec.media)?.length ? { remoteImages: itemRec.remoteImages ?? itemRec.media } : {}),
                    ...(itemRec.remoteVideos?.length ? { remoteVideos: itemRec.remoteVideos } : {}),
                  }
                : null;
            await executeMainMessageEditSubmit({
              validationInput: {
                threadId: targetThreadId,
                selectedThreadId,
                turnId: item.turnId,
                messageId: item.id,
                backend: activeBackend,
                text,
                originalText: inlineOpRef.current.editOriginalText,
                quotes,
                inlineQuotes,
                ...(Array.isArray(skills) ? { skills } : {}),
                ...(typeof draftText === "string" ? { draftText } : {}),
                ...(draftSkills ? { draftSkills } : {}),
                ...(fileMentions ? { draftFileMentions: fileMentions } : {}),
                ...(draftInlineQuotes ? { draftInlineQuotes } : {}),
                preservedAttachments: {
                  content: preservedContent,
                  fileAttachments: preservedFileAttachments,
                  remoteImages: itemRec.remoteImages ?? itemRec.media,
                  remoteVideos: itemRec.remoteVideos,
                },
                busy: mainTargetBusy,
                stopping: isStoppingRun,
                hasPending: hasActivePendingReceipt,
                submitting: editingSubmitting,
                onboardingLaunching: inlineOpRef.current.editOnboarding?.launching === true,
                readOnly: mainThreadReadOnly,
                sentMessageEditAllowed,
                connected: activeConnected,
                compactionLocked,
                isActiveThread: isRunning,
                stale: editTargetStale,
                messageEditHistory: editingCapabilities.messageEditHistory === true,
                quotedReferencesSupported: authState.capabilities.quotedReferences === true,
                messageEditModelSettingsSupported: editingCapabilities.messageEditModelSettings === true,
                selectedModelId: modelState.selectedId,
                reasoningEffort: modelState.effort,
                threadModelId: threadSlice?.thread?.model ?? null,
                threadReasoningEffort: threadSlice?.thread?.reasoningEffort ?? null,
              },
              historyHead: inlineOpRef.current.editHistoryHead,
              submitMessageEdit: payload => {
                // 提交编辑将消费此前预热好的干净宿主，立即失效该会话编辑预热节流缓存，避免 90 秒内二次编辑漏预热。
                composer.invalidateWarmSession(targetThreadId);
                return conversation.submitMessageEdit({
                  ...payload,
                  ...(originalAttachments ? { originalAttachments } : {}),
                  expectedSelectionEpoch: startBindingEpoch,
                  isConnected: () => activeConnected,
                  isStopping: () => isStoppingRun,
                  isEditAllowed: () => sentMessageEditAllowed,
                });
              },
              clearUnread: tid =>
                clearLocalThreadUnreadAfterSend(tid, {
                  scope: startScope || undefined,
                  sidebarStore: workspaceStores.sidebar,
                  sessionStore: workspaceStores.session,
                  liveStore: workspaceStores.threadLive,
                }),
              reloadThread: tid => conversation.reloadThread(tid),
              forceSelectThread: tid => conversation.selectAndLoadThread(tid, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true }),
              loadSidebar: () => sidebar.loadSidebar({ fresh: true }),
              isStillSameSelection: () => selectionMetaRef.current.epoch === startEpoch && activeComposerTargetRef.current.threadId === targetThreadId,
              isStillSameScope: () => authScopeRef.current === startScope && workspaceStores.session.getState().selectedThreadId === targetThreadId,
              isStillEditingThis: () => inlineOpRef.current.editId === item.id && inlineOpRef.current.editThreadId === targetThreadId,
              getCurrentDraft: () => draftRef.current,
              applyRestoredDraft: restored => {
                updateDraft(() => restored);
                if (targetThreadId) void composer.saveDraft(targetThreadId, restored).catch(() => {});
              },
              // 按 6072e9be6 恢复（LP-0093 C2-0191）：历史已回退发送失败回填主输入区后聚焦 #prompt 编辑器。
              focusPromptEditor: () => {
                composerEditorHandleRef.current?.focus?.();
              },
              onStartSubmitting: () => {
                inlineOpRef.current = { ...inlineOpRef.current, editBusy: true, editError: null, editOnboarding: null, editProgressStage: "" };
                setInlineOp(prev => ({ ...prev, editBusy: true, editError: null, editOnboarding: null, editProgressStage: "" }));
              },
              onClearEdit: () => clearInlineEditState(),
              onEditError: message => setInlineOp(prev => ({ ...prev, editError: message, editOnboarding: null })),
              onEditOnboarding: onboarding => setInlineOp(prev => ({ ...prev, editError: null, editOnboarding: onboarding })),
              onNotice: showNotice,
              onFinishSubmitting: opts => {
                const keepStage = opts?.keepProgressStage === true;
                inlineOpRef.current = {
                  ...inlineOpRef.current,
                  editBusy: false,
                  ...(keepStage ? {} : { editProgressStage: "" }),
                };
                setInlineOp(prev => ({
                  ...prev,
                  editBusy: false,
                  ...(keepStage ? {} : { editProgressStage: "" }),
                }));
              },
            });
          },
          onForkTurn: async turnId => {
            if (!selectedThreadId) return;
            const sourceThreadId = selectedThreadId;
            const originScope = authState.authScope;
            const originSelectionToken = selectionMetaRef.current.token;
            const out = await conversation.forkThreadAtTurn(sourceThreadId, turnId);
            // 按 6072e9be6 恢复（LP-0558）：旧位置 assets/harness/features/conversation/fork.js:52-84
            await applyForkTurnOutcome({
              sourceThreadId,
              originScope,
              originSelectionToken,
              outcome: out,
              getCurrentState: () => ({
                selectedThreadId: workspaceStores.session.getState().selectedThreadId,
                creating: mainPaneLiveRef.current.creating,
                selectionToken: selectionMetaRef.current.token,
                authScope: activeComposerTargetRef.current.authScope,
              }),
              loadSidebar: () => sidebar.loadSidebar({ fresh: true }),
              selectForkedThread: async forkedId => {
                setCreating(false);
                await conversation.selectAndLoadThread(forkedId);
              },
              focusPromptEditor: () => {
                composerEditorHandleRef.current?.focus?.();
              },
              showNotice,
            });
          },
          onRetryTurnError: async item => {
            if (!selectedThreadId || !item.turnId || item.errorPayload?.canRetry !== true) return;
            const retryThreadId = selectedThreadId;
            setInlineOp(prev => ({ ...prev, retryId: item.id }));
            try {
              const ok = await composer.retryFailedTurn(retryThreadId, item.turnId, {
                ownerKey: OWNER,
                online: activeConnected,
                instanceReady: activeInstanceReady,
                readOnly: authState.readOnly,
                deletionLocked: selectedThreadDeleting,
                fastSaving: aux.fastMode?.saving === true,
                compactionLocked,
                activeThread: isRunning,
                bindingEpoch: selectionMetaRef.current.epoch,
                getBindingEpoch: () => selectionMetaRef.current.epoch,
                getCurrentThreadId: () => workspaceStores.session.getState().selectedThreadId,
                reloadThread: tid => conversation.reloadThread(tid),
                onNotice: showNotice,
                onClearInlineError: () => setInlineErrorRevision(v => v + 1),
              });
              if (ok) {
                clearLocalThreadUnreadAfterSend(retryThreadId, {
                  scope: authState.authScope || undefined,
                  sidebarStore: workspaceStores.sidebar,
                  sessionStore: workspaceStores.session,
                  liveStore: workspaceStores.threadLive,
                });
                if (
                  workspaceStores.session.getState().selectedThreadId === retryThreadId &&
                  workspaceStores.threadLive.getState().byThreadId[retryThreadId]?.windowMode === "detached"
                ) {
                  void conversation.returnToLiveTail(retryThreadId).catch(() => {});
                }
              }
            } finally {
              setInlineOp(prev => ({ ...prev, retryId: null }));
            }
          },
          // 按 6072e9be6 恢复（LP-0635）：返回补水 Promise，严禁经 void withThread 吞掉返回值导致 .tool-hydrate-loading 与 503/500 错误态失效。
          onHydrateToolOutput: (itemId: string) => {
            if (!selectedThreadId) return;
            const tid = selectedThreadId;
            const direct = transcriptItems.find(it => it.id === itemId);
            if (direct?.toolCall?.deferredBlobId) {
              return conversation
                .hydrateToolOutput(tid, { blobId: direct.toolCall.deferredBlobId, itemId, turnId: direct.turnId ?? undefined })
                .then(() => undefined);
            }
            for (const it of transcriptItems) {
              const stepFromList = it.activitySteps?.find(s => s.id === itemId && s.deferredBlobId);
              if (stepFromList?.deferredBlobId) {
                return conversation
                  .hydrateToolOutput(tid, { blobId: stepFromList.deferredBlobId, itemId, turnId: it.turnId ?? undefined })
                  .then(() => undefined);
              }
              const entryMatch = it.activityEntries?.find(e => e.kind === "step" && e.step.id === itemId && e.step.deferredBlobId);
              if (entryMatch && entryMatch.kind === "step" && entryMatch.step.deferredBlobId) {
                return conversation
                  .hydrateToolOutput(tid, { blobId: entryMatch.step.deferredBlobId, itemId, turnId: it.turnId ?? undefined })
                  .then(() => undefined);
              }
            }
            return undefined;
          },
          historyLoading:
            !creating &&
            Boolean(selectedThreadId) &&
            transcriptItems.length === 0 &&
            (loadingThreadId === selectedThreadId || threadSlice?.transcriptChecking === true),
          historyInitialized: resolveMainPaneHistoryInitialized({
            creating,
            selectedThreadId,
            hasCreatedHandover: Boolean(currentCreatedHandover),
            loadingThreadId,
            threadIdInSlice: threadSlice?.thread?.id,
            syncState: threadSlice?.syncState,
            turnsRev: threadSlice?.turnsRev,
            transcriptChecking: threadSlice?.transcriptChecking,
            hasHistoryError: Boolean(activeMainHistoryError),
          }),
          // 按 6072e9be6 恢复（LP-0561）：已有消息时同样透传 historyError 与 historyErrorCode，供正文顶部渲染重试条并区分同步中状态。
          historyError:
            !creating && selectedThreadId
              ? threadLoadError?.threadId === selectedThreadId
                ? threadLoadError.message
                : (readNonEmptyString(threadSlice?.historyError) ?? null)
              : null,
          historyErrorCode:
            !creating && selectedThreadId
              ? threadLoadError?.threadId === selectedThreadId
                ? (threadLoadError.errorCode ?? null)
                : (readNonEmptyString(threadSlice?.historyErrorCode) ?? null)
              : null,
          // 按 6072e9be6 恢复（LP-0561）：旧位置 assets/harness/features/conversation/history-view.js:398-413，分支来源横幅与安全跳转。
          forkedFrom: !creating ? resolveForkSourceInfo(threadRec, selectedSidebarSummary as Readonly<Record<string, unknown>> | null, selectedThreadId) : null,
          onSelectForkSource: originThreadId => {
            const expectedScope = authState.authScope;
            const expectedSourceId = selectedThreadId;
            if (!originThreadId || !expectedSourceId) return;
            if (authState.authScope !== expectedScope || workspaceStores.session.getState().selectedThreadId !== expectedSourceId) return;
            const liveSb = readLiveProjectedSidebarData();
            const originSummary =
              liveSb.recent.find(t => t.id === originThreadId) ??
              liveSb.pinned.find(t => t.id === originThreadId) ??
              liveSb.groups.flatMap(g => g.threads ?? []).find(t => t.id === originThreadId);
            void switchSessionView({
              thread: originSummary ?? {
                id: originThreadId,
                title:
                  resolveForkSourceInfo(threadRec, selectedSidebarSummary as Readonly<Record<string, unknown>> | null, selectedThreadId)?.title || "原会话",
                backend: activeBackend,
                instanceId: activeInstanceId,
              },
            });
          },
          onRetryHistory: () => {
            if (!selectedThreadId) return;
            setThreadLoadError(null);
            setLoadingThreadId(selectedThreadId);
            void conversation
              .selectAndLoadThread(selectedThreadId, { backend: activeBackend, instanceId: activeInstanceId, replaceHistory: true })
              .catch(err => {
                const errorCode = isSessionStoreSyncingError(err) ? SESSION_STORE_SYNCING_ERROR_CODE : null;
                setThreadLoadError({ threadId: selectedThreadId, message: err instanceof Error ? err.message : "加载会话失败", errorCode });
              })
              .finally(() => {
                setLoadingThreadId(prev => (prev === selectedThreadId ? null : prev));
              });
          },
          retryingTurnErrorId: inlineOp.retryId,
          // 按 6072e9be6 恢复（LP-0653）：等待 reader.openFileTab 完成并核验文件确实加载成功，失败时抛出错误让 locateQuoteTarget 弹出对应中文失败提示。
          onOpenFileLink: async (path, line, scope) => {
            const crossProjectId = scope?.projectId?.trim() || "";
            const crossThreadId = !crossProjectId ? scope?.threadId?.trim() || "" : "";
            if ((!hasReaderTarget && !crossProjectId && !crossThreadId) || !activeScopeKey) throw new Error("");
            const targetIdentity = crossProjectId
              ? { scopeKey: readerIdentity.scopeKey, projectId: crossProjectId, sourceProjectId: crossProjectId }
              : crossThreadId
                ? { scopeKey: readerIdentity.scopeKey, threadId: crossThreadId, sourceThreadId: crossThreadId }
                : readerIdentity;
            const tabId = await reader.openFileTab(targetIdentity, path, { line, mobileParentTabId: null });
            if (!tabId) throw new Error("");
            const tab = useReaderStore.getState().sessions[activeScopeKey]?.tabs.find(t => t.id === tabId);
            if (!tab || tab.loadState === "error" || (tab.kind === "file" && !tab.fileData)) {
              throw new Error("");
            }
          },
          // 按 6072e9be6 恢复（LP-0653）：透传变更链接与引用定位降级通知回调。
          onOpenChangeLink: (path, options) =>
            openWorkspaceQuoteChangeLink({
              hasReaderTarget,
              activeScopeKey,
              reader,
              readerIdentity,
              isMobile: effectiveIsMobile,
              path,
              options,
            }),
          onQuoteNotice: showNotice,
          // 按 6072e9be6 恢复（LP-0129 / LP-0603 / LP-0386 / LP-0449）：接入会话目标状态条、跨会话隔离操作、恢复行（查回执/重新读取/人工解锁）与独立编辑弹窗。
          activeGoal,
          goalRecovery: activeGoalRecovery,
          onEditGoal: () => {
            if (!creating && selectedThreadId) beginGoalEdit(selectedThreadId, rawThreadGoal, goalDeps);
          },
          onPauseGoal: () => {
            const st = (rawThreadGoal as { readonly status?: string } | null | undefined)?.status;
            if (!creating && selectedThreadId && (st === "active" || st === "paused" || st === "blocked")) {
              void changeGoalState("pause", selectedThreadId, rawThreadGoal, goalDeps);
            }
          },
          onResumeGoal: () => {
            const st = (rawThreadGoal as { readonly status?: string } | null | undefined)?.status;
            if (!creating && selectedThreadId && (st === "active" || st === "paused" || st === "blocked")) {
              void changeGoalState("resume", selectedThreadId, rawThreadGoal, goalDeps);
            }
          },
          onCancelGoal: () => {
            if (!creating && selectedThreadId) void changeGoalState("delete", selectedThreadId, rawThreadGoal, goalDeps);
          },
          onCheckGoalReceipt: () => {
            if (creating || !selectedThreadId) return;
            if (activeGoalPendingRecord) {
              void resolveGoalEditReceipt(selectedThreadId, goalDeps).then(() => bumpGoalUiRevision());
              return;
            }
            const composerRec = goalComposerRecoveries.get(selectedThreadId) as { readonly id?: string } | undefined;
            if (composerRec?.id) {
              void composer.pollPendingReceipt(OWNER, composerRec.id, { threadId: selectedThreadId }).finally(() => bumpGoalUiRevision());
            }
          },
          onReloadGoal: () => {
            if (creating || !selectedThreadId) return;
            void conversation.reloadThread(selectedThreadId).finally(() => bumpGoalUiRevision());
          },
          onManualUnlockGoal: () => {
            if (creating || !selectedThreadId) return;
            if (activeGoalPendingRecord) {
              void confirmUnlockGoalEditPending(selectedThreadId, { onUnlocked: () => bumpGoalUiRevision() });
              return;
            }
            if (goalComposerRecoveries.has(selectedThreadId)) {
              void requestProtocolConfirm("解除目标操作锁定", "请确认已在桌面核对目标状态，再解除本地待确认记录。", "解除锁定", true, "goal").then(ok => {
                if (!ok) return;
                goalComposerRecoveries.delete(selectedThreadId);
                persistGoalComposerRecoveries(false, { onNotice: showNotice });
                bumpGoalUiRevision();
              });
            }
          },
          // 透传远端 /api/read/turnIndex 轻目录、留白可用态回调与远端轮次跳转（OPT-035：同步与跳转失败静默降级）。
          navRemoteEntries,
          onNavGutterEligibleChange: setNavGutterEligible,
          onJumpToRemoteTurn: handleJumpToRemoteTurn,
          // 用户要求统一宿主机桌面进程启动边界（P0-4）：仅 Elves 本机桌面端与 Android 客户端开放浏览器打开回调，远程网页/PWA 不暴露。
          onOpenBrowser: isDesktopClient || isAndroidContainer ? path => localFileMenu.openBrowser(path) : undefined,
          getFileMenuOptions: localFileMenu.getFileMenuOptions,
          prefetchFileContextMenu: localFileMenu.prefetchFileContextMenu,
          // 按 6072e9be6 恢复（LP-0303）：向主会话正文透传 workspacePathsExist 批量探活、工作区级缓存作用域与待确认隐式文件引用原位升级回调。
          ...buildImplicitFileRefProps({
            workspacePathsExistSupported: authState.capabilities.workspacePathsExist === true,
            canVerifyPaths: localFileMenu.canVerifyPaths(),
            creating,
            selectedThreadId,
            authEpoch: readerAuthEpoch,
            scopeKey: activeScopeKey,
            workspaceCwd: readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarProjects.find(p => p.id === selectedProjectId)?.path ?? "",
            pathsOwnerKey: localFileMenu.pathsOwnerKey,
            peekPathExists: localFileMenu.peekPathExists,
            probePaths: localFileMenu.probePaths,
          }),
          // 按 v0.1.3 基线还原（UIP-0129）与 6072e9be6 恢复（LP-0181）：仅在当前会话子智能体能力启用时向主会话正文透传子智能体打开回调。
          onOpenSubagent: mainSubagentsEnabled ? handleOpenSubagentById : undefined,
          // 按 v0.1.3 基线还原（UIP-0196）与 6072e9be6 恢复（LP-0061）：
          // 传给 ConversationPane 的 compacting 仅反映已确认进行态 compactionInProgress（unknown 态仅驱动 compactionState 恢复横幅与 compactionDisabled，不得误判为压缩中强制排队或阻断目标入口）。
          compacting: compactionInProgress,
          compactionState,
          // 按 6072e9be6 恢复（LP-0549）：旧位置 assets/harness/features/conversation/compaction.js:180-239；
          // 补齐 onReloadCompaction 及 online/canReload/isClaude/nativeCommands 透传，避免“重新读取”按钮缺失或离线/Claude 抑制失效。
          compactionOnline: activeConnected,
          compactionCanReload: Boolean(!creating && selectedThreadId),
          compactionIsClaude: activeBackend === "claude",
          compactionNativeCommands: Array.isArray(threadRec?.nativeCommands)
            ? (threadRec.nativeCommands as readonly { readonly name?: string; readonly state?: string }[])
            : null,
          canCompact,
          compactionDisabled,
          scheduledCompactionDisabled,
          onTriggerCompaction: handleTriggerCompaction,
          onCheckCompactionReceipt: withThread(tid => conversation.checkCompactionReceipt(tid)),
          // 按 6072e9be6 恢复（LP-0070 / C2-0912）：真实未知点击“重新读取”走 conversation.recoverCompaction 完整核对与状态提示，不吞错。
          onReloadCompaction: withThread(tid => {
            void conversation.recoverCompaction(tid);
          }),
          // 按 6072e9be6 恢复（LP-0276 / LP-0573）：收口至带 confirmAction 确认与引用恒等并发重验的异步手动解除压缩锁定。
          onManualUnlockCompaction: withThread(tid => {
            void conversation.manuallyUnlockCompaction(tid, {
              onUnlocked: () => {
                workspaceStores.threadLive.getState().touchThread(tid);
              },
            });
          }),
          // 按 6072e9be6 恢复（LP-0088）：手机/Android 整页临时侧边会话过期或空闲释放时隐藏输入表单并展示只读过期横幅。
          sideExpiredMode: mainSideExpiredMode,
          // 按 6072e9be6 恢复（LP-0328）：旧位置 scripts/user-message-nav.test.mjs:992；透传授权域隔离用户消息书签，防止跨设备授权串台。
          navOwnerScope: authState.authScope || undefined,
          isDesktopClient,
          isAndroidContainer,
        }}
        reader={{
          ...readerLoaders,
          changesCache: reader.changesCache,
          sessionScopeKey: activeScopeKey,
          authEpoch: readerAuthEpoch,
          isDesktopClient,
          isAndroidContainer,
          // 按 6072e9be6 恢复（LP-0475 / LP-0194）：向右侧阅读器与文件上下文菜单透传当前会话连接态与只读状态，断线时隐藏停止按钮并切「最近输出」、只读时隐藏写操作。
          sideMenuConnected: transportConnected,
          sideMenuReadOnly: mainThreadReadOnly,
          onPersistSideThread: side => void handlePersistSideThread(side),
          // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，仅服务端显式声明 workspaceHtmlPreview === true 时启用 HTML 隔离预览。
          allowHtmlPreview: authState.capabilities.workspaceHtmlPreview === true,
          // 按 6072e9be6 恢复（LP-0799）：旧位置 assets/harness/features/shell.js:818-852 & task-views.js:395-428；
          // 补传 hasThread/threadId/projectId/creating/relatedViewKind/subagentsPending/subagentsCapabilityUnknown 与完整 canCreateSide/taskScopeSupported。
          launcherCapabilities: (() => {
            const subagentsAwaitingThread = Boolean(
              !creating &&
                selectedThreadId &&
                !relatedSessionView &&
                (activeBackend === "claude" || activeBackend === "antigravity") &&
                threadRec?.id !== selectedThreadId,
            );
            const mainThreadReadFailed = Boolean(!creating && selectedThreadId && threadLoadError?.threadId === selectedThreadId);
            return {
              hasTarget: hasReaderTarget,
              hasThread: !creating && Boolean(selectedThreadId),
              threadId: creating ? null : selectedThreadId,
              projectId: selectedProjectId,
              creating,
              relatedViewKind: relatedSessionView?.kind || "",
              canCreateSide:
                !creating &&
                Boolean(selectedThreadId) &&
                threadRec?.id === selectedThreadId &&
                !relatedSessionView &&
                transportConnected &&
                mainSideThreadsEnabled &&
                !mainThreadReadOnly &&
                !createSidePending,
              subagentsEnabled: mainSubagentsEnabled,
              subagentsPending: subagentsAwaitingThread && transportConnected && !mainThreadReadFailed,
              subagentsCapabilityUnknown: subagentsAwaitingThread && (!transportConnected || mainThreadReadFailed),
              taskScopeSupported: !creating && Boolean(selectedThreadId) && threadRec?.viewKind !== "subagent" && threadRec?.ephemeral !== true,
              connected: transportConnected,
            };
          })(),
          onQuoteFileCode: aux.handleQuoteReaderCode,
          onQuoteDiffSelection: aux.handleQuoteReaderDiff,
          onQuoteFileTarget: aux.handleQuoteReaderFileTarget,
          // 按 6072e9be6 恢复（LP-0191）：手机全屏文件/变更页留页连续收集 dock 透传与返回会话。
          collectedQuoteCount: mainCollectedQuoteCount,
          onQuoteSelection: !authState.readOnly
            ? payload => {
                aux.handleQuoteMessage({
                  message: { id: payload.messageId || `reader-${Date.now()}`, role: "assistant", text: payload.text },
                  selectedText: payload.text,
                  kind: payload.kind,
                  role: payload.role,
                  sourcePath: payload.sourcePath,
                  sourceProjectId: payload.sourceProjectId,
                  sourceThreadId: payload.sourceThreadId,
                  lineStart: payload.lineStart,
                  lineEnd: payload.lineEnd,
                  language: payload.language,
                  inMobileFullScreen: true,
                });
              }
            : undefined,
          onReturnToConversation: handleReturnFromMobileSubagent,
          // 按 6072e9be6 恢复（LP-0191 / LP-0187）：previewUrl 为空时回落 localFileMenu.openBrowser(path) 满足「浏览器打开」要求；
          // P0-4 边界收口：远程网页/PWA 禁止调用宿主机 /api/workspace/open-browser，仅本机桌面端与 Android 传递此回调。
          ...(isDesktopClient || isAndroidContainer
            ? {
                onOpenExternalHtml: (path, previewUrl, source) => {
                  if (previewUrl && typeof window !== "undefined") {
                    window.open(previewUrl, "_blank", "noopener,noreferrer");
                    return;
                  }
                  if (!path) return;
                  if (source?.sourceThreadId || source?.sourceProjectId) {
                    const srcProjRoot = source.sourceProjectId
                      ? (readLiveProjectedSidebarData().projects.find(p => p.id === source.sourceProjectId)?.path ?? "")
                      : "";
                    const resolvedPath =
                      isAndroidContainer && srcProjRoot && !/^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(path)
                        ? `${srcProjRoot.replace(/[\\/]+$/, "")}/${path.replaceAll("\\", "/").replace(/^\/+/, "")}`
                        : path;
                    void openLocalFileInBrowser({
                      path: resolvedPath,
                      isAndroidContainer,
                      threadId: source.sourceThreadId ?? null,
                      projectId: source.sourceProjectId ?? null,
                      creating,
                      selectedThreadId,
                      request: (endpoint, init) => transport.request(endpoint, init),
                      onNotice: showNotice,
                    });
                    return;
                  }
                  localFileMenu.openBrowser(path);
                },
              }
            : {}),
          // 按 6072e9be6 恢复（LP-0186 / LP-0304 / LP-0767）：向文件树/变更列表右键菜单补传浏览器打开、资源管理器定位与工作区绝对路径解析。
          onOpenBrowser:
            isDesktopClient || isAndroidContainer
              ? target => {
                  const rel = target.repository ? `${target.repository}/${target.path}` : target.path;
                  if (target.sourceThreadId || target.sourceProjectId) {
                    const srcProjRoot = target.sourceProjectId
                      ? (readLiveProjectedSidebarData().projects.find(p => p.id === target.sourceProjectId)?.path ?? "")
                      : "";
                    const browserPath =
                      target.absolutePath ||
                      (isAndroidContainer && srcProjRoot && !/^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(rel)
                        ? `${srcProjRoot.replace(/[\\/]+$/, "")}/${rel.replaceAll("\\", "/").replace(/^\/+/, "")}`
                        : rel);
                    void openLocalFileInBrowser({
                      path: browserPath,
                      isAndroidContainer,
                      threadId: target.sourceThreadId ?? null,
                      projectId: target.sourceProjectId ?? null,
                      creating,
                      selectedThreadId,
                      request: (endpoint, init) => transport.request(endpoint, init),
                      onNotice: showNotice,
                    });
                    return;
                  }
                  localFileMenu.openBrowser(target.absolutePath || rel);
                }
              : undefined,
          onRevealInFolder: target => {
            const rel = target.repository ? `${target.repository}/${target.path}` : target.path;
            void reader.openInApplication(resolveReaderTargetIdentity(readerIdentity, target), "fileManager", { path: rel }).catch(err => {
              if ((err as { readonly name?: unknown } | null)?.name === "AbortError") return;
              const managerLabel = typeof document !== "undefined" && document.documentElement.dataset.platform === "macos" ? "Finder" : "File Explorer";
              showNotice(err instanceof Error ? err.message : `无法在 ${managerLabel} 中打开`, true);
            });
          },
          resolveAbsolutePath: target => {
            const rawPath = String(target.path ?? "").trim();
            if (!rawPath) return null;
            if (/^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(rawPath)) return rawPath;
            const rel = (target.repository ? `${target.repository}/${rawPath}` : rawPath).replaceAll("\\", "/").replace(/^\/+/, "");
            let root = "";
            if (target.sourceProjectId && target.sourceProjectId !== selectedProjectId) {
              root = (readLiveProjectedSidebarData().projects.find(p => p.id === target.sourceProjectId)?.path ?? "").trim().replace(/[\\/]+$/, "");
            } else if (target.sourceThreadId && target.sourceThreadId !== selectedThreadId) {
              const liveSb = readLiveProjectedSidebarData();
              const matchedThread =
                liveSb.groups.flatMap(g => g.threads ?? []).find(t => t.id === target.sourceThreadId) ??
                liveSb.recent.find(t => t.id === target.sourceThreadId);
              root = (readNonEmptyString((matchedThread as Record<string, unknown> | undefined)?.cwd) ?? "").trim().replace(/[\\/]+$/, "");
            } else {
              const activeSession = activeScopeKey ? useReaderStore.getState().sessions[activeScopeKey] : undefined;
              const tabRoot = activeSession?.tabs.find(t => t.filesMeta?.root || t.changesMeta?.root);
              const fallbackCwd = readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarProjects.find(p => p.id === selectedProjectId)?.path ?? "";
              root = (tabRoot?.filesMeta?.root || tabRoot?.changesMeta?.root || fallbackCwd).trim().replace(/[\\/]+$/, "");
            }
            if (!root) return null;
            const useBackslash = root.includes("\\");
            return `${root}${useBackslash ? "\\" : "/"}${useBackslash ? rel.replaceAll("/", "\\") : rel}`;
          },
          onRevokeHtmlPreviewLease: (leaseId, _url, reason) => void reader.revokeHtmlPreviewLease(leaseId, { keepalive: reason === "page-dispose" }),
          onCopyText: copyText,
          onLoadOpenInApps: handleLoadOpenInApps,
          onPeekOpenInApps: handlePeekOpenInApps,
          onOpenInApp: (target, app) => {
            const rel = target.repository ? `${target.repository}/${target.path}` : target.path;
            void reader.openInApplication(resolveReaderTargetIdentity(readerIdentity, target), app.target, { path: rel }).catch(err => {
              if ((err as { readonly name?: unknown } | null)?.name === "AbortError") return;
              showNotice(err instanceof Error ? err.message : "无法打开应用", true);
            });
          },
          onOpenIndependentWindow: independentWindowAvailable({ isDesktopClient })
            ? target => void runtime.openPreviewInWindow(buildPreviewWindowTarget(target, { creating, selectedThreadId, selectedProjectId }))
            : undefined,
          // 按 6072e9be6 恢复（LP-0282）：透传当前会话/授权/cacheScope 身份守卫给 stopBackgroundTask，防止跨授权或切会话误停。
          onStopBackgroundTask: withThread((tid, task) =>
            reader.stopBackgroundTask(tid, task.id, {
              token: task.token,
              expectedScopeKey: activeScopeKey ?? undefined,
              expectedAuthEpoch: readerAuthEpoch,
              expectedCacheScope: authState.authScope || undefined,
              getCurrentCacheScope: () => authScopeRef.current || null,
            }),
          ),
          onCreateSideThread: () => void handleCreateSideThread(),
          onConfirmClearSideCreation: handleConfirmClearSideCreation,
          onSideCreationTabClose: handleSideCreationTabClose,
          renderSideSession: ctx => (
            <SideSessionView
              context={ctx}
              transport={transport}
              reader={reader}
              authEpoch={readerAuthEpoch}
              workspaceOpenInSupported={workspaceOpenInSupported}
              workspaceFileCapabilities={authState.capabilities.workspaceFileCapabilities === true}
              explorerIconFallback={explorerIconFallback}
              parentThreadId={selectedThreadId}
              workspaceCwd={readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarProjects.find(p => p.id === selectedProjectId)?.path ?? ""}
              workspaceLinuxCwd={readNonEmptyString(activeThreadRecord?.linuxCwd) ?? null}
              wslDistribution={readNonEmptyString(activeThreadRecord?.wslDistribution) ?? fallbackThreadMeta?.wslDistribution ?? null}
              composer={composer}
              approval={approval}
              sidePresence={controllers.sidePresence}
              authState={authState}
              transportConnected={transportConnected}
              fallbackBackend={activeBackend}
              fallbackInstanceId={activeInstanceId}
              fallbackInstanceLabel={enabledInstances.find(item => item.id === activeInstanceId)?.label || activeBackend}
              fallbackModelId={modelState.selectedId}
              fallbackReasoningEffort={modelState.effort}
              models={modelState.list}
              scheduledMessages={scheduledMsgCtrl}
              isDesktopClient={isDesktopClient}
              isAndroidContainer={isAndroidContainer}
              createPromptEditor={hostDeps.createPromptEditor}
              onOpenIndependentWindow={
                independentWindowAvailable({ isDesktopClient })
                  ? (path, line) =>
                      void runtime.openPreviewInWindow(
                        buildPreviewWindowTarget({ kind: "file", path, line, sourceThreadId: ctx.threadId }, { creating, selectedThreadId, selectedProjectId }),
                      )
                  : undefined
              }
              onCopyText={copyText}
              onNotice={showNotice}
              onSyncSideState={handleSyncSideState}
              onRegisterSidePane={handleRegisterSidePane}
              onHistoryCommitted={controllers.eventsBridge.replayHeldDeltas}
            />
          ),
          renderSubagent: ctx => (
            <SubagentSessionView
              context={ctx}
              transport={transport}
              reader={reader}
              authEpoch={readerAuthEpoch}
              workspaceOpenInSupported={workspaceOpenInSupported}
              workspaceFileCapabilities={authState.capabilities.workspaceFileCapabilities === true}
              workspacePathsExistSupported={authState.capabilities.workspacePathsExist === true}
              explorerIconFallback={explorerIconFallback}
              parentThreadId={selectedThreadId}
              workspaceCwd={readNonEmptyString(activeThreadMeta?.cwd) ?? sidebarProjects.find(p => p.id === selectedProjectId)?.path ?? ""}
              workspaceLinuxCwd={readNonEmptyString(activeThreadRecord?.linuxCwd) ?? null}
              wslDistribution={readNonEmptyString(activeThreadRecord?.wslDistribution) ?? fallbackThreadMeta?.wslDistribution ?? null}
              fallbackBackend={activeBackend}
              fallbackInstanceId={activeInstanceId}
              fallbackInstanceLabel={enabledInstances.find(item => item.id === activeInstanceId)?.label || activeBackend}
              fallbackModelId={modelState.selectedId}
              fallbackReasoningEffort={modelState.effort}
              models={modelState.list}
              isDesktopClient={isDesktopClient}
              isAndroidContainer={isAndroidContainer}
              transportConnected={transportConnected}
              onOpenIndependentWindow={
                independentWindowAvailable({ isDesktopClient })
                  ? (path, line) =>
                      void runtime.openPreviewInWindow(
                        buildPreviewWindowTarget(
                          { kind: "file", path, line, sourceThreadId: ctx.threadId || selectedThreadId },
                          { creating, selectedThreadId, selectedProjectId },
                        ),
                      )
                  : undefined
              }
              onCopyText={copyText}
              onNotice={showNotice}
              onQuoteMessage={!authState.readOnly ? aux.handleQuoteMessage : undefined}
              inMobileFullScreen={effectiveIsMobile}
              collectedQuoteCount={mainCollectedQuoteCount}
              onReturnToConversationFromMobileScreen={handleReturnFromMobileSubagent}
              onHistoryCommitted={controllers.eventsBridge.replayHeldDeltas}
            />
          ),
        }}
        remoteAccessProps={{ isDesktopClient, adapter: remoteAccessAdapter, onNavigateBack: () => void handleSelectRoute("sessions") }}
        settingsProps={{ runtimeBridge: runtime.settingsRuntimeBridge, isMacPlatform: osPlatform === "macos", onRegisterLeaveGuard: registerLeaveGuard }}
      />

      {/* 按 6072e9be6 恢复（LP-0129 / LP-0603）：旧位置 assets/harness/features/goal/status.js:406-547，目标编辑与回执核对独立弹窗 */}
      {activeGoalEditDraft && selectedThreadId ? (
        <GoalEditDialog
          open
          threadId={activeGoalEditDraft.threadId}
          value={activeGoalEditDraft.objective}
          baseline={activeGoalEditDraft.baseline}
          currentGoal={rawThreadGoal}
          isClaude={activeBackend === "claude"}
          online={activeConnected}
          readOnly={authState.readOnly}
          pendingRecord={activeGoalPendingRecord}
          currentDeviceId={authState.deviceId}
          hasReceiptRequest={activeGoalHasReceiptRequest}
          onValueChange={nextValue => {
            const current = goalEditDraftFor(activeGoalEditDraft.threadId) as GoalEditDraft | null;
            if (current) {
              setGoalEditDraftFor(activeGoalEditDraft.threadId, { ...current, objective: nextValue });
              bumpGoalUiRevision();
            }
          }}
          onSubmit={() => submitGoalEdit(activeGoalEditDraft.threadId, goalDeps)}
          onCancel={() => cancelGoalEdit(activeGoalEditDraft.threadId, goalDeps)}
          onCheckReceipt={() =>
            resolveGoalEditReceipt(activeGoalEditDraft.threadId, goalDeps).then(() => {
              bumpGoalUiRevision();
            })
          }
          onUnlocked={() => bumpGoalUiRevision()}
          onNotice={showNotice}
        />
      ) : null}

      <ConfirmDialog
        open={confirmDialog.open && confirmState !== null}
        className={confirmDialogContent.className}
        onOpenChange={open => {
          if (!open && confirmDialog.open && !confirmBusy) {
            if (confirmState?.kind === "delete") {
              workspaceStores.sidebar.getState().cancelDeletionConfirm(confirmState.thread.id, confirmState.expectedDeviceId || undefined);
            }
            if (confirmState?.kind === "claude-project-trust") settleTrustConfirm(false);
            if (confirmState?.kind === "protocol") settleProtocolConfirm(false);
            setConfirmDialog(prev => ({ ...prev, open: false }));
          }
        }}
        tone={confirmDialogContent.tone}
        title={confirmDialogContent.title}
        description={confirmDialogContent.description}
        confirmLabel={confirmDialogContent.confirmLabel}
        confirmDisabled={Boolean(removeTarget && (authState.readOnly || !transportConnected || !sidebarProjects.some(p => p.id === removeTarget.id)))}
        confirmLoading={confirmBusy}
        onConfirm={() => {
          if (!confirmDialog.open || !confirmState || confirmBusy) return;
          if (confirmState.kind === "protocol") {
            setConfirmDialog(prev => ({ ...prev, open: false }));
            settleProtocolConfirm(true);
            return;
          }
          if (confirmState.kind === "claude-project-trust") {
            setConfirmDialog(prev => ({ ...prev, open: false }));
            settleTrustConfirm(true);
            return;
          }
          setConfirmBusy(true);
          if (confirmState.kind === "remove-project") {
            void sidebar
              .removeProject(confirmState.project.id)
              .then(ok => {
                if (ok) setConfirmDialog(prev => ({ ...prev, open: false }));
              })
              .finally(() => setConfirmBusy(false));
            return;
          }
          if (confirmState.kind === "logout") {
            // 按 6072e9be6 恢复（LP-0730）：旧位置 assets/harness/features/shell.js:687-709
            // 校验确认期间 deviceId 变更；/api/logout 失败时弹出错误提示并恢复按钮，停留在原工作区不强制登出。
            void auth
              .logout({ expectedDeviceId: confirmState.expectedDeviceId })
              .then(() => setConfirmDialog(prev => ({ ...prev, open: false })))
              .catch(error => {
                setConfirmDialog(prev => ({ ...prev, open: false }));
                if ((error as { readonly name?: unknown } | null)?.name === "AbortError") return;
                showNotice(error instanceof Error && error.message ? error.message : "退出失败，请重试。", true);
              })
              .finally(() => setConfirmBusy(false));
            return;
          }
          // 按 6072e9be6 恢复（LP-0198）：确认后校验设备授权与连接状态，先同帧释放 confirming 占位再由 sidebar.deleteThread 原子转入 submitting。
          workspaceStores.sidebar.getState().cancelDeletionConfirm(confirmState.thread.id, confirmState.expectedDeviceId || undefined);
          if ((confirmState.expectedDeviceId && authState.deviceId !== confirmState.expectedDeviceId) || authState.readOnly || !anyBackendConnected) {
            setConfirmDialog(prev => ({ ...prev, open: false }));
            setConfirmBusy(false);
            return;
          }
          retiredThreadIdsRef.current.add(confirmState.thread.id);
          transcriptProjectionCacheRef.current?.evictThread(confirmState.thread.id);
          workspaceStores.receipt.getState().discardDeferredErrorsForThread(confirmState.thread.id);
          const task = sidebar.deleteThread({ id: confirmState.thread.id, title: confirmState.thread.title });
          void task.then(() => setConfirmDialog(prev => ({ ...prev, open: false }))).finally(() => setConfirmBusy(false));
        }}
      />
      <ContainerDialog
        open={Boolean(renameSideTarget)}
        onOpenChange={next => {
          if (!next && !renameSideTarget?.busy) setRenameSideTarget(null);
        }}
        title="重命名侧边会话"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" size="sm" disabled={Boolean(renameSideTarget?.busy)} onClick={() => setRenameSideTarget(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={Boolean(renameSideTarget?.busy)}
              disabled={!renameSideTarget?.draft.trim() || Boolean(renameSideTarget?.busy)}
              onClick={() => void handleSubmitRenameSideThread()}
            >
              保存
            </Button>
          </div>
        }
      >
        <form
          onSubmit={event => {
            event.preventDefault();
            void handleSubmitRenameSideThread();
          }}
        >
          <Input
            autoFocus
            value={renameSideTarget?.draft ?? ""}
            onChange={event => setRenameSideTarget(prev => (prev ? { ...prev, draft: event.target.value } : null))}
            placeholder="输入侧边会话名称"
            aria-label="侧边会话名称"
          />
        </form>
      </ContainerDialog>
      {/* 按 6072e9be6 恢复（LP-0682 分支 4）：手机/Android 新建侧边等待整页复用 MobileScreen（220ms/165ms 动效、inert 引用计数锁、Tab 焦点陷阱） */}
      {(effectiveIsMobile ||
        isAndroidContainer ||
        (!isDesktopClient && typeof window !== "undefined" && window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true)) &&
      mobileSideCreation
        ? (() => {
            const vm = resolveMobileSideCreationViewModel(mobileSideCreation);
            return (
              <MobileScreen open onClose={handleRequestMobileSideCreationBack} showBackButton={false} ariaLabel={vm.title} className="side-creation-screen">
                {/* 对齐 6072e9be6 features.css:838：手机整页工具顶栏统一左 12px / 右 8px / 上下 3px，返回按钮 48×32px 无框纯文字。 */}
                <header className="session-tools-heading flex min-h-[48px] shrink-0 items-center justify-between gap-[6px] border-b border-line py-[3px] pr-2 pl-3">
                  <h1 className="m-0 min-w-0 truncate text-[0.85714rem] font-semibold text-fg">{vm.title}</h1>
                  <Button
                    variant="text"
                    size="sm"
                    compact
                    aria-label={vm.backAriaLabel}
                    onClick={handleRequestMobileSideCreationBack}
                    className="session-tools-back h-8 min-h-8 min-w-[48px] border-0 px-[5px] text-[length:var(--control-font-size-sm,12px)] font-medium text-fg"
                  >
                    {vm.backLabel}
                  </Button>
                </header>
                <div role="status" className="side-creation-status flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                  {vm.showSpinner ? <Spinner size={18} /> : null}
                  <p className="m-0 text-[length:var(--control-font-size-md,13px)] text-fg-secondary">{vm.statusText}</p>
                  {vm.showUnlockButton ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-label={vm.unlockAriaLabel}
                      className="side-creation-clear-btn"
                      onClick={() => handleConfirmClearSideCreation(mobileSideCreation.requestId)}
                    >
                      {vm.unlockLabel}
                    </Button>
                  ) : null}
                </div>
              </MobileScreen>
            );
          })()
        : null}
      {showBootOverlay ? (
        <ColdStartBootOverlay caption={bootOverlayCaption} leaving={bootOverlayLeaving} slow={bootOverlaySlow} onSkip={() => setBootOverlayLeaving(true)} />
      ) : null}
    </ComposerFileMentionStateContext.Provider>
  );
}
