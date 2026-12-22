import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { selectRecallableLastQueuedMessage } from "../conversation/queuedWithdrawModel";
import { resolveThreadCompactionControlState } from "../conversation/compactionControl";
import type { CompactionStateSnapshot } from "../conversation/transcriptFeaturesModel";
import type { ApprovalController } from "../runtime/approvalController";
import type { AuthControllerState } from "../runtime/authController";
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
import { type SidePresenceManager, buildSideSessionMetricsInput } from "../runtime/sidePresenceManager";
import {
  applyComposerQuoteAction,
  createSessionMetricsController,
  formatPromptOptimizationAppliedNotice,
  formatPromptOptimizationFailureNotice,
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
import type { ReaderSideSessionData } from "./readerStore";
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
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly onCopyText?: (value: string) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onSyncSideState?: (threadId: string, patch: Partial<ReaderSideSessionData>, source?: "pane" | "related" | "event", scopeKey?: string) => void;
  readonly onRegisterSidePane?: (threadId: string, handle: SidePaneRuntimeHandle) => () => void;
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
  readonly tabTitle: string;
  readonly paneOnline: boolean;
  readonly missing: boolean;
  readonly externalWriter: boolean;
  readonly composerReady?: boolean;
}): { readonly signature: string; readonly patch: Partial<ReaderSideSessionData> } {
  const { threadId, rawThread, tabTitle, paneOnline, missing, externalWriter, composerReady = false } = params;
  const effectiveThread: Record<string, unknown> = missing ? stripMissingSideLiveFields(rawThread) : { ...(rawThread ?? {}), externalWriter };
  if (!missing && effectiveThread.hasUnreadTurn === true && (effectiveThread.displayStatus as { readonly state?: unknown } | null)?.state === "idle") {
    delete effectiveThread.displayStatus;
  }
  const rawStatus = effectiveThread.status as string | { readonly status?: string | { readonly type?: string }; readonly type?: string } | undefined;
  const nestedStatus = typeof rawStatus === "object" && rawStatus !== null ? (rawStatus.status ?? rawStatus) : rawStatus;
  const statusType = typeof nestedStatus === "string" ? nestedStatus : typeof nestedStatus === "object" && nestedStatus !== null ? nestedStatus.type : "";
  const attention = sessionAttentionState(effectiveThread);
  // 用户确认侧边完整同步审批、回复、后台任务等展示状态，不借正文未读表达待处理请求。（LP-0552 按 6072e9be6 恢复）
  const displayStatus = sessionStatusPresentation(effectiveThread);
  const unread = !missing && (typeof effectiveThread.hasUnreadTurn === "boolean" ? effectiveThread.hasUnreadTurn : attention === "unread");
  const title = readNonEmptyString(rawThread?.title) ?? tabTitle;
  const closed = rawThread?.sideThreadClosed === true;
  // 用户要求侧边标签显示真实执行状态：沿用原生状态及等待判断，不把发送中、排队或待确认占位当成执行中。（LP-0552 按 6072e9be6 恢复）
  const running = paneOnline && !closed && !missing && ["active", "inProgress", "running"].includes(String(statusType ?? "")) && attention !== "waiting";
  const scheduledRev = rawThread?.scheduledMessageRevision;
  const scheduled =
    !missing && typeof scheduledRev === "number" && Number.isSafeInteger(scheduledRev)
      ? {
          scheduledMessageSummary: rawThread?.scheduledMessageSummary as ReaderSideSessionData["scheduledMessageSummary"],
          scheduledMessageRevision: scheduledRev,
        }
      : {};
  // 用户要求命名和确认关闭同步外层标签；这些变化即使没有伴随运行/未读变化，也不能被去重丢弃。（LP-0552 按 6072e9be6 恢复）
  const signature = JSON.stringify([threadId, running, unread, displayStatus, scheduled, composerReady, title, closed, externalWriter]);
  return {
    signature,
    patch: {
      threadId,
      title,
      running,
      unread,
      hasUnreadTurn: unread,
      displayStatus,
      externalWriter,
      ...scheduled,
      ...(closed ? { closed: true } : {}),
    },
  };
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
 * 按 6072e9be6 恢复（LP-0120）：旧位置 scripts/quote-references.test.mjs:855 & docs/product-standards/core/product-behavior.md:842。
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
  const draftDirtyRef = useRef(false);

  useEffect(() => {
    if (!threadId) return;
    let active = true;
    draftDirtyRef.current = false;
    void composer
      .loadDraft(threadId)
      .then(loaded => {
        if (active) setDraft(loaded ? { ...EMPTY_COMPOSER_DRAFT, ...loaded } : EMPTY_COMPOSER_DRAFT);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [composer, threadId]);

  useEffect(() => {
    if (!threadId || !draftDirtyRef.current) return;
    const timer = setTimeout(() => {
      draftDirtyRef.current = false;
      void composer.saveDraft(threadId, draft).catch(() => {});
    }, 300);
    return () => clearTimeout(timer);
  }, [composer, draft, threadId]);

  const updateDraft = useCallback((updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => {
    draftDirtyRef.current = true;
    setDraft(prev => updater(prev));
  }, []);

  const clearDraft = useCallback(() => {
    draftDirtyRef.current = false;
    setDraft(EMPTY_COMPOSER_DRAFT);
  }, []);

  return { draft, updateDraft, clearDraft };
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
}) {
  const { threadId, visible, hasTurns, isEphemeral, rawThread, authScope, paneOnlineRef, sideController } = params;
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [missingState, setMissingState] = useState<MissingThreadState>(INITIAL_MISSING_STATE);
  const loadedThreadRef = useRef("");
  const rawThreadRef = useRef(rawThread);
  rawThreadRef.current = rawThread;
  const isEphemeralRef = useRef(isEphemeral);
  isEphemeralRef.current = isEphemeral;
  const authScopeRef = useRef(authScope);
  authScopeRef.current = authScope;

  useEffect(() => {
    setMissingState(INITIAL_MISSING_STATE);
    setErrorMessage(null);
    setErrorCode(null);
  }, [threadId]);

  const loadSideThread = useCallback(
    async (force = false) => {
      if (!threadId) return;
      if (!force && loadedThreadRef.current === threadId && hasTurns) return;
      setLoading(true);
      setErrorMessage(null);
      setErrorCode(null);
      try {
        const result = await sideController.reloadThread(threadId);
        loadedThreadRef.current = threadId;
        if (result && typeof result === "object" && (result as { readonly reason?: unknown }).reason === "session_store_syncing") {
          const syncRes = result as { readonly message?: string; readonly errorCode?: string };
          setMissingState(INITIAL_MISSING_STATE);
          setErrorMessage(syncRes.message || "会话记录正在后台同步");
          setErrorCode(syncRes.errorCode || SESSION_STORE_SYNCING_ERROR_CODE);
        } else {
          setMissingState(INITIAL_MISSING_STATE);
        }
      } catch (err) {
        // 按 6072e9be6 恢复（LP-0085）：旧位置 assets/harness/features/conversation/session-reader.js:1860,1992
        // 侧边缺失判定统一对齐 isMissingThreadErrorForSession（支持 scope/ephemeral 与未加载 404）。
        const effectiveThread = rawThreadRef.current
          ? typeof isEphemeralRef.current === "boolean" && rawThreadRef.current.ephemeral !== isEphemeralRef.current
            ? { ...rawThreadRef.current, ephemeral: isEphemeralRef.current }
            : rawThreadRef.current
          : typeof isEphemeralRef.current === "boolean"
            ? { ephemeral: isEphemeralRef.current }
            : null;
        const expectedScope = privateInputScope(coreSession) ?? (authScopeRef.current || null);
        if (isMissingThreadErrorForSession(err, threadId, "side", effectiveThread, expectedScope)) {
          loadedThreadRef.current = threadId;
          setMissingState({
            missing: true,
            checking: false,
            reason: err instanceof Error ? err.message : "",
          });
        } else {
          setErrorMessage(err instanceof Error ? err.message : "读取侧边会话失败");
          setErrorCode(isSessionStoreSyncingError(err) ? SESSION_STORE_SYNCING_ERROR_CODE : null);
        }
      } finally {
        setLoading(false);
      }
    },
    [hasTurns, sideController, threadId],
  );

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
        loadedThreadRef.current = threadId;
      },
      onStateChange: setMissingState,
    });
  }, [missingState.checking, missingState.reason, paneOnlineRef, sideController, threadId]);

  useEffect(() => {
    if (!visible || !threadId || loadedThreadRef.current === threadId) return;
    void loadSideThread(false);
  }, [loadSideThread, threadId, visible]);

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

/** 侧边会话首次聚焦与多面板在线租约同步 Hook。 */
export function useSidePanePresenceAndFocus(params: {
  readonly paneId: string;
  readonly threadId: string;
  readonly visible: boolean;
  readonly isReadOnly: boolean;
  readonly missing: boolean;
  readonly paneOnline: boolean;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly authScope?: string;
  readonly sideIdleRelease: unknown;
  readonly sidePresence: SidePresenceManager;
  readonly visibleRef: MutableRefObject<boolean>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}) {
  const { paneId, threadId, visible, isReadOnly, missing, paneOnline, rawThread, authScope, sideIdleRelease, sidePresence, visibleRef, editorHandleRef } =
    params;
  const initialFocusDoneRef = useRef(false);

  // 按 6072e9be6 恢复（LP-0029 C2-1454）：首次显式打开可写侧边标签时触发输入区聚焦；后续切回保活标签不乱抢焦点。
  useEffect(() => {
    if (!visible || isReadOnly || initialFocusDoneRef.current) return;
    initialFocusDoneRef.current = true;
    editorHandleRef.current?.focus?.();
  }, [editorHandleRef, isReadOnly, visible]);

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

/** 构造侧边会话草稿编辑与文件打开回调集合。 */
export function createSideDraftAndFileHandlers(params: {
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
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
  | "onOpenSkillFile"
  | "onOpenFileMention"
  | "onOpenFileLink"
> {
  const { updateDraft, onNotice, onOpenFile } = params;
  return {
    onComposerTextChange: text => updateDraft(p => ({ ...p, text })),
    onEditorSnapshotSync: snapshot =>
      updateDraft(p => ({
        ...p,
        text: snapshot.text,
        skills: snapshot.skills,
        fileMentions: snapshot.fileMentions,
        inlineQuotes: snapshot.inlineQuotes,
        goalMode: snapshot.hasGoal,
        scheduledAtMs: snapshot.scheduledAtMs,
      })),
    onRemoveFileMention: filePath => updateDraft(p => ({ ...p, fileMentions: p.fileMentions.filter(i => i.path !== filePath) })),
    onRemoveSkill: skill => updateDraft(p => ({ ...p, skills: p.skills.filter(i => i.name !== skill.name || i.path !== skill.path) })),
    onRemoveInlineQuote: id => updateDraft(p => ({ ...p, inlineQuotes: p.inlineQuotes.filter(i => i.id !== id) })),
    onRemoveQuote: id => updateDraft(p => ({ ...p, quotes: p.quotes.filter(i => i.id !== id) })),
    onRemoveAttachment: id => updateDraft(p => ({ ...p, attachments: p.attachments.filter(i => i.id !== id) })),
    onAddAttachments: (next, noticeMsg) => {
      updateDraft(p => ({ ...p, attachments: [...p.attachments, ...next] }));
      if (noticeMsg) onNotice?.(noticeMsg);
    },
    onOpenSkillFile: onOpenFile ? path => onOpenFile(path) : undefined,
    onOpenFileMention: onOpenFile
      ? (filePath, opts) => {
          // 按 6072e9be6 恢复（LP-0787）：跨项目 @file 芯片须透传 opts.projectId，避免外层退回侧边 sourceThreadId。
          if (!opts?.isDir) onOpenFile(filePath, null, opts?.projectId);
        }
      : undefined,
    onOpenFileLink: onOpenFile ? (filePath, line) => onOpenFile(filePath, line) : undefined,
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

/** 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/session-composer.js:159 & session-send-controller.js:589-1091；侧边会话独立提示词优化与零抢焦守卫。 */
export function useSidePromptOptimization(ctx: PanePromptOptimizationContext) {
  const [view, setView] = useState<PromptOptimizationRunnerViewState>({ status: "idle", canUndo: false });
  const ctxRef = useRef<PanePromptOptimizationContext>(ctx);
  ctxRef.current = { ...ctx, onViewChange: setView };
  const runnerRef = useRef<ReturnType<typeof createPanePromptOptimizationRunner> | null>(null);
  if (!runnerRef.current) runnerRef.current = createPanePromptOptimizationRunner(() => ctxRef.current);

  useEffect(() => {
    runnerRef.current?.syncView();
  }, [ctx.ownerScope, ctx.supported, ctx.draftKey, ctx.readOnly, ctx.blocked, ctx.visible, ctx.draft]);

  useEffect(
    () => () => {
      runnerRef.current?.dispose();
      runnerRef.current = null;
    },
    [],
  );

  const promptOptimization = useMemo(
    () => buildPanePromptOptimizationViewProps(ctx, view),
    [ctx.isAndroidContainer, ctx.readOnly, ctx.settingsSupported, ctx.showNotice, ctx.supported, view],
  );
  const onTriggerPromptOptimization = useCallback(() => void runnerRef.current?.triggerWithValidation(), []);
  const onCancelPromptOptimization = useCallback(() => runnerRef.current?.cancel(), []);
  const onUndoPromptOptimization = useCallback(() => runnerRef.current?.undo(), []);
  return { promptOptimization, onTriggerPromptOptimization, onCancelPromptOptimization, onUndoPromptOptimization };
}

/** 按 6072e9be6 恢复（LP-0522）：侧边会话加载、恢复（非空草稿弹「覆盖当前草稿」确认）与忽略失败输入恢复记录。 */
export function useSideFailedRecoveries(params: {
  readonly composer: ComposerController;
  readonly threadId: string;
  readonly authScope: string;
  readonly readOnly: boolean;
  readonly sending: boolean;
  readonly busy: boolean;
  readonly hasPending: boolean;
  readonly currentDraft: ComposerDraftPayload;
  readonly onApplyDraft: (next: ComposerDraftPayload) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): readonly PendingReceiptItem[] {
  const { composer, threadId, authScope, readOnly, sending, busy, hasPending, currentDraft, onApplyDraft, onNotice } = params;
  const [records, setRecords] = useState<readonly ExtendedFailedInputRecoveryRecord[]>([]);
  const [restoringIds, setRestoringIds] = useState<ReadonlySet<string>>(() => new Set());
  const draftRef = useRef(currentDraft);
  draftRef.current = currentDraft;

  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (!threadId || typeof composer?.listFailedRecoveries !== "function") {
        if (active) setRecords([]);
        return;
      }
      void composer
        .listFailedRecoveries(threadId)
        .then(list => {
          if (active) setRecords(list);
        })
        .catch(() => {
          if (active) setRecords([]);
        });
    };
    refresh();
    const unsub = composer.subscribeFailedRecoveries?.(refresh);
    return () => {
      active = false;
      unsub?.();
    };
  }, [authScope, composer, threadId]);

  const handleRestore = useCallback(
    async (rec: ExtendedFailedInputRecoveryRecord) => {
      if (restoringIds.has(rec.id)) return;
      setRestoringIds(prev => new Set(prev).add(rec.id));
      try {
        const outcome = await composer.restoreFailedRecoveryToDraft({
          record: rec,
          currentDraft: draftRef.current,
          allowCreating: false,
          onApplyDraft,
          onError: msg => onNotice?.(msg, true),
        });
        if (outcome.status === "restored" && !rec.sessionRecovery) {
          setRecords(prev => prev.filter(item => item.id !== rec.id));
        }
      } finally {
        setRestoringIds(prev => {
          if (!prev.has(rec.id)) return prev;
          const next = new Set(prev);
          next.delete(rec.id);
          return next;
        });
      }
    },
    [composer, onApplyDraft, onNotice, restoringIds],
  );

  const handleDismiss = useCallback(
    async (rec: ExtendedFailedInputRecoveryRecord) => {
      await composer.removeFailedRecovery(rec.id);
      setRecords(prev => prev.filter(item => item.id !== rec.id));
    },
    [composer],
  );

  const isEmpty = isComposerDraftEmpty(currentDraft);
  return useMemo<readonly PendingReceiptItem[]>(() => {
    if (records.length === 0) return [];
    return records.map(rec => {
      const restoring = restoringIds.has(rec.id);
      const restoreAllowed = canRestoreFailedRecovery({
        allowCreating: false,
        isComposerEmpty: isEmpty,
        readOnly,
        sending,
        stopping: false,
        busy,
        hasPending,
        editing: false,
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
          isComposerEmpty: isEmpty,
          allowCreating: false,
          restoreDisabled: !restoreAllowed,
          restoring,
          onRestore: () => void handleRestore(rec),
          onDismiss: () => void handleDismiss(rec),
        },
      };
    });
  }, [busy, handleDismiss, handleRestore, hasPending, isEmpty, readOnly, records, restoringIds, sending]);
}

type SideThreadSliceLike = ReturnType<typeof workspaceStores.threadLive.getState>["byThreadId"][string] | undefined;
type SideReceiptOwnerLike = ReturnType<typeof workspaceStores.receipt.getState>["owners"][string] | undefined;
type SideSessionMetaLike = ReturnType<typeof useSideSessionMeta>;

/** 按 6072e9be6 恢复（LP-0025）：侧边面板独立的 Token 统计控制器，页面或面板隐藏时立即中止读取并清空定时器。 */
export function useSideSessionMetrics(params: {
  readonly props: SideSessionViewProps;
  readonly meta: SideSessionMetaLike;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly turns: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly isRunning: boolean;
  readonly tokenUsageVersion: number;
}): ComposerMetricsSnapshot | null {
  const { props, meta, rawThread, turns, isRunning, tokenUsageVersion } = params;
  const { context, transport, authState } = props;
  const [composerMetrics, setComposerMetrics] = useState<ComposerMetricsSnapshot | null>(null);
  const controllerRef = useRef<ReturnType<typeof createSessionMetricsController> | null>(null);
  const transportRef = useRef(transport);
  transportRef.current = transport;

  const metricsInput = useMemo(
    () =>
      buildSideSessionMetricsInput({
        authenticated: authState.authenticated,
        connected: meta.paneOnline,
        visible: context.visible,
        capabilities: authState.capabilities,
        authScope: authState.authScope,
        backend: meta.backend,
        instanceId: meta.instanceId,
        threadId: context.threadId,
        threadMeta: rawThread,
        turns,
        isRunning,
        tokenUsageVersion,
      }),
    [
      authState.authScope,
      authState.authenticated,
      authState.capabilities,
      context.threadId,
      context.visible,
      isRunning,
      meta.backend,
      meta.instanceId,
      meta.paneOnline,
      rawThread,
      tokenUsageVersion,
      turns,
    ],
  );
  const latestInputRef = useRef(metricsInput);
  latestInputRef.current = metricsInput;

  useEffect(() => {
    if (!controllerRef.current) {
      controllerRef.current = createSessionMetricsController({
        requestMetrics: (payload, { signal, resourcePriority }) =>
          transportRef.current.request<Record<string, unknown>>("/api/read/sessionMetrics", {
            method: "POST",
            body: payload,
            signal,
            resourcePriority,
          }),
        getCachedMetrics: tid => workspaceStores.threadLive.getState().byThreadId[tid]?.thread?.sessionMetrics ?? null,
        onSnapshot: (value, snapMeta) => {
          setComposerMetrics(value);
          if (value && snapMeta?.threadId) {
            workspaceStores.threadLive.getState().ingestThreadMeta(snapMeta.threadId, { sessionMetrics: value });
          }
        },
      });
    }
    controllerRef.current.sync(metricsInput);
  }, [metricsInput]);

  useEffect(() => {
    const onVisChange = () => controllerRef.current?.sync(latestInputRef.current);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisChange);
    return () => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisChange);
      controllerRef.current?.dispose();
      controllerRef.current = null;
    };
  }, []);

  return composerMetrics;
}

/** 侧边会话外围辅助控制器（外部占用、Token 统计）Hook。 */
export function useSideAuxiliaryControllers(params: {
  readonly props: SideSessionViewProps;
  readonly meta: SideSessionMetaLike;
  readonly threadSlice: SideThreadSliceLike;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly isRunning: boolean;
  readonly tokenUsageVersion: number;
  readonly runtime: {
    readonly sideController: {
      readonly getPaneIdentity: () => { readonly bindingEpoch: number };
      readonly reloadThread: (id: string) => Promise<unknown>;
    };
  };
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}) {
  const { props, meta, threadSlice, rawThread, isRunning, tokenUsageVersion, runtime, editorHandleRef } = params;
  const { transport, authState, onNotice } = props;
  const { threadId } = props.context;

  // 按 6072e9be6 恢复（LP-0536 C3-0122）：侧边会话外部占用重试与释放复用统一外部占用控制器，仅核对占用并在释放后回焦。
  const sideOwnership = useExternalOwnershipActions({
    creating: false,
    threadId: threadId || null,
    thread: rawThread ?? null,
    externalWriter: threadSlice?.externalWriter === true,
    sessionSnapshot: (authState.sessionSnapshot as Readonly<Record<string, unknown>> | null) ?? null,
    authScope: authState.authScope,
    getSelectionToken: () => runtime.sideController.getPaneIdentity().bindingEpoch,
    connected: meta.paneOnline,
    readOnly: meta.isReadOnly,
    reloadThread: id => runtime.sideController.reloadThread(id),
    getLatestThread: id => (workspaceStores.threadLive.getState().byThreadId[id]?.thread as Readonly<Record<string, unknown>> | undefined) ?? null,
    transport,
    showNotice: (msg, isErr) => onNotice?.(msg, isErr),
    onReleasedFocus: () => editorHandleRef.current?.focus?.(),
  });

  const composerMetrics = useSideSessionMetrics({
    props,
    meta,
    rawThread,
    turns: threadSlice?.turns as readonly Readonly<Record<string, unknown>>[] | undefined,
    isRunning,
    tokenUsageVersion,
  });

  return { sideOwnership, composerMetrics };
}

/** 构造侧边会话提示词优化控制器上下文，供 SideSessionView 直接接入 useSidePromptOptimization（LP-0113）。 */
export function buildSidePromptOptContext(params: {
  readonly props: SideSessionViewProps;
  readonly paneId: string;
  readonly meta: SideSessionMetaLike;
  readonly threadSlice: SideThreadSliceLike;
  readonly receiptOwner: SideReceiptOwnerLike;
  readonly missing: boolean;
  readonly draft: ComposerDraftPayload;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}): PanePromptOptimizationContext {
  const { props, paneId, meta, threadSlice, receiptOwner, missing, draft, updateDraft, editorHandleRef } = params;
  const { context, composer, authState, isAndroidContainer = false, onNotice } = props;
  return {
    paneKind: "side",
    paneId,
    ownerScope: authState.authScope,
    deviceId: authState.deviceId || null,
    draftKey: context.threadId || null,
    supported: authState.capabilities.promptOptimization === true,
    settingsSupported: authState.capabilities.promptOptimizationSettings === true,
    readOnly: meta.isReadOnly || missing,
    blocked: !meta.paneOnline || receiptOwner?.activities.sending === true || Boolean(receiptOwner?.pending),
    visible: context.visible,
    isAndroidContainer,
    draft,
    turns: threadSlice?.turns,
    applyDraft: next => updateDraft(p => ({ ...p, text: next.text, skills: next.skills, fileMentions: next.fileMentions, inlineQuotes: next.inlineQuotes })),
    loadDraft: tid =>
      composer.loadDraft(tid).then(d => {
        if (!d) return null;
        const { key: _k, scope: _s, updatedAtMs: _u, ...clean } = d as unknown as Record<string, unknown>;
        return { ...EMPTY_COMPOSER_DRAFT, ...clean } as typeof EMPTY_COMPOSER_DRAFT;
      }),
    saveDraft: (tid, next) => composer.saveDraft(tid, { ...EMPTY_COMPOSER_DRAFT, ...next } as ComposerDraftPayload),
    optimizePrompt: p => composer.optimizePrompt(p),
    cancelPromptOptimization: id => composer.cancelPromptOptimization(id),
    showNotice: (msg, isErr) => onNotice?.(msg, isErr),
    onAppliedNotice: (mode, tokens) => onNotice?.(formatPromptOptimizationAppliedNotice(mode, tokens)),
    formatFailureNotice: formatPromptOptimizationFailureNotice,
    onAfterApplied: ({ focus }) => {
      if (focus) editorHandleRef.current?.focus?.();
    },
  };
}

/** 侧边会话慢回执（202 pending / 实时流早到）结案时同步清空仍匹配的当前侧边草稿，不覆盖等待期新输入且不污染主会话。 */
export function useSideSubmittedDraftClear(params: {
  readonly composer: ComposerController;
  readonly ownerKey: string;
  readonly threadId: string;
  readonly sideDraftRef: MutableRefObject<ComposerDraftPayload>;
  readonly onClearMatched: () => void;
}): void {
  const { composer, ownerKey, threadId, sideDraftRef, onClearMatched } = params;
  const clearRef = useRef(onClearMatched);
  clearRef.current = onClearMatched;
  useEffect(() => {
    return composer.subscribeSubmittedDraftClear(cleared => {
      if (cleared.ownerKey !== ownerKey || cleared.creating || !threadId || cleared.threadId !== threadId) return;
      if (cleared.submittedDraft && !isMatchingSubmittedPendingDraft(sideDraftRef.current, cleared.submittedDraft)) return;
      clearRef.current();
    });
  }, [composer, ownerKey, sideDraftRef, threadId]);
}

/** 统一计算侧边会话发送态（含跨刷新慢回执），并在 syncing 阶段视图到位时及时释放同步锁。 */
export function useSideSendingState(params: {
  readonly composer: ComposerController;
  readonly receiptOwner: SideReceiptOwnerLike;
  readonly authScope?: string;
  readonly threadId: string;
  readonly isRunning: boolean;
  readonly threadSlice: SideThreadSliceLike;
}): { readonly sideSending: boolean; readonly sideSendStatusText: string | undefined } {
  const { composer, receiptOwner, authScope, threadId, isRunning, threadSlice } = params;
  const sideSending =
    receiptOwner?.activities.sending === true ||
    isReceiptSending(receiptOwner?.pending, {
      scope: authScope || "default",
      creating: false,
      selectedThreadId: threadId,
      active: isRunning,
    });
  const sendingPhase = receiptOwner?.activities.sendingPhase;
  useEffect(() => {
    if (!sideSending || sendingPhase !== "syncing" || !threadId) return;
    composer.tryReleaseSendSync(threadId);
  }, [composer, isRunning, sendingPhase, sideSending, threadId, threadSlice?.thread, threadSlice?.turns]);
  return {
    sideSending,
    sideSendStatusText: sideSending && sendingPhase === "syncing" ? "同步中…" : undefined,
  };
}

/** 统一聚合侧边会话压缩状态、门控与操作回调（LP-0027）。 */
export function useSideCompactionControls(params: {
  readonly authState: AuthControllerState;
  readonly threadSlice: SideThreadSliceLike;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId: string;
  readonly readOnly: boolean;
  readonly paneOnline: boolean;
  readonly isRunning: boolean;
  readonly receiptOwner: SideReceiptOwnerLike;
  readonly hasPendingReceipts: boolean;
  readonly sideController: Parameters<typeof createSideCompactionHandlers>[0]["sideController"];
  readonly loadSideThread: (force?: boolean) => Promise<void>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}) {
  const {
    authState,
    threadSlice,
    backend,
    instanceId,
    threadId,
    readOnly,
    paneOnline,
    isRunning,
    receiptOwner,
    hasPendingReceipts,
    sideController,
    loadSideThread,
    onNotice,
  } = params;
  const sideCompaction = useMemo(
    () => projectSideCompactionState(threadSlice?.compaction ?? null, authState.deviceId),
    [authState.deviceId, threadSlice?.compaction],
  );
  // 按 6072e9be6 基线对齐（session-menu-controller.js:798-845）：侧边会话与主会话共用 resolveThreadCompactionControlState，
  // 确保 Antigravity 执行中（threadCaps.compact !== false）与支持原生排队的 Claude 执行中不误置灰压缩按钮。
  const sideCompactionControl = useMemo(
    () =>
      resolveThreadCompactionControlState({
        capabilities: authState.capabilities,
        thread: (threadSlice?.thread as Record<string, unknown> | undefined) ?? null,
        compaction: (threadSlice?.compaction as Record<string, unknown> | undefined) ?? null,
        activeBackend: backend,
        instanceId,
        creating: false,
        selectedThreadId: threadId || null,
        readOnly,
        activeConnected: paneOnline,
        isRunning,
        sendingOrBusy: receiptOwner?.activities.sending === true || receiptOwner?.activities.busy === true || receiptOwner?.activities.stopping === true,
        hasPendingReceipts,
        editingMessage: false,
        editingQueued: false,
      }),
    [
      authState.capabilities,
      backend,
      hasPendingReceipts,
      instanceId,
      isRunning,
      paneOnline,
      readOnly,
      receiptOwner?.activities.busy,
      receiptOwner?.activities.sending,
      receiptOwner?.activities.stopping,
      threadId,
      threadSlice?.compaction,
      threadSlice?.thread,
    ],
  );
  const sideCompactionHandlers = useMemo(
    () =>
      createSideCompactionHandlers({
        threadId,
        compactionDisabled: sideCompactionControl.compactionDisabled,
        sideController,
        loadSideThread,
        touchThread: tid => workspaceStores.threadLive.getState().touchThread(tid),
        onNotice,
      }),
    [loadSideThread, onNotice, sideCompactionControl.compactionDisabled, sideController, threadId],
  );
  return { sideCompaction, sideCompactionControl, sideCompactionHandlers };
}
