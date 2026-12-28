import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { sessionAttentionState, sessionStatusPresentation } from "../../../../../assets/harness/session-status.js";
import { isMissingThreadErrorForSession } from "../../protocol/conversation/session-model";
import { session as coreSession } from "../../protocol/core/state";
import { SESSION_STORE_SYNCING_ERROR_CODE, isSessionStoreSyncingError } from "../../protocol/core/store";
import { privateInputScope } from "../../protocol/session/capabilities";
import { workspaceStores } from "../../stores";
import { type ReceiptOwnerSlice, isReceiptSending } from "../../stores/receiptStore";
import type { ApprovalDecisionExtra } from "../conversation/ApprovalDock";
import type { ComposerMetricsSnapshot } from "../conversation/composerFooterHelpers";
import { type MissingThreadState, executeMissingThreadRecheck } from "../conversation/ConversationPaneHelpers";
import { canAddQuoteToComposer } from "../conversation/composerFileMentions";
import type {
  ApprovalDecision,
  ComposerModelCapability,
  ConversationBackend,
  ConversationPaneProps,
  MessageQuoteSelectionPayload,
  PendingReceiptItem,
  PromptEditorBridge,
  PromptEditorHandle,
  QueueDisplayItem,
  QueuedEditRecoveryState,
} from "../conversation/index";
import {
  type PanePromptOptimizationContext,
  type PromptOptimizationRunnerViewState,
  buildPanePromptOptimizationViewProps,
  createPanePromptOptimizationRunner,
} from "../conversation/promptOptimizationState";
import { createDebouncedDraftSaver } from "../conversation/composerModelHelpers";
import { selectRecallableLastQueuedMessage } from "../conversation/queuedWithdrawModel";
import { resolveThreadCompactionControlState } from "../conversation/compactionControl";
import { applyScheduledPromptSpacing, blurPromptEditorIfFocused } from "../conversation/prosemirrorPromptBridge";
import type { CompactionStateSnapshot } from "../conversation/transcriptFeaturesModel";
import type { ApprovalController } from "../runtime/approvalController";
import type { AuthControllerState } from "../runtime/authController";

/** 构造右侧侧边/子智能体 ConversationController 共用请求适配层。 */
export function createReaderControllerTransport(
  transport: RuntimeTransport,
  opts: { readonly isReadOnly: () => boolean; readonly getAuthScope?: () => string },
) {
  return {
    requestJson: <T = unknown>(path: string, body?: unknown, reqOpts?: { readonly signal?: AbortSignal; readonly idempotencyKey?: string }) =>
      transport.request<T>(path, {
        method: body === undefined ? "GET" : "POST",
        body,
        signal: reqOpts?.signal,
        idempotencyKey: reqOpts?.idempotencyKey,
      }),
    isReadOnly: opts.isReadOnly,
    ...(opts.getAuthScope ? { getAuthScope: opts.getAuthScope } : {}),
  };
}
import {
  type ComposerController,
  type ComposerDraftPayload,
  type ExtendedFailedInputRecoveryRecord,
  canRestoreFailedRecovery,
  isComposerDraftEmpty,
  isMatchingSubmittedPendingDraft,
} from "../runtime/composerController";
import type { ReaderController } from "../runtime/readerController";
import type { RuntimeTransport } from "../runtime/runtimeTransport";
import type { ScheduledMessageController } from "../runtime/scheduledMessageController";
import { type SidePresenceManager, buildSideSessionMetricsInput } from "../runtime/sidePresenceManager";
import { useMainFirstGateDeferred } from "../sessionSwitchCoordinator";
import {
  CLAUDE_GOAL_ADD_ATTACHMENTS_UNSUPPORTED_NOTICE,
  CLAUDE_GOAL_ATTACHMENTS_UNSUPPORTED_NOTICE,
  applyComposerQuoteAction,
  createSessionMetricsController,
  formatPromptOptimizationAppliedNotice,
  formatPromptOptimizationFailureNotice,
  shouldBlockClaudeGoalAddingAttachments,
  shouldBlockClaudeGoalToggleWithAttachments,
  useExternalOwnershipActions,
} from "../useWorkspaceRootAux";
import {
  EMPTY_COMPOSER_DRAFT,
  buildQuestionAnswerMap,
  createQuoteCardFromMessage,
  inferConversationBackend,
  type projectDockEntries,
  readNonEmptyString,
  resolveBackendConnected,
} from "../workspaceViewProjectors";
import type { ReaderSessionSlotContext } from "./ReaderExtensionViews";
import type { WorkspaceCopyCommands } from "../clipboard/workspaceCopyCommands";
import type { ReaderSideSessionData } from "./readerStore";
import {
  INITIAL_SESSION_MISSING_STATE,
  type SessionSlidePreloadHandle,
  createSessionSlidePreloadHandle,
  useSessionSlidePreloadSnapshot,
} from "./sessionSlidePreload";
import type { SidePaneRuntimeHandle } from "./SideSessionView";

export interface SideSessionViewProps {
  readonly context: ReaderSessionSlotContext;
  readonly transport: RuntimeTransport;
  readonly reader?: ReaderController;
  readonly authEpoch?: number;
  readonly workspaceOpenInSupported?: boolean;
  readonly workspaceFileCapabilities?: boolean;
  readonly explorerIconFallback?: string | null;
  readonly parentThreadId?: string | null;
  readonly workspaceCwd?: string;
  readonly workspaceLinuxCwd?: string | null;
  readonly wslDistribution?: string | null;
  readonly composer: ComposerController;
  readonly approval: ApprovalController;
  readonly sidePresence: SidePresenceManager;
  readonly authState: AuthControllerState;
  readonly transportConnected: boolean;
  readonly fallbackBackend: ConversationBackend;
  readonly fallbackInstanceId: string;
  readonly fallbackInstanceLabel: string;
  readonly fallbackModelId: string;
  readonly fallbackReasoningEffort: string;
  readonly models: ReadonlyArray<ComposerModelCapability>;
  readonly scheduledMessages?: ScheduledMessageController;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly onOpenIndependentWindow?: (path: string, line?: number | null) => void;
  readonly copyCommands?: WorkspaceCopyCommands;
  readonly onCopyText?: (value: string) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onSyncSideState?: (threadId: string, patch: Partial<ReaderSideSessionData>, source?: "pane" | "related" | "event", scopeKey?: string) => void;
  readonly onRegisterSidePane?: (threadId: string, handle: SidePaneRuntimeHandle) => () => void;
  readonly onHistoryCommitted?: (threadId: string) => boolean;
}

export const INITIAL_MISSING_STATE: MissingThreadState = { missing: false, checking: false, reason: "" };

/**
 * 用户要求（2026-12-08）：侧边会话与主会话完全共用同一套排队消息渲染、拖拽/键盘排序、按钮（引导/重试/恢复）与 ⋯ 更多菜单，
 * 不显示多余的排队数量头，且按 pane 隔离操作与排队编辑状态。（LP-0516 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/session-aux-controller.js:238-253）
 */
export function resolveSideQueuePanelProps(params: {
  readonly isMissing: boolean;
  readonly queuedMessages: readonly QueueDisplayItem[];
  readonly queuedEditRecovery: QueuedEditRecoveryState | null;
  readonly queueSendNowSupported: boolean;
}) {
  if (params.isMissing) {
    return {
      queuedMessages: [] as readonly QueueDisplayItem[],
      queuedEditRecovery: null as QueuedEditRecoveryState | null,
      queueSendNowSupported: false,
    };
  }
  return {
    queuedMessages: params.queuedMessages,
    queuedEditRecovery: params.queuedEditRecovery,
    queueSendNowSupported: params.queueSendNowSupported,
  };
}

function stripMissingSideLiveFields(raw: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  if (!raw) return {};
  const next: Record<string, unknown> = { ...raw };
  for (const field of [
    "status",
    "running",
    "waiting",
    "requests",
    "pendingRequests",
    "hasPendingRequests",
    "hasUnreadTurn",
    "unread",
    "externalWriter",
    "lastTurnOutcome",
    "sideThreadAttention",
    "priority",
    "displayStatus",
    "backgroundTasks",
    "backgroundTaskItems",
    "backgroundTaskSummary",
    "scheduledMessageSummary",
    "scheduledMessageRevision",
  ]) {
    delete next[field];
  }
  return next;
}

/**
 * 按 6072e9be6 恢复（LP-0023 / LP-0552）：旧位置 assets/harness/features/conversation/conversation-pane.js:1138-1176
 * - 用户要求侧边标签显示真实执行状态：沿用原生状态及等待判断，不把发送中、排队或待确认占位当成执行中。（LP-0552 按 6072e9be6 恢复）
 * - 用户要求命名和确认关闭同步外层标签；这些变化即使没有伴随运行/未读变化，也不能被去重丢弃。（LP-0552 按 6072e9be6 恢复）
 */
export function buildSideTabStateSyncPayload(params: {
  readonly threadId: string;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly liveStatus?: unknown;
  readonly isRunning?: boolean;
  readonly tabTitle: string;
  readonly paneOnline: boolean;
  readonly missing: boolean;
  readonly externalWriter: boolean;
  readonly composerReady?: boolean;
}): { readonly signature: string; readonly patch: Partial<ReaderSideSessionData> } {
  const { threadId, rawThread, liveStatus, isRunning, tabTitle, paneOnline, missing, externalWriter, composerReady = false } = params;
  const closed = rawThread?.sideThreadClosed === true;
  const effectiveThread: Record<string, unknown> = missing ? stripMissingSideLiveFields(rawThread) : { ...(rawThread ?? {}), externalWriter };
  if (!missing) {
    if (liveStatus !== null && liveStatus !== undefined) {
      effectiveThread.status = liveStatus;
    } else if (isRunning === true && !closed && paneOnline) {
      effectiveThread.status = { type: "active" };
    }
  }
  if (!missing && effectiveThread.hasUnreadTurn === true && (effectiveThread.displayStatus as { readonly state?: unknown } | null)?.state === "idle") {
    delete effectiveThread.displayStatus;
  }
  const rawStatus = effectiveThread.status as string | { readonly status?: string | { readonly type?: string }; readonly type?: string } | undefined;
  const nestedStatus = typeof rawStatus === "object" && rawStatus !== null ? (rawStatus.status ?? rawStatus) : rawStatus;
  const statusType = typeof nestedStatus === "string" ? nestedStatus : typeof nestedStatus === "object" && nestedStatus !== null ? nestedStatus.type : "";
  const statusIndicatesActive = ["active", "inProgress", "running"].includes(String(statusType ?? ""));
  const effectiveActive = paneOnline && !closed && !missing && (isRunning === true || (isRunning === undefined && statusIndicatesActive));
  if (!missing && effectiveThread.priority && typeof effectiveThread.priority === "object") {
    const prevPriority = effectiveThread.priority as Readonly<Record<string, unknown>>;
    if (prevPriority.active !== effectiveActive || (effectiveActive && prevPriority.attentionState !== "active")) {
      const { attentionState: _staleAttention, ...restPriority } = prevPriority;
      effectiveThread.priority = {
        ...restPriority,
        status: effectiveThread.status,
        active: effectiveActive,
      };
    }
  } else if (!missing && effectiveActive) {
    effectiveThread.running = true;
  }
  if (!missing && effectiveActive) {
    delete effectiveThread.displayStatus;
  }
  const attention = sessionAttentionState(effectiveThread);
  // 用户确认侧边完整同步审批、回复、后台任务等展示状态，不借正文未读表达待处理请求。（LP-0552 按 6072e9be6 恢复）
  const displayStatus = sessionStatusPresentation(effectiveThread);
  // 用户要求侧边标签显示真实执行状态：沿用原生状态及等待判断，不把发送中、排队或待确认占位当成执行中。（LP-0552 按 6072e9be6 恢复）
  const running = effectiveActive && attention !== "waiting";
  const rawUnread = !missing && (typeof effectiveThread.hasUnreadTurn === "boolean" ? effectiveThread.hasUnreadTurn : attention === "unread");
  // 执行中与未读蓝点严格互斥：活跃执行期间绝不把旧快照残留未读同步为侧边标签/相关会话蓝点。
  const unread = !running && rawUnread;
  const title = readNonEmptyString(rawThread?.title) ?? tabTitle;
  const scheduledRev = rawThread?.scheduledMessageRevision;
  const scheduled =
    !missing && typeof scheduledRev === "number" && Number.isSafeInteger(scheduledRev)
      ? {
          scheduledMessageSummary: rawThread?.scheduledMessageSummary as ReaderSideSessionData["scheduledMessageSummary"],
          scheduledMessageRevision: scheduledRev,
        }
      : {};
  const rawEph = typeof rawThread?.ephemeral === "boolean" ? rawThread.ephemeral : undefined;
  const rawPersist = rawEph === false ? false : typeof rawThread?.canPersist === "boolean" ? !closed && !missing && rawThread.canPersist : undefined;
  const patch: Partial<ReaderSideSessionData> = {
    threadId,
    title,
    running,
    unread,
    hasUnreadTurn: unread,
    displayStatus,
    externalWriter,
    ...scheduled,
    ...(typeof rawEph === "boolean" ? { ephemeral: rawEph } : {}),
    ...(typeof rawPersist === "boolean" ? { canPersist: rawPersist } : {}),
    ...(closed ? { closed: true } : {}),
  };
  // 用户要求命名和确认关闭同步外层标签；这些变化即使没有伴随运行/未读变化，也不能被去重丢弃。（LP-0552 按 6072e9be6 恢复）
  return { signature: JSON.stringify([patch, composerReady]), patch };
}

export function buildSideApprovalOptions(decision: ApprovalDecision, extra?: ApprovalDecisionExtra) {
  return {
    decision,
    optionId: extra?.optionId,
    optionIndex: extra?.optionIndex,
    feedback: extra?.feedback,
  };
}

type ProjectedDockEntries = ReturnType<typeof projectDockEntries>;

export function createSideDockActionHandlers(params: {
  readonly approval: ApprovalController;
  readonly ownerKey: string;
  readonly threadId: string;
  readonly receiptOwner: ReceiptOwnerSlice | undefined;
  readonly questions: ProjectedDockEntries["questions"];
  readonly elicitations: ProjectedDockEntries["elicitations"];
  readonly paneOnline?: boolean;
  readonly onReloadSide?: () => Promise<unknown> | void;
}): Pick<
  ConversationPaneProps,
  "onApproveDecision" | "onSubmitQuestion" | "onSkipQuestion" | "onCancelQuestion" | "onCheckAsyncReceipt" | "onUnlockAsyncReceipt" | "onSubmitElicitation"
> {
  const { approval, ownerKey, threadId, receiptOwner, questions, elicitations, paneOnline, onReloadSide } = params;
  const cancelOrDecline = (id: string, kind: string, method?: string) =>
    kind === "cancel" ? approval.cancelElicitation(ownerKey, threadId, id, method) : approval.declineElicitation(ownerKey, threadId, id, method);

  return {
    onApproveDecision: (id, decision, extra?: ApprovalDecisionExtra) => {
      const raw = receiptOwner?.approvals.find(a => a.id === id);
      if (raw) void approval.submitApproval(ownerKey, threadId, raw, buildSideApprovalOptions(decision, extra));
    },
    onSubmitQuestion: payload => {
      const raw = receiptOwner?.questions.find(q => q.id === payload.requestId);
      if (!raw) return;
      const projected = questions.find(q => q.id === payload.requestId);
      const map = buildQuestionAnswerMap(
        payload.answers,
        payload.customInputs,
        projected?.questions.map(q => q.id),
      );
      void (raw.isAsync
        ? approval.submitAsyncQuestion(ownerKey, threadId, raw, map, { fields: projected?.questions })
        : approval.submitBlockingQuestion(ownerKey, threadId, raw, map, projected?.questions));
    },
    onSkipQuestion: id => {
      const raw = receiptOwner?.questions.find(q => q.id === id);
      if (!raw) return;
      void (raw.isAsync
        ? approval.submitAsyncQuestion(ownerKey, threadId, raw, null, { skip: true })
        : raw.method === "item/tool/requestUserInput"
          ? approval.skipBlockingQuestion(ownerKey, threadId, raw)
          : cancelOrDecline(id, "cancel", raw.method));
    },
    onCancelQuestion: (id, kind) => {
      const raw = receiptOwner?.questions.find(q => q.id === id);
      if (!raw) return;
      void (raw.isAsync
        ? approval.submitAsyncQuestion(ownerKey, threadId, raw, null, { skip: true })
        : raw.method === "item/tool/requestUserInput"
          ? approval.skipBlockingQuestion(ownerKey, threadId, raw)
          : cancelOrDecline(id, kind, raw.method));
    },
    // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approvals.js:139-186
    // 侧边面板异步问答 404/unknown 同步开放「查回执」与「已人工确认」；侧边解锁同步刷新主/侧面板审批区与侧栏并在线重读主/侧会话。
    onCheckAsyncReceipt: () => {
      void approval.recoverAsyncQuestionReceipts().catch(() => {});
    },
    onUnlockAsyncReceipt: id => {
      approval.dismissAsyncQuestionReceipt(threadId, id, {
        online: paneOnline,
        onReload: onReloadSide,
        reloadMain: true,
      });
    },
    onSubmitElicitation: payload => {
      const raw = elicitations.find(e => e.id === payload.requestId);
      if (payload.action === "accept" && raw) {
        void approval.submitElicitationForm(ownerKey, threadId, raw, payload.content ?? {});
        return;
      }
      void cancelOrDecline(payload.requestId, payload.action === "accept" ? "cancel" : payload.action, raw?.method);
    },
  };
}

/**
 * 按 6072e9be6 恢复（LP-0074）：旧位置 assets/harness/features/queue/queued-edit.js:762-814；
 * 侧边会话空框按 ↑ 跳过压缩项（compact）、已投递 accepted 项及非 queued 项，Claude 无 remoteQueue 时返回 null。
 */
export function selectSideRecallableQueuedMessage<T extends Readonly<Record<string, unknown>>>(
  messages: readonly T[] | null | undefined,
  opts: { readonly backend?: ConversationBackend; readonly remoteQueue?: boolean } = {},
): T | null {
  if (opts.backend === "claude" && opts.remoteQueue !== true) return null;
  return selectRecallableLastQueuedMessage(messages);
}

/**
 * 按 6072e9be6 恢复（LP-0120）：旧位置 scripts/quote-references.test.mjs:855；规范见 docs/product-standards/sessions/composer.md#多源内容引用。
 * 点击顶部引用栏「清空引用」仅清空顶部 quotes，绝不误删上传附件与正文行内短引用（inlineQuotes）。
 */
export function clearTopQuotesOnlyFromDraft<T extends { readonly quotes: readonly unknown[] }>(draft: T): T {
  return { ...draft, quotes: [] };
}

/**
 * 用户要求（2026-12-22）：优化侧边会话划词与右键未出现引用菜单的问题。
 * 复用 canAddQuoteToComposer 单源校验，仅在侧边面板当前可见、未只读、未缺失/重查、未过期/闲置释放且未被外部占用时启用引用菜单，
 * 避免后台隐藏标签残留全局选区监听或在不可写态弹出无效引用入口。
 */
export function resolveSideCanQuote(params: {
  readonly readOnly: boolean;
  readonly missing: boolean;
  readonly sideExpiredMode: "expired" | "idle_released" | null;
  readonly externalWriter: boolean;
  readonly threadId: string;
  readonly visible: boolean;
}): boolean {
  if (!params.visible) return false;
  return canAddQuoteToComposer({
    readOnly: params.readOnly,
    disabled: params.missing || Boolean(params.sideExpiredMode) || params.externalWriter,
    creating: false,
    threadId: params.threadId,
  });
}

/**
 * 用户要求（2026-12-22）：侧边会话划词浮动条与右键引用统一写入本侧边会话自身草稿与编辑器，绝不串扰主会话。
 * 复用 createQuoteCardFromMessage + applyComposerQuoteAction 保持短引用行内插值、长/带路径引用入顶部栏、去重与字符上限语义一致；
 * 展开紧凑态后同步 + requestAnimationFrame 补帧回焦侧边编辑框（对齐 LP-0476）。
 */
export function createSideQuoteMessageHandler(params: {
  readonly threadId: string;
  readonly readOnly: boolean;
  readonly canAdd: boolean;
  readonly getDraft: () => ComposerDraftPayload;
  readonly getEditorHandle: () => PromptEditorHandle | null;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly expandComposer?: () => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): (payload: MessageQuoteSelectionPayload) => void {
  return payload => {
    const draft = params.getDraft();
    const editorHandle = params.getEditorHandle();
    const liveSnapshot = editorHandle?.getSnapshot?.();
    const insertInline = editorHandle?.insertInlineQuote;
    const card = createQuoteCardFromMessage(payload.message, payload.selectedText, params.threadId || null, payload);
    applyComposerQuoteAction(card, {
      canAdd: params.canAdd,
      readOnly: params.readOnly,
      creating: false,
      selectedProjectId: null,
      selectedThreadId: params.threadId || null,
      existingTopQuotes: draft.quotes,
      existingInlineQuotes: liveSnapshot ? liveSnapshot.inlineQuotes : draft.inlineQuotes,
      updateDraft: params.updateDraft,
      insertInlineQuote: insertInline ? quote => insertInline(quote) : undefined,
      expandComposer: params.expandComposer,
      focusEditor: () => {
        editorHandle?.focus?.();
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            params.getEditorHandle()?.focus?.();
          });
        }
      },
      showNotice: (msg, isErr) => params.onNotice?.(msg, isErr),
    });
  };
}

export function maybeReturnSideDetachedToLiveTail(
  threadId: string,
  windowMode: string | undefined,
  sideController: { readonly returnToLiveTail: (threadId: string) => Promise<unknown> },
): void {
  if (threadId && windowMode === "detached") {
    void sideController.returnToLiveTail(threadId).catch(() => {});
  }
}

/**
 * 按 6072e9be6 恢复（LP-0027）：旧位置 assets/harness/features/conversation/compaction.js & scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:3193-3310。
 * 投影侧边会话压缩状态至 CompactionStatusBanner 统一输入，正常压缩态不弹横幅，未知/旧设备授权异常态展示侧边恢复横幅。
 */
export function projectSideCompactionState(
  compaction: Readonly<Record<string, unknown>> | null | undefined,
  currentDeviceId = "",
): {
  readonly compacting: boolean;
  readonly compactionState: CompactionStateSnapshot | null;
} {
  if (!compaction) return { compacting: false, compactionState: null };
  const rawState = compaction.state;
  const recordState: CompactionStateSnapshot["state"] =
    rawState === "pending" || rawState === "running" || rawState === "unknown" ? rawState : compaction.active === true ? "running" : "idle";
  if (recordState === "idle") return { compacting: false, compactionState: null };
  const deviceId = readNonEmptyString(compaction.deviceId) ?? null;
  const normalizedCurrentDevice = currentDeviceId.trim() || null;
  const deviceMismatch = compaction.deviceMismatch === true || Boolean(deviceId && normalizedCurrentDevice && deviceId !== normalizedCurrentDevice);
  return {
    compacting: true,
    compactionState: {
      state: recordState,
      receiptId: readNonEmptyString(compaction.receiptId) ?? null,
      acknowledged: compaction.acknowledged === true,
      nativeConfirmed: Boolean(compaction.turnId || compaction.itemId),
      deviceId,
      currentDeviceId: normalizedCurrentDevice,
      deviceMismatch,
      sendReason: readNonEmptyString(compaction.sendReason) ?? null,
      message: readNonEmptyString(compaction.message),
      invalid: compaction.invalid === true,
      recoveryUnavailable: compaction.recoveryUnavailable === true,
      receiptMissing: compaction.receiptMissing === true,
      receiptState: readNonEmptyString(compaction.receiptState) ?? null,
      recoveryState: readNonEmptyString(compaction.recoveryState) ?? null,
    },
  };
}

/**
 * 按 6072e9be6 恢复（LP-0027 / 2026-12-22 补齐触发入口）：为侧边会话提供独立上下文压缩触发、查回执、重新读取与人工解锁回调，
 * 仅作用于当前侧边会话，绝不误触主会话重绘。
 */
export function createSideCompactionHandlers(params: {
  readonly threadId: string;
  readonly compactionDisabled?: boolean;
  readonly sideController: {
    readonly triggerCompaction?: (threadId: string, choice?: { readonly reloadThread?: (id: string) => Promise<unknown> }) => Promise<unknown>;
    readonly checkCompactionReceipt: (threadId: string) => Promise<unknown>;
    readonly manuallyUnlockCompaction: (threadId: string, options?: { readonly onUnlocked?: () => void }) => Promise<boolean>;
  };
  readonly loadSideThread: (forceReload?: boolean) => Promise<unknown>;
  readonly touchThread: (threadId: string) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): {
  readonly onTriggerCompaction: () => void;
  readonly onCheckCompactionReceipt: () => void;
  readonly onReloadCompaction: () => void;
  readonly onManualUnlockCompaction: () => void;
} {
  const { threadId, compactionDisabled = false, sideController, loadSideThread, touchThread, onNotice } = params;
  return {
    onTriggerCompaction: () => {
      if (!threadId || compactionDisabled || typeof sideController.triggerCompaction !== "function") return;
      void sideController
        .triggerCompaction(threadId, {
          reloadThread: () => loadSideThread(true),
        })
        .catch(error => {
          onNotice?.(error instanceof Error ? error.message : "上下文压缩失败", true);
        });
    },
    onCheckCompactionReceipt: () => {
      if (!threadId) return;
      void sideController.checkCompactionReceipt(threadId);
    },
    onReloadCompaction: () => {
      if (!threadId) return;
      void loadSideThread(true);
    },
    onManualUnlockCompaction: () => {
      if (!threadId) return;
      void sideController.manuallyUnlockCompaction(threadId, {
        onUnlocked: () => {
          touchThread(threadId);
        },
      });
    },
  };
}

// 按 6072e9be6 恢复（LP-0024）：旧位置 assets/harness/features/conversation/events.js & 09-claude-codex-history-models.case.mjs:3470-3502
// 侧边面板与主会话共用可见跟随未读规则：仅在可见且处于跟随底部态（autoFollow !== false）时自动提交已读，滚离底部看历史必须保留未读蓝点。
export function shouldAutoMarkSidePaneRead(params: {
  readonly visible: boolean;
  readonly threadId: string;
  readonly hasUnread: boolean;
  readonly isRunning: boolean;
  readonly paneOnline: boolean;
  readonly missing: boolean;
  readonly autoFollow: boolean;
}): boolean {
  return Boolean(params.visible && params.threadId && params.hasUnread && !params.isRunning && params.paneOnline && !params.missing && params.autoFollow);
}

/** 独立读取与保存当前侧边草稿，绝不改写主会话草稿（LP-0023 / LP-0029）。 */
export function useSideSessionDraft(composer: ComposerController, threadId: string) {
  const [draft, setDraft] = useState<ComposerDraftPayload>(EMPTY_COMPOSER_DRAFT);
  const draftRef = useRef<ComposerDraftPayload>(EMPTY_COMPOSER_DRAFT);
  draftRef.current = draft;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const composerRef = useRef(composer);
  composerRef.current = composer;
  const draftDirtyRef = useRef(false);

  const flushDraftCore = useCallback(() => {
    const activeThreadId = threadIdRef.current;
    if (!activeThreadId || !draftDirtyRef.current) return;
    draftDirtyRef.current = false;
    void composerRef.current.saveDraft(activeThreadId, draftRef.current).catch(() => {});
  }, []);

  const draftSaverRef = useRef<ReturnType<typeof createDebouncedDraftSaver> | null>(null);
  if (!draftSaverRef.current) {
    draftSaverRef.current = createDebouncedDraftSaver({
      isDirty: () => draftDirtyRef.current,
      onFlush: flushDraftCore,
    });
  }

  const cancelPendingSave = useCallback(() => {
    draftSaverRef.current?.cancel({ resetComposing: true });
  }, []);

  const flushDraftNow = useCallback((options?: { readonly resetComposing?: boolean }) => {
    draftSaverRef.current?.flush(options);
  }, []);

  const setDraftComposing = useCallback((composing: boolean) => {
    draftSaverRef.current?.setComposing(composing);
  }, []);

  useEffect(() => {
    if (!threadId) return;
    let active = true;
    cancelPendingSave();
    draftDirtyRef.current = false;
    void composer
      .loadDraft(threadId)
      .then(loaded => {
        if (!active) return;
        const next = loaded ? { ...EMPTY_COMPOSER_DRAFT, ...loaded } : EMPTY_COMPOSER_DRAFT;
        draftRef.current = next;
        setDraft(next);
      })
      .catch(() => {});
    return () => {
      active = false;
      cancelPendingSave();
    };
  }, [cancelPendingSave, composer, threadId]);

  useEffect(() => {
    if (!threadId || !draftDirtyRef.current) return;
    draftSaverRef.current?.schedule();
  }, [draft, threadId]);

  const updateDraft = useCallback((updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => {
    draftDirtyRef.current = true;
    setDraft(prev => {
      const next = updater(prev);
      draftRef.current = next;
      return next;
    });
  }, []);

  const clearDraft = useCallback(() => {
    cancelPendingSave();
    draftDirtyRef.current = false;
    draftRef.current = EMPTY_COMPOSER_DRAFT;
    setDraft(EMPTY_COMPOSER_DRAFT);
  }, [cancelPendingSave]);

  return { draft, draftDirtyRef, updateDraft, clearDraft, flushDraftNow, setDraftComposing };
}

async function runSideSlideLoad(params: {
  readonly threadId: string;
  readonly force: boolean;
  readonly getAuthScope: () => string | undefined;
  readonly getSideSessionEphemeral: () => boolean | undefined;
  readonly sideController: {
    readonly reloadThread: (threadId: string, opts?: { readonly allowMissingCheck?: boolean }) => Promise<unknown>;
  };
  readonly preloadHandle: SessionSlidePreloadHandle;
}): Promise<void> {
  const { threadId, force, getAuthScope, getSideSessionEphemeral, sideController, preloadHandle } = params;
  if (!threadId) return;
  const liveSlice = workspaceStores.threadLive.getState().byThreadId[threadId];
  const hasTurns = Boolean(liveSlice?.turns && liveSlice.turns.length > 0);
  const seq = preloadHandle.beginLoad(threadId, { force, hasTurns });
  if (!seq) return;
  try {
    const result = await sideController.reloadThread(threadId);
    if (result && typeof result === "object" && (result as { readonly reason?: unknown }).reason === "session_store_syncing") {
      const syncRes = result as { readonly message?: string; readonly errorCode?: string };
      preloadHandle.markLoaded(seq, threadId, {
        missingState: INITIAL_SESSION_MISSING_STATE,
        errorMessage: syncRes.message || "会话记录正在后台同步",
        errorCode: syncRes.errorCode || SESSION_STORE_SYNCING_ERROR_CODE,
      });
    } else {
      preloadHandle.markLoaded(seq, threadId, { missingState: INITIAL_SESSION_MISSING_STATE });
    }
  } catch (err) {
    // 按 6072e9be6 恢复（LP-0085）：旧位置 assets/harness/features/conversation/session-reader.js:1860,1992
    // 侧边缺失判定统一对齐 isMissingThreadErrorForSession（支持 scope/ephemeral 与未加载 404）。
    const rawThread = workspaceStores.threadLive.getState().byThreadId[threadId]?.thread as Record<string, unknown> | undefined;
    const isEphemeral = rawThread?.ephemeral !== false && getSideSessionEphemeral() !== false;
    const effectiveThread = rawThread
      ? rawThread.ephemeral !== isEphemeral
        ? { ...rawThread, ephemeral: isEphemeral }
        : rawThread
      : { ephemeral: isEphemeral };
    const expectedScope = privateInputScope(coreSession) ?? (getAuthScope() || null);
    if (isMissingThreadErrorForSession(err, threadId, "side", effectiveThread, expectedScope)) {
      preloadHandle.markMissing(seq, threadId, err instanceof Error ? err.message : "", { markLoaded: true });
    } else {
      preloadHandle.markError(
        seq,
        threadId,
        err instanceof Error ? err.message : "读取侧边会话失败",
        isSessionStoreSyncingError(err) ? SESSION_STORE_SYNCING_ERROR_CODE : null,
      );
    }
  } finally {
    preloadHandle.finishLoad(seq);
  }
}

/**
 * 用户要求（阶段 1 返工 F10）：侧边会话滑开期外层预取 Hook。
 * - PC 右侧面板首次滑开期间（deferContentMount=true）即发起 reloadThread 读历史请求，
 *   结果写入共享 preloadHandle（滑动期间无订阅者，零组件重算），滑到位挂载正文后零二次请求、首帧直出历史；
 * - 完整保留 session_store_syncing、isMissingThreadErrorForSession 与 useMainFirstGateDeferred 语义。
 */
export function useSideSlideInitialPreload(params: {
  readonly threadId: string;
  readonly visible: boolean;
  readonly authScope?: string;
  readonly sideSessionEphemeral?: boolean;
  readonly sideController: {
    readonly reloadThread: (threadId: string, opts?: { readonly allowMissingCheck?: boolean }) => Promise<unknown>;
  };
  readonly preloadHandle: SessionSlidePreloadHandle;
}): (force?: boolean) => Promise<void> {
  const { threadId, visible, authScope, sideSessionEphemeral, sideController, preloadHandle } = params;
  const authScopeRef = useRef(authScope);
  const sideSessionEphemeralRef = useRef(sideSessionEphemeral);

  useLayoutEffect(() => {
    authScopeRef.current = authScope;
    sideSessionEphemeralRef.current = sideSessionEphemeral;
  }, [authScope, sideSessionEphemeral]);

  const loadSideThread = useCallback(
    (force = false) =>
      runSideSlideLoad({
        threadId,
        force,
        getAuthScope: () => authScopeRef.current,
        getSideSessionEphemeral: () => sideSessionEphemeralRef.current,
        sideController,
        preloadHandle,
      }),
    [preloadHandle, sideController, threadId],
  );

  const deferColdInitialLoad = useMainFirstGateDeferred(undefined);

  useEffect(() => {
    preloadHandle.syncThreadId(threadId);
    if (!visible || !threadId) return;
    const snap = preloadHandle.getSnapshot();
    if (snap.loadedThreadId === threadId || snap.inFlightThreadId === threadId) return;
    const hasTurns = Boolean(workspaceStores.threadLive.getState().byThreadId[threadId]?.turns?.length);
    if (!hasTurns && deferColdInitialLoad) return;
    void loadSideThread(false);
  }, [deferColdInitialLoad, loadSideThread, preloadHandle, threadId, visible]);

  return loadSideThread;
}

/** 侧边会话历史加载、缺失态与重新检查 Hook。 */
export function useSideThreadLoader(params: {
  readonly threadId: string;
  readonly visible: boolean;
  readonly hasTurns: boolean;
  readonly isEphemeral?: boolean;
  readonly rawThread?: Readonly<Record<string, unknown>>;
  readonly authScope?: string;
  readonly paneOnlineRef: MutableRefObject<boolean>;
  readonly sideController: {
    readonly reloadThread: (threadId: string, opts?: { readonly allowMissingCheck?: boolean }) => Promise<unknown>;
  };
  readonly preloadHandle?: SessionSlidePreloadHandle;
  readonly loadSideThread?: (force?: boolean) => Promise<void>;
}) {
  const { threadId, visible, isEphemeral, authScope, paneOnlineRef, sideController } = params;
  const [fallbackHandle] = useState(createSessionSlidePreloadHandle);
  const preloadHandle = params.preloadHandle ?? fallbackHandle;
  const fallbackLoadSideThread = useSideSlideInitialPreload({
    threadId,
    visible: params.loadSideThread ? false : visible,
    authScope,
    sideSessionEphemeral: isEphemeral,
    sideController,
    preloadHandle,
  });
  const loadSideThread = params.loadSideThread ?? fallbackLoadSideThread;
  const { loading, errorMessage, errorCode, missingState } = useSessionSlidePreloadSnapshot(preloadHandle);

  const handleRecheckMissing = useCallback(async () => {
    if (!threadId) return;
    await executeMissingThreadRecheck({
      checking: missingState.checking,
      paneOnline: paneOnlineRef.current,
      currentReason: missingState.reason,
      reloadThread: async () => {
        // 按 6072e9be6 恢复（LP-0085）：旧位置 assets/harness/features/conversation/conversation-pane.js:1352
        // 缺失态点击「重新检查」透传 allowMissingCheck: true，串行先查 /api/read/thread 防 500 破坏占位。
        await sideController.reloadThread(threadId, { allowMissingCheck: true });
        preloadHandle.markPolledLoaded(threadId);
      },
      onStateChange: next => preloadHandle.setMissingState(threadId, next),
    });
  }, [missingState.checking, missingState.reason, paneOnlineRef, preloadHandle, sideController, threadId]);

  return { loading, errorMessage, errorCode, missingState, loadSideThread, handleRecheckMissing };
}

/** 派生侧边会话所属后端、实例、模型/思考深度同步、只读与过期/闲置退订元数据 Hook。 */
export function useSideSessionMeta(params: {
  readonly threadId: string;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly sideSessionData: ReaderSideSessionData | null | undefined;
  readonly authState: AuthControllerState;
  readonly transportConnected: boolean;
  readonly fallbackBackend: ConversationBackend;
  readonly fallbackInstanceId: string;
  readonly fallbackInstanceLabel: string;
  readonly fallbackModelId: string;
  readonly fallbackReasoningEffort: string;
}) {
  const {
    threadId,
    rawThread,
    sideSessionData,
    authState,
    transportConnected,
    fallbackBackend,
    fallbackInstanceId,
    fallbackInstanceLabel,
    fallbackModelId,
    fallbackReasoningEffort,
  } = params;
  const [selectedModelId, setSelectedModelId] = useState(fallbackModelId);
  const [reasoningEffort, setReasoningEffort] = useState(fallbackReasoningEffort);

  const backend = useMemo<ConversationBackend>(() => {
    const rawKind = readNonEmptyString(rawThread?.backend) ?? readNonEmptyString(rawThread?.sessionType);
    return rawKind ? inferConversationBackend(rawKind, threadId) : fallbackBackend;
  }, [fallbackBackend, rawThread?.backend, rawThread?.sessionType, threadId]);

  const instanceId = readNonEmptyString(rawThread?.instanceId) ?? fallbackInstanceId;
  const instanceDisplayName = readNonEmptyString(rawThread?.instanceName) ?? fallbackInstanceLabel;
  const threadModelId = readNonEmptyString(rawThread?.model) ?? null;
  const threadEffort = readNonEmptyString(rawThread?.reasoningEffort) ?? null;

  useEffect(() => {
    if (threadModelId) setSelectedModelId(threadModelId);
  }, [threadModelId]);

  useEffect(() => {
    if (threadEffort) setReasoningEffort(threadEffort);
  }, [threadEffort]);

  // 按 6072e9be6 恢复（LP-0028）：侧边面板按自身所属后端独立判活，主面板 Codex 离线但传输与 AGY 在线时不连坐。
  const paneOnline = useMemo(
    () => resolveBackendConnected(rawThread ?? { id: threadId, backend }, { transportConnected, session: authState.sessionSnapshot }),
    [authState.sessionSnapshot, backend, rawThread, threadId, transportConnected],
  );

  const isEphemeral = rawThread?.ephemeral !== false && sideSessionData?.ephemeral !== false;
  const isIdleReleased = isEphemeral && rawThread?.sideIdleReleased === true;
  const isExpired = isEphemeral && (rawThread?.sideThreadExpired === true || isIdleReleased);
  const isClosed = rawThread?.sideThreadClosed === true;
  const sideExpiredMode: "expired" | "idle_released" | null = isIdleReleased ? "idle_released" : isExpired ? "expired" : null;
  const isReadOnly = authState.readOnly || rawThread?.readOnly === true || isExpired || isClosed;
  const hasUnread = rawThread?.hasUnreadTurn === true;
  const threadCwd = readNonEmptyString(rawThread?.cwd);

  return {
    backend,
    instanceId,
    instanceDisplayName,
    selectedModelId,
    setSelectedModelId,
    reasoningEffort,
    setReasoningEffort,
    paneOnline,
    isEphemeral,
    isClosed,
    sideExpiredMode,
    isReadOnly,
    hasUnread,
    threadCwd,
  };
}

/**
 * 判断 PC 右侧侧边会话面板首次显式打开时是否允许自动聚焦编辑区：
 * 可见且可写、不存在待处理审批/问答紧凑态时自动聚焦；存在审批/问答紧凑态时不抢焦。
 */
export function shouldAutoFocusSidePane(params: { readonly visible: boolean; readonly isReadOnly: boolean; readonly hasActiveDock?: boolean }): boolean {
  return Boolean(params.visible && !params.isReadOnly && !params.hasActiveDock);
}

/**
 * 手机整页关联侧边会话（openSideTab -> openMobilePage）打开与聚焦协调：
 * 用户要求手机版（手机网页、PWA、Android App）打开或新建进入侧边会话时焦点不要在编辑区里面
 * （传入 focus: false 阻断切会话草稿末尾聚焦、移除末尾 focus()，并在共用主面板编辑区原持有焦点时主动 blur）；
 * 仅 Elves 桌面客户端缩窄窗口（<= 760px）保留进入整页侧边后的聚焦行为。
 */
export async function openSideFullPageWithFocusPolicy(params: {
  readonly isDesktopClient?: boolean;
  readonly enterPromise?: Promise<void> | null;
  readonly editorHandle?: Pick<PromptEditorHandle, "focus" | "blur"> | null;
  readonly cancelPendingEndFocus?: () => void;
  readonly switchToSideThread: (options: { readonly focus: boolean }) => Promise<void>;
  readonly isStillSelectedTarget: () => boolean;
  readonly doc?: Parameters<typeof blurPromptEditorIfFocused>[1] extends { readonly doc?: infer D } ? D : never;
}): Promise<void> {
  const allowFocus = params.isDesktopClient === true;
  if (!allowFocus) {
    params.cancelPendingEndFocus?.();
    blurPromptEditorIfFocused(params.editorHandle, { doc: params.doc });
  }
  await params.switchToSideThread({ focus: allowFocus });
  if (!allowFocus) {
    params.cancelPendingEndFocus?.();
    blurPromptEditorIfFocused(params.editorHandle, { doc: params.doc });
    if (params.enterPromise) {
      void params.enterPromise.then(() => {
        if (params.isStillSelectedTarget()) {
          params.cancelPendingEndFocus?.();
          blurPromptEditorIfFocused(params.editorHandle, { doc: params.doc });
        }
      });
    }
    return;
  }
  if (params.enterPromise) {
    void params.enterPromise.then(() => {
      if (params.isStillSelectedTarget()) {
        params.editorHandle?.focus?.();
      }
    });
  } else {
    params.editorHandle?.focus?.();
  }
}

/** PC 右侧侧边会话首次显式打开自动聚焦 Hook（需在审批/问答投影完成后调用以精确识别 hasActiveDock）。 */
export function useSidePaneInitialFocus(params: {
  readonly visible: boolean;
  readonly isReadOnly: boolean;
  readonly hasActiveDock?: boolean;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}): void {
  const { visible, isReadOnly, hasActiveDock = false, editorHandleRef } = params;
  const initialFocusDoneRef = useRef(false);

  // 按 6072e9be6 恢复（LP-0029 C2-1454）：首次显式打开可写侧边标签且无待处理审批/问答时触发聚焦；后续切回保活标签不乱抢焦点。
  useEffect(() => {
    if (!visible || isReadOnly || initialFocusDoneRef.current) return;
    initialFocusDoneRef.current = true;
    if (!shouldAutoFocusSidePane({ visible, isReadOnly, hasActiveDock })) return;
    editorHandleRef.current?.focus?.();
  }, [editorHandleRef, hasActiveDock, isReadOnly, visible]);
}

/** 侧边会话首次聚焦与多面板在线租约同步 Hook。 */
export function useSidePanePresenceAndFocus(params: {
  readonly paneId: string;
  readonly threadId: string;
  readonly visible: boolean;
  readonly isReadOnly: boolean;
  readonly skipInitialFocus?: boolean;
  readonly missing: boolean;
  readonly paneOnline: boolean;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly authScope?: string;
  readonly sideIdleRelease: unknown;
  readonly sidePresence: SidePresenceManager;
  readonly visibleRef: MutableRefObject<boolean>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}) {
  const {
    paneId,
    threadId,
    visible,
    isReadOnly,
    skipInitialFocus = false,
    missing,
    paneOnline,
    rawThread,
    authScope,
    sideIdleRelease,
    sidePresence,
    visibleRef,
    editorHandleRef,
  } = params;
  const initialFocusDoneRef = useRef(false);

  // 按 6072e9be6 恢复（LP-0029 C2-1454）：首次显式打开可写侧边标签时触发输入区聚焦；
  // SideSessionView 传入 skipInitialFocus 改由 useSidePaneInitialFocus 在审批/问答投影就绪后判定。
  useEffect(() => {
    if (skipInitialFocus || !visible || isReadOnly || initialFocusDoneRef.current) return;
    initialFocusDoneRef.current = true;
    editorHandleRef.current?.focus?.();
  }, [editorHandleRef, isReadOnly, skipInitialFocus, visible]);

  // 按 6072e9be6 恢复（LP-0028 / LP-0684）：多面板侧边在线租约管理，按 ownerId 独立 30s 续租并在隐藏/离页/断线/卸载时释放。
  useEffect(() => {
    if (!threadId) return;
    if (missing) {
      sidePresence.releasePaneSidePresence(paneId);
      return;
    }
    sidePresence.syncPaneSidePresence(paneId, {
      threadId,
      getThread: () => (workspaceStores.threadLive.getState().byThreadId[threadId]?.thread as Record<string, unknown> | undefined) ?? null,
      isVisible: () => visibleRef.current,
    });
  }, [authScope, sideIdleRelease, missing, paneId, paneOnline, rawThread, sidePresence, threadId, visible, visibleRef]);

  useEffect(() => () => sidePresence.releasePaneSidePresence(paneId), [paneId, sidePresence]);
}

/** 查找侧边会话延迟加载的工具输出目标（主项或活动步骤）。 */
export function findSideHydrateToolTarget(items: ConversationPaneProps["items"], itemId: string): { readonly blobId: string; readonly turnId?: string } | null {
  const direct = items.find(it => it.id === itemId);
  if (direct?.toolCall?.deferredBlobId) {
    return { blobId: direct.toolCall.deferredBlobId, turnId: direct.turnId ?? undefined };
  }
  for (const it of items) {
    const stepFromList = it.activitySteps?.find(s => s.id === itemId && s.deferredBlobId);
    const entryMatch = it.activityEntries?.find(e => e.kind === "step" && e.step.id === itemId && e.step.deferredBlobId);
    const blobId = stepFromList?.deferredBlobId ?? (entryMatch?.kind === "step" ? entryMatch.step.deferredBlobId : undefined);
    if (blobId) {
      return { blobId, turnId: it.turnId ?? undefined };
    }
  }
  return null;
}

/** 构造侧边会话草稿编辑、跨后端统一预热与文件打开回调集合（含 2A 持久侧边定时时间设置与 4A Claude 目标模式附件前置拦截）。 */
export function createSideDraftAndFileHandlers(params: {
  readonly backend?: ConversationBackend;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly warm?: {
    readonly composer: ComposerController;
    readonly threadId: string;
    readonly instanceId?: string;
    readonly capabilities?: AuthControllerState["capabilities"];
  };
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onOpenFile?: ReaderSessionSlotContext["onOpenFile"];
}): Pick<
  ConversationPaneProps,
  | "onComposerTextChange"
  | "onEditorSnapshotSync"
  | "onRemoveFileMention"
  | "onRemoveSkill"
  | "onRemoveInlineQuote"
  | "onRemoveQuote"
  | "onRemoveAttachment"
  | "onAddAttachments"
  | "onSetScheduledAt"
  | "onClearScheduledAt"
  | "onClearCompactMode"
  | "onOpenSkillFile"
  | "onOpenFileMention"
  | "onOpenFileLink"
> {
  const { backend = "codex", updateDraft, warm, onNotice, onOpenFile } = params;
  // 跨后端统一预热（用户要求 2026-12-24）：侧边会话与主会话共用同一 composer.warmSessionOnInput 入口。
  const triggerSideWarm = (text: string) => {
    warm?.composer.warmSessionOnInput({
      threadId: warm.threadId,
      backend,
      instanceId: warm.instanceId,
      text,
      creating: false,
      capabilities: warm.capabilities,
    });
  };
  return {
    onComposerTextChange: text => {
      updateDraft(p => ({ ...p, text }));
      triggerSideWarm(text);
    },
    onEditorSnapshotSync: snapshot => {
      let blockedGoal = false;
      updateDraft(p => {
        blockedGoal = snapshot.hasGoal && shouldBlockClaudeGoalToggleWithAttachments(backend, p.goalMode === true, p.attachments);
        return {
          ...p,
          text: snapshot.text,
          skills: snapshot.skills,
          fileMentions: snapshot.fileMentions,
          inlineQuotes: snapshot.inlineQuotes,
          goalMode: blockedGoal ? false : snapshot.hasGoal,
          scheduledAtMs: snapshot.scheduledAtMs,
          compactMode: Boolean(snapshot.scheduledAtMs && snapshot.hasCompact),
        };
      });
      if (blockedGoal) onNotice?.(CLAUDE_GOAL_ATTACHMENTS_UNSUPPORTED_NOTICE, true);
      triggerSideWarm(snapshot.text);
    },
    onRemoveFileMention: filePath => updateDraft(p => ({ ...p, fileMentions: p.fileMentions.filter(i => i.path !== filePath) })),
    onRemoveSkill: skill => updateDraft(p => ({ ...p, skills: p.skills.filter(i => i.name !== skill.name || i.path !== skill.path) })),
    onRemoveInlineQuote: id => updateDraft(p => ({ ...p, inlineQuotes: p.inlineQuotes.filter(i => i.id !== id) })),
    onRemoveQuote: id => updateDraft(p => ({ ...p, quotes: p.quotes.filter(i => i.id !== id) })),
    onRemoveAttachment: id => updateDraft(p => ({ ...p, attachments: p.attachments.filter(i => i.id !== id) })),
    onAddAttachments: (next, noticeMsg) => {
      let blocked = false;
      updateDraft(p => {
        if (shouldBlockClaudeGoalAddingAttachments(backend, p.goalMode === true, next)) {
          blocked = true;
          return p;
        }
        return { ...p, attachments: [...p.attachments, ...next] };
      });
      if (blocked) {
        onNotice?.(CLAUDE_GOAL_ADD_ATTACHMENTS_UNSUPPORTED_NOTICE, true);
      } else if (noticeMsg) {
        onNotice?.(noticeMsg);
      }
    },
    onSetScheduledAt: scheduledAtMs => updateDraft(p => applyScheduledPromptSpacing(p, scheduledAtMs).draft),
    onClearScheduledAt: () => updateDraft(p => ({ ...p, scheduledAtMs: null, compactMode: false })),
    onClearCompactMode: () => updateDraft(p => ({ ...p, compactMode: false })),
    onOpenSkillFile: onOpenFile ? path => onOpenFile(path) : undefined,
    onOpenFileMention: onOpenFile
      ? (filePath, opts) => {
          // 按 6072e9be6 恢复（LP-0787）：跨项目 @file 芯片须透传 opts.projectId，避免外层退回侧边 sourceThreadId。
          if (!opts?.isDir) onOpenFile(filePath, null, opts?.projectId);
        }
      : undefined,
    onOpenFileLink: onOpenFile ? (filePath, line, opts) => onOpenFile(filePath, line, opts?.projectId ?? undefined) : undefined,
  };
}

/** 按 6072e9be6 恢复（LP-0645）：旧位置 assets/harness/features/queue/queue.js:975-979；侧边队列写操作统一捕获 409 与网络异常并经 onNotice 提示。 */
export function notifySideQueueOutcome(
  promise: Promise<{ readonly status?: string; readonly error?: string }>,
  onNotice?: (message: string, isError?: boolean) => void,
  onCompleted?: () => void,
): void {
  void promise.then(
    outcome => {
      if (outcome?.status === "completed") onCompleted?.();
      else if (outcome?.status === "failed" && outcome.error) onNotice?.(outcome.error, true);
    },
    err => {
      onNotice?.(err instanceof Error && err.message ? err.message : "队列操作失败", true);
    },
  );
}

export {
  buildSidePromptOptContext,
  useSideAuxiliaryControllers,
  useSideCombinedPendingReceipts,
  useSideCompactionControls,
  useSideFailedRecoveries,
  useSidePromptOptimization,
  useSideSessionMetrics,
  useSideSendingState,
  useSideSubmittedDraftClear,
} from "./SideSessionViewHooks";
