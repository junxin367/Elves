import { type ComponentType, type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScrollAnchorController } from "../../engines/virtual/index";
import { isThreadSliceActive, sideReceiptOwnerKey, workspaceStores } from "../../stores";
import { selectThreadTokenUsageVersion } from "../../stores/threadLiveStore";
import { resolveThreadCompactionControlState } from "../conversation/compactionControl";
import type { ComposerMetricsSnapshot, ContextWindowUsageInput } from "../conversation/composerFooterHelpers";
import type { ConversationDockStageOptionalExtras } from "../conversation/ConversationDockStage";
import {
  type ActiveGoalSnapshot,
  type ApprovalDockMode,
  type ConversationBackend,
  ConversationPane,
  type ConversationPaneProps,
  type PromptEditorHandle,
  type PromptSubmitPayload,
  type QueueDisplayItem,
  createConversationPaneIdentity,
} from "../conversation/index";
import type { ApprovalController } from "../runtime/approvalController";
import type { AuthControllerState } from "../runtime/authController";
import type { ComposerController, ComposerDraftPayload } from "../runtime/composerController";
import { createConversationController } from "../runtime/conversationController";
import type { RuntimeServerEvent, RuntimeTransport } from "../runtime/runtimeTransport";
import { type SidePresenceManager, buildSideSessionMetricsInput } from "../runtime/sidePresenceManager";
import {
  createSessionMetricsController,
  executeQueuedMessageWithdrawToDraft,
  formatPromptOptimizationAppliedNotice,
  formatPromptOptimizationFailureNotice,
  useExternalOwnershipActions,
} from "../useWorkspaceRootAux";
import {
  EMPTY_COMPOSER_DRAFT,
  projectDockEntries,
  projectPendingReceipts,
  projectQueuedMessages,
  projectSideTranscriptItems,
  resolveApprovalsAllowed,
} from "../workspaceViewProjectors";
import {
  type SideSessionViewProps,
  buildSideTabStateSyncPayload,
  clearTopQuotesOnlyFromDraft,
  createSideCompactionHandlers,
  createSideDockActionHandlers,
  createSideDraftAndFileHandlers,
  createSideQuoteMessageHandler,
  findSideHydrateToolTarget,
  maybeReturnSideDetachedToLiveTail,
  notifySideQueueOutcome,
  projectSideCompactionState,
  resolveSideCanQuote,
  resolveSideQueuePanelProps,
  selectSideRecallableQueuedMessage,
  shouldAutoMarkSidePaneRead,
  useSideFailedRecoveries,
  useSidePanePresenceAndFocus,
  useSidePromptOptimization,
  useSideSessionDraft,
  useSideSessionMeta,
  useSideThreadLoader,
} from "./SideSessionViewParts";
import { resolveSideActiveGoalSnapshot, useSideLocalFileMenu } from "./useSideLocalFileMenu";

export {
  type SideSessionViewProps,
  buildSideTabStateSyncPayload,
  clearTopQuotesOnlyFromDraft,
  createSideCompactionHandlers,
  createSideQuoteMessageHandler,
  projectSideCompactionState,
  resolveSideCanQuote,
  resolveSideQueuePanelProps,
  selectSideRecallableQueuedMessage,
  shouldAutoMarkSidePaneRead,
} from "./SideSessionViewParts";

export interface SidePaneRuntimeHandle {
  readonly isVisible: () => boolean;
  readonly isFollowing: () => boolean;
  readonly reportRead: (opts?: {
    readonly opened?: boolean;
    readonly force?: boolean;
  }) => Promise<{ readonly reported: boolean; readonly suppressed: boolean }>;
  /** 按 6072e9be6 恢复（LP-0091）：接收运行时派发事件，对非主面板终态/空闲事件执行轻量重读与指纹核对 */
  readonly handleEvent?: (event: RuntimeServerEvent) => Promise<unknown> | null;
  readonly reloadThread?: () => Promise<unknown>;
}

type SideThreadSlice = ReturnType<typeof workspaceStores.threadLive.getState>["byThreadId"][string] | undefined;
type SideReceiptOwner = ReturnType<typeof workspaceStores.receipt.getState>["owners"][string] | undefined;
type SideSessionMeta = ReturnType<typeof useSideSessionMeta>;

/** 按 6072e9be6 恢复（LP-0025）：侧边面板独立的 Token 统计控制器，页面或面板隐藏时立即中止读取并清空定时器。 */
function useSideSessionMetrics(params: {
  readonly props: SideSessionViewProps;
  readonly meta: SideSessionMeta;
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

/** 侧边会话控制器、独立草稿、在线租约、自动已读与状态同步生命周期 Hook。 */
function useSideSessionRuntime(params: {
  readonly props: SideSessionViewProps;
  readonly paneId: string;
  readonly meta: SideSessionMeta;
  readonly threadSlice: SideThreadSlice;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly isRunning: boolean;
  readonly scrollAnchorRef: MutableRefObject<ScrollAnchorController | null>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}) {
  const { props, paneId, meta, threadSlice, rawThread, isRunning, scrollAnchorRef, editorHandleRef } = params;
  const { context, transport, composer, sidePresence, authState, onSyncSideState, onRegisterSidePane } = props;
  const { scopeKey, threadId, visible, tab } = context;
  const { isEphemeral, isReadOnly, paneOnline, hasUnread } = meta;
  const hasTurns = Boolean(threadSlice?.turns && threadSlice.turns.length > 0);
  const externalWriter = threadSlice?.externalWriter === true;

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const paneOnlineRef = useRef(paneOnline);
  paneOnlineRef.current = paneOnline;
  // 按 6072e9be6 恢复（LP-0023 / LP-0684）：经 ref 持有外部回调并按签名去重，彻底阻断回调引用变化触发 React #185 死循环。
  const onSyncSideStateRef = useRef(onSyncSideState);
  onSyncSideStateRef.current = onSyncSideState;
  const onRegisterSidePaneRef = useRef(onRegisterSidePane);
  onRegisterSidePaneRef.current = onRegisterSidePane;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const authScopeRef = useRef(authState.authScope ?? "");
  authScopeRef.current = authState.authScope ?? "";
  const lastTabStateSignatureRef = useRef("");

  useEffect(() => {
    lastTabStateSignatureRef.current = "";
  }, [threadId]);

  const sideController = useMemo(
    () =>
      createConversationController({
        transport: {
          requestJson: (path, body, opts) =>
            transport.request(path, {
              method: body === undefined ? "GET" : "POST",
              body,
              signal: opts?.signal,
              idempotencyKey: opts?.idempotencyKey,
            }),
          isReadOnly: () => authState.readOnly,
          getAuthScope: () => authScopeRef.current,
        },
        paneKind: "side",
        paneId,
        initialThreadId: threadId || null,
        // 按 6072e9be6 恢复（LP-0552）：向侧边控制器透传真实 ephemeral 标记，持久侧边 410 进入 missing_error 占位态而非 SIDE_EXPIRED。
        ephemeral: isEphemeral,
        capabilityOverrides: { readOnly: isReadOnly },
        // 按 6072e9be6 恢复（LP-0028）：旧位置 assets/harness/features/messages/user-content.js:363,407；
        // 侧边控制器内部已读上报按当前侧边面板所属后端独立判活，且成功后同步清除侧边标签未读状态。
        isBackendOnline: () => paneOnlineRef.current,
        onThreadRead: tid => onSyncSideStateRef.current?.(tid, { unread: false, hasUnreadTurn: false }, "pane", scopeKeyRef.current),
      }),
    [authState.readOnly, isReadOnly, paneId, threadId, transport],
  );

  useEffect(() => () => sideController.dispose(), [sideController]);

  const { draft, updateDraft, clearDraft } = useSideSessionDraft(composer, threadId);
  const { loading, errorMessage, errorCode, missingState, loadSideThread, handleRecheckMissing } = useSideThreadLoader({
    threadId,
    visible,
    hasTurns,
    isEphemeral,
    rawThread,
    authScope: authState.authScope,
    paneOnlineRef,
    sideController,
  });
  const missingRef = useRef(missingState.missing);
  missingRef.current = missingState.missing;

  useSidePanePresenceAndFocus({
    paneId,
    threadId,
    visible,
    isReadOnly,
    missing: missingState.missing,
    paneOnline,
    rawThread,
    authScope: authState.authScope,
    sideIdleRelease: authState.capabilities.sideIdleRelease,
    sidePresence,
    visibleRef,
    editorHandleRef,
  });

  const reportSideRead = useCallback(
    (opts?: { readonly opened?: boolean; readonly force?: boolean }) =>
      sideController.reportThreadRead(threadId, {
        opened: opts?.opened,
        force: opts?.force,
        backendOnline: paneOnlineRef.current,
        onMarkedRead: tid => onSyncSideStateRef.current?.(tid, { unread: false, hasUnreadTurn: false }, "pane", scopeKeyRef.current),
      }),
    [sideController, threadId],
  );

  // 按 6072e9be6 恢复（LP-0024 / LP-0091）：向运行时注册可见性、跟随态与非主面板事件轻量重读入口，
  // 确保 turn/completed、终态 error 与 idle/completed/failed/interrupted 触发 skipInitialHistoryIfFresh 轻量重读。
  useEffect(() => {
    if (!threadId || !onRegisterSidePaneRef.current) return;
    return onRegisterSidePaneRef.current(threadId, {
      isVisible: () => visibleRef.current,
      isFollowing: () => scrollAnchorRef.current?.getState().autoFollow ?? true,
      reportRead: reportSideRead,
      handleEvent: event => {
        if (!paneOnlineRef.current || missingRef.current) return null;
        return sideController.handlePaneEvent(event);
      },
      reloadThread: () => sideController.reloadThread(threadId),
    });
  }, [reportSideRead, scrollAnchorRef, sideController, threadId]);

  // 打开且可见、空闲且有未读时按自身后端判活提交已读（LP-0026 放行过期/闲置退订临时侧边，LP-0028 不受主面板离线连坐且显式打开透传 opened: true，LP-0024 滚离底部保留未读）。
  useEffect(() => {
    const autoFollow = scrollAnchorRef.current?.getState().autoFollow ?? true;
    if (
      !shouldAutoMarkSidePaneRead({
        visible,
        threadId,
        hasUnread,
        isRunning,
        paneOnline,
        missing: missingState.missing,
        autoFollow,
      })
    ) {
      return;
    }
    void reportSideRead({ opened: true });
  }, [hasUnread, isRunning, missingState.missing, paneOnline, reportSideRead, scrollAnchorRef, threadId, visible]);

  const sideStateSync = useMemo(
    () =>
      buildSideTabStateSyncPayload({
        threadId,
        rawThread,
        tabTitle: tab.title,
        paneOnline,
        missing: missingState.missing || missingState.checking,
        externalWriter,
        composerReady: !isReadOnly,
      }),
    [externalWriter, isReadOnly, missingState.checking, missingState.missing, paneOnline, rawThread, tab.title, threadId],
  );

  useEffect(() => {
    if (!threadId || !onSyncSideStateRef.current) return;
    if (lastTabStateSignatureRef.current === sideStateSync.signature) return;
    lastTabStateSignatureRef.current = sideStateSync.signature;
    onSyncSideStateRef.current(threadId, sideStateSync.patch, "pane", scopeKeyRef.current);
  }, [sideStateSync, threadId]);

  return {
    sideController,
    loading,
    errorMessage,
    errorCode,
    missingState,
    draft,
    updateDraft,
    clearDraft,
    loadSideThread,
    handleRecheckMissing,
    reportSideRead,
  };
}

/** 侧边会话发送、排队取回合并、队列结果通知与停止生成交互 Hook。 */
function useSideComposerActions(params: {
  readonly props: SideSessionViewProps;
  readonly ownerKey: string;
  readonly meta: SideSessionMeta;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly runtime: ReturnType<typeof useSideSessionRuntime>;
  readonly sideDraftRef: MutableRefObject<ComposerDraftPayload>;
  readonly queuedIds: readonly string[];
  readonly fallbackQueuedMessages: readonly QueueDisplayItem[];
}) {
  const { props, ownerKey, meta, rawThread, runtime, sideDraftRef, queuedIds, fallbackQueuedMessages } = params;
  const { context, composer, approval, authState, onCopyText, onNotice } = props;
  const { threadId } = context;
  const { backend, instanceId, paneOnline, isReadOnly } = meta;
  const supportsQueuedWithdrawDraft = authState.capabilities.queuedWithdrawDraft === true;
  const [editingQueued, setEditingQueued] = useState(false);
  const [queueInsertBeforeIds, setQueueInsertBeforeIds] = useState<readonly string[]>([]);
  const withdrawingQueuedRef = useRef(false);
  const queueInsertBeforeIdsRef = useRef<readonly string[]>(queueInsertBeforeIds);
  queueInsertBeforeIdsRef.current = queueInsertBeforeIds;

  const returnDetachedSideTail = () =>
    maybeReturnSideDetachedToLiveTail(threadId, workspaceStores.threadLive.getState().byThreadId[threadId]?.windowMode, runtime.sideController);
  const handleSubmitPrompt = useCallback(
    async (payload: PromptSubmitPayload) => {
      if (!threadId || !paneOnline || isReadOnly) return;
      let acceptedHandled = false;
      const applyAcceptedSubmit = (accepted: { readonly status: "completed" | "queued"; readonly action: string }) => {
        if (acceptedHandled) return;
        acceptedHandled = true;
        setEditingQueued(false);
        setQueueInsertBeforeIds([]);
        runtime.clearDraft();
        if (accepted.status === "completed" && accepted.action !== "createScheduledMessage") returnDetachedSideTail();
      };
      const isGoal = Boolean(payload.goalMode);
      const isScheduled = Boolean(payload.scheduledAtMs);
      const sideCompacting = projectSideCompactionState(
        workspaceStores.threadLive.getState().byThreadId[threadId]?.compaction ?? null,
        authState.deviceId,
      ).compacting;
      const queueOnly = !isGoal && !isScheduled && backend === "codex" && sideCompacting;
      // 用户要求（2026-12-22）：侧边会话同样响应 Ctrl/⌘ + Shift + Enter 单次引导覆盖，遇压缩或不支持引导的旧服务不附加 sendMode。
      const canSteerOverride =
        !editingQueued && !isGoal && !isScheduled && !queueOnly && payload.sendModeOverride === "steer" && authState.capabilities.sessionSendMode === true;
      const outcome = await composer.submitMessage({
        ownerKey,
        creating: false,
        threadId,
        backend,
        instanceId,
        quotaLimited: rawThread?.quotaLimited === true,
        draft: {
          ...payload,
          model: payload.modelId,
          ...(canSteerOverride ? { sendMode: "steer" as const } : {}),
          ...(queueInsertBeforeIdsRef.current.length > 0 ? { queueInsertBeforeIds: queueInsertBeforeIdsRef.current } : {}),
        },
        onAccepted: applyAcceptedSubmit,
      });
      if (outcome.status === "completed" || outcome.status === "queued") {
        if (!acceptedHandled) applyAcceptedSubmit({ status: outcome.status, action: outcome.action });
      } else if (outcome.error && !outcome.suppressNotice) onNotice?.(outcome.error, outcome.status === "failed");
    },
    [
      authState.capabilities.sessionSendMode,
      authState.deviceId,
      backend,
      composer,
      editingQueued,
      instanceId,
      isReadOnly,
      onNotice,
      ownerKey,
      paneOnline,
      rawThread?.quotaLimited,
      runtime,
      threadId,
    ],
  );

  // 按 6072e9be6 恢复（LP-0516 / LP-0074）：侧边会话排队取回复用统一 executeQueuedMessageWithdrawToDraft，
  // 校验合并上限并安全合并进侧边普通草稿（绝不覆写丢稿、不进入受限 editingQueued 态，且不污染主会话输入区）。
  const handleWithdrawQueuedToDraft = useCallback(
    async (item: QueueDisplayItem) => {
      if (!threadId || isReadOnly || withdrawingQueuedRef.current) return;
      withdrawingQueuedRef.current = true;
      const liveMessages = workspaceStores.threadLive.getState().byThreadId[threadId]?.queue.messages ?? [];
      const fullMessage = (liveMessages.find(entry => entry.id === item.id) ?? item) as unknown as Readonly<Record<string, unknown>>;
      try {
        await executeQueuedMessageWithdrawToDraft({
          threadId,
          message: fullMessage,
          currentDraft: sideDraftRef.current,
          currentQueueIds: liveMessages.map(entry => entry.id).filter((id): id is string => typeof id === "string" && id.length > 0),
          baseQueueInsertBeforeIds: queueInsertBeforeIdsRef.current,
          supportsQueuedWithdrawDraft,
          withdrawFromServer: () => approval.withdrawQueuedMessageToDraft(ownerKey, threadId, item.id),
          reloadQueue: id => approval.reloadQueue(id),
          isOnline: () => paneOnline,
          hasActiveReceipt: () => Boolean(workspaceStores.receipt.getState().owners[ownerKey]?.pending),
          isCurrentThread: () => true,
          showNotice: (msg, isErr) => onNotice?.(msg, isErr),
          onApplyDraft: (nextDraft, insertBeforeIds) => {
            runtime.updateDraft(prev => ({ ...prev, ...nextDraft }));
            setEditingQueued(false);
            setQueueInsertBeforeIds(insertBeforeIds);
          },
        });
      } finally {
        withdrawingQueuedRef.current = false;
      }
    },
    [approval, isReadOnly, onNotice, ownerKey, paneOnline, runtime, sideDraftRef, supportsQueuedWithdrawDraft, threadId],
  );

  const handleStopRun = useCallback(() => {
    if (!threadId) return;
    void composer.stopGeneration(ownerKey, threadId, {
      backend,
      bindingEpoch: runtime.sideController.getPaneIdentity().bindingEpoch,
      getBindingEpoch: () => runtime.sideController.getPaneIdentity().bindingEpoch,
      getCurrentThreadId: () => threadId,
      reloadThread: id => runtime.sideController.reloadThread(id),
      onNotice,
    });
  }, [backend, composer, onNotice, ownerKey, runtime.sideController, threadId]);

  // 按 6072e9be6 恢复（LP-0645）：旧位置 assets/harness/features/queue/queue.js:975-979
  // 侧边会话队列写操作（含引导/排序/暂停/恢复/删除）统一捕获 409 与网络异常并通过 onNotice 提示，不静默吞错。
  const notifyQueueOutcome = (promise: Promise<{ readonly status?: string; readonly error?: string }>, onDone?: () => void) =>
    notifySideQueueOutcome(promise, onNotice, onDone);

  const queueActionHandlers = {
    onReorderQueued: (ids: readonly string[]) => notifyQueueOutcome(approval.reorderQueuedMessages(ownerKey, threadId, queuedIds, ids)),
    onSteerQueued: (item: QueueDisplayItem) => notifyQueueOutcome(approval.steerQueuedMessage(ownerKey, threadId, item.id), returnDetachedSideTail),
    onPauseQueued: (item: QueueDisplayItem) => notifyQueueOutcome(approval.pauseQueuedMessage(ownerKey, threadId, item.id)),
    onResumeQueued: (item: QueueDisplayItem) => notifyQueueOutcome(approval.resumeQueuedMessage(ownerKey, threadId, item.id)),
    onEditQueued: (item: QueueDisplayItem) => void handleWithdrawQueuedToDraft(item),
    onRecallLastQueuedMessage: () => {
      // 按 6072e9be6 恢复（LP-0074）：侧边空框按 ↑ 跳过 compact/accepted/非 queued 项并尊重 Claude remoteQueue 能力。
      const liveQueue = threadId ? (workspaceStores.threadLive.getState().byThreadId[threadId]?.queue.messages ?? []) : [];
      const threadCaps = (rawThread?.capabilities as { readonly remoteQueue?: boolean } | undefined) ?? null;
      const last = selectSideRecallableQueuedMessage(
        (liveQueue.length > 0 ? liveQueue : fallbackQueuedMessages) as readonly Readonly<Record<string, unknown>>[],
        {
          backend,
          remoteQueue: threadCaps?.remoteQueue === true,
        },
      );
      if (last) void handleWithdrawQueuedToDraft(last as unknown as QueueDisplayItem);
    },
    editingQueued,
    onUndoQueuedEdit: () => setEditingQueued(false),
    onDeleteQueued: (itemId: string) => notifyQueueOutcome(approval.removeQueuedMessage(ownerKey, threadId, itemId)),
    onCheckQueuedEdit: (editId: string) => void approval.checkQueuedMessageEdit(threadId, editId),
    onCopyRecoveryDraft: (draftText: string) => onCopyText?.(draftText),
    onResumeQueuedEdit: (editId: string) => void approval.resumePendingQueuedMessageEdit(ownerKey, threadId, editId),
    onDismissQueuedEdit: (editId: string) => void approval.dismissQueuedMessageEdit(ownerKey, threadId, editId),
    onManualUnlockQueuedEdit: (editId: string) => void approval.manualUnlockQueuedMessageEdit(ownerKey, threadId, editId),
  };

  return { handleSubmitPrompt, handleStopRun, queueActionHandlers };
}

/** 侧边会话外围辅助控制器（外部占用、Token 统计、独立提示词优化）Hook。 */
function useSideAuxiliaryControllers(params: {
  readonly props: SideSessionViewProps;
  readonly paneId: string;
  readonly meta: SideSessionMeta;
  readonly threadSlice: SideThreadSlice;
  readonly receiptOwner: SideReceiptOwner;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly isRunning: boolean;
  readonly tokenUsageVersion: number;
  readonly runtime: ReturnType<typeof useSideSessionRuntime>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}) {
  const { props, paneId, meta, threadSlice, receiptOwner, rawThread, isRunning, tokenUsageVersion, runtime, editorHandleRef } = params;
  const { context, transport, composer, authState, isAndroidContainer = false, onNotice } = props;
  const { threadId, visible } = context;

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

  // 按 6072e9be6 恢复（LP-0113）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:269-332；
  // 侧边会话接入独立提示词优化，仅当本面板通过 canTakeFocus 焦点守卫时回焦，绝不抢占主面板焦点与选区。
  const sidePromptOpt = useSidePromptOptimization({
    paneKind: "side",
    paneId,
    ownerScope: authState.authScope,
    deviceId: authState.deviceId || null,
    draftKey: threadId || null,
    supported: authState.capabilities.promptOptimization === true,
    settingsSupported: authState.capabilities.promptOptimizationSettings === true,
    readOnly: meta.isReadOnly || runtime.missingState.missing || runtime.missingState.checking,
    blocked: !meta.paneOnline || receiptOwner?.activities.sending === true || Boolean(receiptOwner?.pending),
    visible,
    isAndroidContainer,
    draft: runtime.draft,
    turns: threadSlice?.turns,
    applyDraft: next =>
      runtime.updateDraft(p => ({ ...p, text: next.text, skills: next.skills, fileMentions: next.fileMentions, inlineQuotes: next.inlineQuotes })),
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
  });

  return { sideOwnership, composerMetrics, sidePromptOpt };
}

/** 侧边会话投影数据（面板身份、正文、队列、审批、回执、压缩横幅与工具输出补载）Hook。 */
function useSideSessionProjections(params: {
  readonly paneId: string;
  readonly threadId: string;
  readonly visible: boolean;
  readonly externalWriter: boolean;
  readonly isRunning: boolean;
  readonly meta: SideSessionMeta;
  readonly threadSlice: SideThreadSlice;
  readonly receiptOwner: SideReceiptOwner;
  readonly authState: AuthControllerState;
  readonly approval: ApprovalController;
  readonly runtime: ReturnType<typeof useSideSessionRuntime>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}) {
  const { paneId, threadId, visible, externalWriter, isRunning, meta, threadSlice, receiptOwner, authState, approval, runtime, onNotice } = params;
  const { backend, instanceId, isEphemeral, isReadOnly, threadCwd } = meta;
  const isMissing = runtime.missingState.missing || runtime.missingState.checking;
  // 按 6072e9be6 恢复（LP-0242）：侧边会话审批权限严格按侧边会话自身后端独立判定，不借用主会话权限。
  const sideCanApprove =
    !isReadOnly && !isMissing && resolveApprovalsAllowed(threadSlice?.thread ?? { id: threadId, backend }, { session: authState.sessionSnapshot ?? null });
  // 用户要求（2026-12-22）：侧边会话划选与右键引用仅在当前可见且可写时启用，隐藏或不可写标签卸载工具条并关闭右键引用入口。
  const canSideQuote = resolveSideCanQuote({
    readOnly: isReadOnly,
    missing: isMissing,
    sideExpiredMode: meta.sideExpiredMode,
    externalWriter,
    threadId,
    visible,
  });
  const pane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId,
        paneKind: "side",
        threadId: threadId || null,
        backend,
        instanceId,
        // 按 6072e9be6 恢复（LP-0121 / LP-0085 / LP-0242）：旧位置 scripts/conversation-pane-dom.test.mjs:618,745
        // 持久侧边（ephemeral: false）开放目标模式能力，临时侧边（ephemeral: true）保持禁用；缺失/重查期间同步锁定为只读；审批按本面板后端独立判定。
        capabilityOverrides: { readOnly: isReadOnly || isMissing, canUseGoalAndSchedule: !isEphemeral, canApprove: sideCanApprove, canQuote: canSideQuote },
      }),
    [backend, canSideQuote, instanceId, isEphemeral, isMissing, isReadOnly, paneId, sideCanApprove, threadId],
  );
  const sideConfirmed = threadSlice?.windowMode === "detached" ? undefined : receiptOwner?.confirmedMessages;
  const items = useMemo(
    () => projectSideTranscriptItems(threadSlice, sideConfirmed, { backend, threadId, cwd: threadCwd }),
    [backend, sideConfirmed, threadCwd, threadId, threadSlice],
  );
  const queuedMessages = useMemo(() => projectQueuedMessages(threadSlice?.queue.messages), [threadSlice?.queue.messages]);
  const { approvals, questions, elicitations, dockRequestOrder } = useMemo(
    () => projectDockEntries(receiptOwner?.approvals ?? [], receiptOwner?.questions ?? []),
    [receiptOwner?.approvals, receiptOwner?.questions],
  );
  const pendingReceipts = useMemo(() => projectPendingReceipts(receiptOwner?.pending), [receiptOwner?.pending]);
  const queuedIds = queuedMessages.map(m => m.id);
  const queuedEditRecovery = threadId && !isMissing ? approval.getQueuedEditRecoveryState(threadId) : null;
  const sideQueueProps = resolveSideQueuePanelProps({
    isMissing,
    queuedMessages,
    queuedEditRecovery,
    queueSendNowSupported: authState.capabilities.queueSendNow === true,
  });
  // 按 6072e9be6 恢复（LP-0027）：侧边会话统一复用 CompactionStatusBanner（正常态不弹横幅，未知/旧授权支持侧边独立恢复解锁）。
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
        readOnly: isReadOnly || isMissing || Boolean(meta.sideExpiredMode) || externalWriter,
        activeConnected: meta.paneOnline,
        isRunning,
        sendingOrBusy: receiptOwner?.activities.sending === true || receiptOwner?.activities.busy === true || receiptOwner?.activities.stopping === true,
        hasPendingReceipts: pendingReceipts.length > 0,
        editingMessage: false,
        // 侧边会话排队取回采用无损合并进草稿，不进入受限 editingQueued 态。
        editingQueued: false,
      }),
    [
      authState.capabilities,
      backend,
      externalWriter,
      instanceId,
      isMissing,
      isReadOnly,
      isRunning,
      meta.paneOnline,
      meta.sideExpiredMode,
      pendingReceipts.length,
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
        sideController: runtime.sideController,
        loadSideThread: runtime.loadSideThread,
        touchThread: tid => workspaceStores.threadLive.getState().touchThread(tid),
        onNotice,
      }),
    [onNotice, runtime.loadSideThread, runtime.sideController, sideCompactionControl.compactionDisabled, threadId],
  );
  const handleHydrateToolOutput = useCallback(
    (itemId: string) => {
      if (!threadId) return;
      const target = findSideHydrateToolTarget(items, itemId);
      if (target) {
        return runtime.sideController.hydrateToolOutput(threadId, { blobId: target.blobId, itemId, turnId: target.turnId }).then(() => undefined);
      }
    },
    [items, runtime.sideController, threadId],
  );

  return {
    pane,
    canSideQuote,
    items,
    queuedIds,
    approvals,
    questions,
    elicitations,
    dockRequestOrder,
    pendingReceipts,
    sideQueueProps,
    sideCompaction,
    sideCompactionControl,
    sideCompactionHandlers,
    handleHydrateToolOutput,
  };
}

const SideConversationPane = ConversationPane as ComponentType<ConversationPaneProps & Partial<ConversationDockStageOptionalExtras>>;

/**
 * 右侧多标签面板同文档可写侧边会话视图（按 6072e9be6 恢复 LP-0023 / LP-0024 / LP-0025 / LP-0026 / LP-0028 / LP-0029 / LP-0684）。
 */
export function SideSessionView(props: SideSessionViewProps) {
  const { context, composer, approval, authState, transportConnected, models, isDesktopClient = false, isAndroidContainer = false } = props;
  const { createPromptEditor, onCopyText, onNotice } = props;
  const { threadId, tab, onOpenFile } = context;
  const paneId = `side-pane-${threadId || tab.id}`;
  const ownerKey = useMemo(() => sideReceiptOwnerKey(threadId || tab.id), [tab.id, threadId]);

  const threadSlice = workspaceStores.threadLive(state => (threadId ? state.byThreadId[threadId] : undefined));
  const tokenUsageVersion = workspaceStores.threadLive(selectThreadTokenUsageVersion(threadId || null));
  const receiptOwner = workspaceStores.receipt(state => state.owners[ownerKey]);

  const [dockMode, setDockMode] = useState<ApprovalDockMode>("card");
  const scrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const editorHandleRef = useRef<PromptEditorHandle | null>(null);
  const expandComposerForQuoteRef = useRef<((opts?: { readonly expandApproval?: boolean }) => void) | null>(null);
  const sideDraftRef = useRef<ComposerDraftPayload>(EMPTY_COMPOSER_DRAFT);
  const handleRegisterExpandComposerForQuote = useCallback((fn: ((opts?: { readonly expandApproval?: boolean }) => void) | null) => {
    expandComposerForQuoteRef.current = fn;
  }, []);

  const rawThread = threadSlice?.thread as Record<string, unknown> | undefined;
  const meta = useSideSessionMeta({
    threadId,
    rawThread,
    sideSessionData: tab.sideSessionData,
    authState,
    transportConnected,
    fallbackBackend: props.fallbackBackend,
    fallbackInstanceId: props.fallbackInstanceId,
    fallbackInstanceLabel: props.fallbackInstanceLabel,
    fallbackModelId: props.fallbackModelId,
    fallbackReasoningEffort: props.fallbackReasoningEffort,
  });
  const isRunning = isThreadSliceActive(threadSlice);

  const runtime = useSideSessionRuntime({
    props,
    paneId,
    meta,
    threadSlice,
    rawThread,
    isRunning,
    scrollAnchorRef,
    editorHandleRef,
  });
  sideDraftRef.current = runtime.draft;

  const { sideOwnership, composerMetrics, sidePromptOpt } = useSideAuxiliaryControllers({
    props,
    paneId,
    meta,
    threadSlice,
    receiptOwner,
    rawThread,
    isRunning,
    tokenUsageVersion,
    runtime,
    editorHandleRef,
  });

  const {
    pane,
    canSideQuote,
    items,
    queuedIds,
    approvals,
    questions,
    elicitations,
    dockRequestOrder,
    pendingReceipts,
    sideQueueProps,
    sideCompaction,
    sideCompactionControl,
    sideCompactionHandlers,
    handleHydrateToolOutput,
  } = useSideSessionProjections({
    paneId,
    threadId,
    visible: context.visible,
    externalWriter: threadSlice?.externalWriter === true,
    isRunning,
    meta,
    threadSlice,
    receiptOwner,
    authState,
    approval,
    runtime,
    onNotice,
  });

  // 用户要求（2026-12-22）：将侧边会话划词浮动条与右键引用接入侧边自身草稿与编辑器，避免缺少 onQuoteMessage 导致无引用菜单。
  const handleSideQuoteMessage = useMemo(
    () =>
      canSideQuote
        ? createSideQuoteMessageHandler({
            threadId,
            readOnly: meta.isReadOnly,
            canAdd: canSideQuote,
            getDraft: () => sideDraftRef.current,
            getEditorHandle: () => editorHandleRef.current,
            updateDraft: runtime.updateDraft,
            expandComposer: () => expandComposerForQuoteRef.current?.({ expandApproval: true }),
            onNotice,
          })
        : undefined,
    [canSideQuote, meta.isReadOnly, onNotice, runtime.updateDraft, threadId],
  );

  const { handleSubmitPrompt, handleStopRun, queueActionHandlers } = useSideComposerActions({
    props,
    ownerKey,
    meta,
    rawThread,
    runtime,
    sideDraftRef,
    queuedIds,
    fallbackQueuedMessages: sideQueueProps.queuedMessages,
  });

  const dockActionHandlers = createSideDockActionHandlers({
    approval,
    ownerKey,
    threadId,
    receiptOwner,
    questions,
    elicitations,
    paneOnline: meta.paneOnline,
    onReloadSide: () => runtime.loadSideThread(true),
  });
  const draftAndFileHandlers = createSideDraftAndFileHandlers({
    updateDraft: runtime.updateDraft,
    onNotice,
    onOpenFile,
  });
  const sideLocalFileMenu = useSideLocalFileMenu({
    props,
    threadId,
    rawThread,
    isReadOnly: meta.isReadOnly,
    onOpenFile,
  });

  const sideFailedRecoveryItems = useSideFailedRecoveries({
    composer,
    threadId,
    authScope: authState.authScope,
    readOnly: meta.isReadOnly,
    sending: receiptOwner?.activities.sending === true,
    busy: receiptOwner?.activities.busy === true,
    hasPending: pendingReceipts.length > 0,
    currentDraft: runtime.draft,
    onApplyDraft: nextDraft => runtime.updateDraft(() => nextDraft),
    onNotice,
  });
  const combinedSidePendingReceipts = useMemo(
    () => (sideFailedRecoveryItems.length > 0 ? [...pendingReceipts, ...sideFailedRecoveryItems] : pendingReceipts),
    [pendingReceipts, sideFailedRecoveryItems],
  );
  const resolvedHistoryError = runtime.errorMessage || (threadSlice?.historyError ? threadSlice.historyError : null);
  const resolvedHistoryErrorCode = runtime.errorCode || (threadSlice?.historyErrorCode ? threadSlice.historyErrorCode : null);

  // 按 6072e9be6 恢复（LP-0122 / LP-0605）：解析侧边会话目标与线程级能力，供顶部紧凑目标条展示 AGY 只读卡与 Codex/Claude 停止按钮。
  const sideActiveGoal = useMemo<ActiveGoalSnapshot | null>(() => resolveSideActiveGoalSnapshot(rawThread?.goal), [rawThread?.goal]);
  const sideThreadCapabilities = useMemo<Readonly<Record<string, boolean | undefined>> | null>(() => {
    const caps = rawThread?.capabilities;
    if (!caps || typeof caps !== "object" || Array.isArray(caps)) return null;
    return caps as Readonly<Record<string, boolean | undefined>>;
  }, [rawThread?.capabilities]);

  return (
    <SideConversationPane
      pane={pane}
      items={items}
      activeGoal={sideActiveGoal}
      threadCapabilities={sideThreadCapabilities}
      onReloadGoal={() => void runtime.loadSideThread(true)}
      scrollAnchorRef={scrollAnchorRef}
      windowMode={threadSlice?.windowMode ?? "live_tail"}
      onReturnToLatest={() => void runtime.sideController.returnToLiveTail(threadId)}
      onMarkRead={() => void runtime.reportSideRead()}
      onHydrateToolOutput={handleHydrateToolOutput}
      confirmedRunning={isRunning}
      isStreaming={isRunning}
      sending={receiptOwner?.activities.sending === true}
      sendStatusText={receiptOwner?.activities.sending && receiptOwner?.activities.sendingPhase === "syncing" ? "同步中…" : undefined}
      hasOlderItems={threadSlice?.hasOlder === true}
      onAtTopLoadOlder={() => (threadId ? runtime.sideController.loadOlderHistory(threadId).then(() => undefined) : undefined)}
      onLoadOlderTurnItems={(turnId, cursor) =>
        threadId ? runtime.sideController.loadOlderTurnItems(threadId, turnId, cursor).then(() => undefined) : undefined
      }
      historyLoading={runtime.loading && items.length === 0}
      historyError={items.length === 0 ? resolvedHistoryError : null}
      historyErrorCode={items.length === 0 ? resolvedHistoryErrorCode : null}
      onRetryHistory={() => void runtime.loadSideThread(true)}
      missingThreadError={items.length === 0 && runtime.missingState.missing ? runtime.missingState.reason : null}
      missingThreadChecking={runtime.missingState.checking}
      onRecheckMissingThread={() => void runtime.handleRecheckMissing()}
      queuedMessages={sideQueueProps.queuedMessages}
      queuedEditRecovery={sideQueueProps.queuedEditRecovery}
      supportsRemoteQueue
      queueSendNowSupported={sideQueueProps.queueSendNowSupported}
      {...queueActionHandlers}
      approvals={approvals}
      questions={questions}
      elicitations={elicitations}
      dockRequestOrder={dockRequestOrder}
      dockMode={dockMode}
      onDockModeChange={setDockMode}
      onCheckBlockingStatus={() => runtime.loadSideThread(true)}
      onToggleGoalMode={() => runtime.updateDraft(p => ({ ...p, goalMode: !p.goalMode }))}
      onClearGoalMode={() => runtime.updateDraft(p => ({ ...p, goalMode: false }))}
      {...dockActionHandlers}
      {...runtime.draft}
      {...draftAndFileHandlers}
      onOpenBrowser={path => sideLocalFileMenu.openBrowser(path)}
      getFileMenuOptions={sideLocalFileMenu.getFileMenuOptions}
      prefetchFileContextMenu={sideLocalFileMenu.prefetchFileContextMenu}
      composerText={runtime.draft.text}
      composerEditorHandleRef={editorHandleRef}
      onQuoteMessage={handleSideQuoteMessage}
      onRegisterExpandComposerForQuote={handleRegisterExpandComposerForQuote}
      onCopySelection={onCopyText ? text => onCopyText(text) : undefined}
      promptOptimization={sidePromptOpt.promptOptimization}
      onTriggerPromptOptimization={sidePromptOpt.onTriggerPromptOptimization}
      onCancelPromptOptimization={sidePromptOpt.onCancelPromptOptimization}
      onUndoPromptOptimization={sidePromptOpt.onUndoPromptOptimization}
      // 按 6072e9be6 恢复（LP-0120）：仅清空顶部引用栏 quotes，绝不误删上传附件与正文行内短引用 inlineQuotes。
      onClearAllQuotes={() => runtime.updateDraft(clearTopQuotesOnlyFromDraft)}
      compacting={sideCompaction.compacting}
      compactionState={sideCompaction.compactionState}
      canCompact={sideCompactionControl.canCompact}
      compactionDisabled={sideCompactionControl.compactionDisabled}
      compactionOnline={meta.paneOnline}
      compactionCanReload={meta.paneOnline}
      compactionIsClaude={meta.backend === "claude"}
      onTriggerCompaction={sideCompactionHandlers.onTriggerCompaction}
      onCheckCompactionReceipt={sideCompactionHandlers.onCheckCompactionReceipt}
      onReloadCompaction={sideCompactionHandlers.onReloadCompaction}
      onManualUnlockCompaction={sideCompactionHandlers.onManualUnlockCompaction}
      connected={meta.paneOnline}
      sideExpiredMode={meta.sideExpiredMode}
      externalWriter={threadSlice?.externalWriter === true}
      externalWriterDescription={sideOwnership.description}
      canReleaseExternalWriter={sideOwnership.canRelease}
      externalWriterReleaseConfirmDescription={sideOwnership.releaseConfirmDescription}
      externalWriterRetrying={sideOwnership.retrying}
      externalWriterReleasing={sideOwnership.releasing}
      onRetryExternalWriter={sideOwnership.onRetry}
      onReleaseExternalWriter={sideOwnership.onRelease}
      pendingReceipts={combinedSidePendingReceipts}
      onCheckPendingReceipt={r => void composer.pollPendingReceipt(ownerKey, r.id, { threadId })}
      onGiveUpPendingReceipt={() => void composer.abandonPendingReceipt(ownerKey)}
      // 按 6072e9be6 基线对齐（composer-view-model.js:842）：向侧边会话上下文圆环及「+」/「/」压缩菜单透传当前侧边线程 tokenUsage，避免显示空态 "—"。
      contextWindowInfo={(rawThread?.tokenUsage as ContextWindowUsageInput | null | undefined) ?? null}
      composerMetrics={composerMetrics}
      instanceDisplayName={meta.instanceDisplayName}
      models={models}
      selectedModelId={meta.selectedModelId}
      onModelChange={meta.setSelectedModelId}
      reasoningEffort={meta.reasoningEffort}
      onReasoningEffortChange={meta.setReasoningEffort}
      onSubmitPrompt={payload => void handleSubmitPrompt(payload)}
      onStopRun={handleStopRun}
      createPromptEditor={createPromptEditor}
      showUserMessageNavRail={false}
      onCopyMessageText={text => onCopyText?.(text)}
      onCopyCode={code => onCopyText?.(code)}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      className="min-h-0 min-w-0 flex-1"
    />
  );
}
