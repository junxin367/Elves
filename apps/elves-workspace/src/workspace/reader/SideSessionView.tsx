import { type ComponentType, type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ScrollAnchorController } from "../../engines/virtual/index";
import { type ReceiptTargetViewSlice, buildReceiptTargetKey, isThreadSliceActive, sideReceiptOwnerKey, workspaceStores } from "../../stores";
import { selectThreadTokenUsageVersion, useThreadLiveStore } from "../../stores/threadLiveStore";
import { useThreadStructure } from "../../stores/threadStructure";
import type { ContextWindowUsageInput } from "../conversation/composerFooterHelpers";
import type { ConversationDockStageOptionalExtras } from "../conversation/ConversationDockStage";
import { applyScheduledPromptSpacing } from "../conversation/prosemirrorPromptBridge";
import { useSyncAcceptedQueueMessages } from "../conversation/useSyncAcceptedQueueMessages";
import {
  type ApprovalDockMode,
  ConversationPane,
  type ConversationPaneProps,
  type PromptEditorHandle,
  type PromptSubmitPayload,
  type QueueDisplayItem,
  createConversationPaneIdentity,
} from "../conversation/index";
import type { ApprovalController } from "../runtime/approvalController";
import type { AuthControllerState } from "../runtime/authController";
import type { ComposerDraftPayload } from "../runtime/composerController";
import { type ConversationController, createConversationController } from "../runtime/conversationController";
import type { RuntimeServerEvent } from "../runtime/runtimeTransport";
import { executeQueuedMessageWithdrawToDraft } from "../useWorkspaceRootAux";
import {
  EMPTY_COMPOSER_DRAFT,
  inferConversationBackend,
  projectDockEntries,
  projectPendingReceipts,
  projectQueuedMessages,
  projectSideTranscriptItems,
  readNonEmptyString,
  resolveApprovalsAllowed,
} from "../workspaceViewProjectors";
import { type SessionSlidePreloadHandle, createSessionSlidePreloadHandle } from "./sessionSlidePreload";
import {
  type SideSessionViewProps,
  buildSidePromptOptContext,
  buildSideTabStateSyncPayload,
  clearTopQuotesOnlyFromDraft,
  createReaderControllerTransport,
  createSideCompactionHandlers,
  createSideDockActionHandlers,
  createSideDraftAndFileHandlers,
  findSideHydrateToolTarget,
  maybeReturnSideDetachedToLiveTail,
  notifySideQueueOutcome,
  openSideFullPageWithFocusPolicy,
  projectSideCompactionState,
  resolveSideCanQuote,
  resolveSideQueuePanelProps,
  selectSideRecallableQueuedMessage,
  shouldAutoMarkSidePaneRead,
  useSideAuxiliaryControllers,
  useSideCombinedPendingReceipts,
  useSideCompactionControls,
  useSidePaneInitialFocus,
  useSidePanePresenceAndFocus,
  useSidePromptOptimization,
  useSideSendingState,
  useSideSessionDraft,
  useSideSessionMeta,
  useSideSlideInitialPreload,
  useSideSubmittedDraftClear,
  useSideThreadLoader,
} from "./SideSessionViewParts";
import { useSideReceiptOwner } from "./SideSessionViewHooks";
import { useSideQuoteMessageHandler, useSideScheduledAndFileBindings, useSideSessionOverlayState } from "./useSideSessionBindings";

export {
  type SideSessionViewProps,
  buildSideTabStateSyncPayload,
  clearTopQuotesOnlyFromDraft,
  createSideCompactionHandlers,
  createSideQuoteMessageHandler,
  openSideFullPageWithFocusPolicy,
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
type SideReceiptOwner = ReceiptTargetViewSlice | undefined;
type SideSessionMeta = ReturnType<typeof useSideSessionMeta>;

interface SideControllerBridge {
  readonly getPaneOnline: () => boolean;
  readonly getIsReadOnly: () => boolean;
  readonly getAuthScope: () => string;
  readonly getScopeKey: () => string;
  readonly syncRuntimeFlags: (paneOnline: boolean, isReadOnly: boolean) => void;
  readonly syncOuterProps: (next: {
    readonly authScope: string;
    readonly scopeKey: string;
    readonly onSyncSideState?: SideSessionViewProps["onSyncSideState"];
    readonly onHistoryCommitted?: SideSessionViewProps["onHistoryCommitted"];
    readonly deferContentMount: boolean;
    readonly transportConnected: boolean;
    readonly authReadOnly: boolean;
  }) => void;
  readonly emitThreadRead: (threadId: string) => void;
  readonly emitHistoryCommitted: (threadId: string) => boolean;
}

function createSideControllerBridge(initial: {
  readonly paneOnline: boolean;
  readonly isReadOnly: boolean;
  readonly authScope: string;
  readonly scopeKey: string;
  readonly onSyncSideState?: SideSessionViewProps["onSyncSideState"];
  readonly onHistoryCommitted?: SideSessionViewProps["onHistoryCommitted"];
}): SideControllerBridge {
  let paneOnline = initial.paneOnline;
  let isReadOnly = initial.isReadOnly;
  let authScope = initial.authScope;
  let scopeKey = initial.scopeKey;
  let onSyncSideState = initial.onSyncSideState;
  let onHistoryCommitted = initial.onHistoryCommitted;
  return {
    getPaneOnline: () => paneOnline,
    getIsReadOnly: () => isReadOnly,
    getAuthScope: () => authScope,
    getScopeKey: () => scopeKey,
    syncRuntimeFlags: (nextOnline, nextReadOnly) => {
      paneOnline = nextOnline;
      isReadOnly = nextReadOnly;
    },
    syncOuterProps: next => {
      authScope = next.authScope;
      scopeKey = next.scopeKey;
      onSyncSideState = next.onSyncSideState;
      onHistoryCommitted = next.onHistoryCommitted;
      if (next.deferContentMount) {
        paneOnline = next.transportConnected;
        isReadOnly = next.authReadOnly;
      }
    },
    emitThreadRead: tid => {
      onSyncSideState?.(tid, { unread: false, hasUnreadTurn: false }, "pane", scopeKey);
    },
    emitHistoryCommitted: tid => onHistoryCommitted?.(tid) ?? false,
  };
}

function createSideSlideController(params: {
  readonly transport: SideSessionViewProps["transport"];
  readonly paneId: string;
  readonly threadId: string;
  readonly authReadOnly: boolean;
  readonly fallbackBackend: SideSessionViewProps["fallbackBackend"];
  readonly fallbackInstanceId: string;
  readonly sideEphemeral?: boolean;
  readonly bridge: SideControllerBridge;
}): ConversationController {
  const { transport, paneId, threadId, authReadOnly, fallbackBackend, fallbackInstanceId, sideEphemeral, bridge } = params;
  const initialRaw = threadId ? (workspaceStores.threadLive.getState().byThreadId[threadId]?.thread as Record<string, unknown> | undefined) : undefined;
  const rawKind = readNonEmptyString(initialRaw?.backend) ?? readNonEmptyString(initialRaw?.sessionType);
  const initialBackend = rawKind ? inferConversationBackend(rawKind, threadId) : fallbackBackend;
  const initialInstanceId = readNonEmptyString(initialRaw?.instanceId) ?? fallbackInstanceId;
  const isEphemeral = initialRaw?.ephemeral !== false && sideEphemeral !== false;
  return createConversationController({
    transport: createReaderControllerTransport(transport, {
      isReadOnly: bridge.getIsReadOnly,
      getAuthScope: bridge.getAuthScope,
    }),
    paneKind: "side",
    paneId,
    initialThreadId: threadId || null,
    backend: initialBackend,
    instanceId: initialInstanceId,
    // 按 6072e9be6 恢复（LP-0552）：向侧边控制器透传真实 ephemeral 标记，持久侧边 410 进入 missing_error 占位态而非 SIDE_EXPIRED。
    ephemeral: isEphemeral,
    capabilityOverrides: { readOnly: authReadOnly },
    // 按 6072e9be6 恢复（LP-0028）：旧位置 assets/harness/features/messages/user-content.js:363,407；
    // 侧边控制器内部已读上报按当前侧边面板所属后端独立判活，且成功后同步清除侧边标签未读状态。
    isBackendOnline: bridge.getPaneOnline,
    onThreadRead: bridge.emitThreadRead,
    onHistoryCommitted: bridge.emitHistoryCommitted,
  });
}

interface SharedSideSlideRuntime {
  readonly paneId: string;
  readonly sideController: ConversationController;
  readonly preloadHandle: SessionSlidePreloadHandle;
  readonly loadSideThread: (force?: boolean) => Promise<void>;
  readonly bridge: SideControllerBridge;
}

/** 侧边会话控制器、独立草稿、在线租约、自动已读与状态同步生命周期 Hook。 */
function useSideSessionRuntime(params: {
  readonly props: SideSessionViewProps;
  readonly shared: SharedSideSlideRuntime;
  readonly meta: SideSessionMeta;
  readonly threadSlice: SideThreadSlice;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly isRunning: boolean;
  readonly scrollAnchorRef: MutableRefObject<ScrollAnchorController | null>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
}) {
  const { props, shared, meta, threadSlice, rawThread, isRunning, scrollAnchorRef, editorHandleRef } = params;
  const { paneId, sideController, preloadHandle, loadSideThread: sharedLoadSideThread, bridge } = shared;
  const { context, composer, sidePresence, authState, onSyncSideState, onRegisterSidePane } = props;
  const { scopeKey, threadId, visible, tab } = context;
  const { isEphemeral, isReadOnly, paneOnline, hasUnread } = meta;
  const hasTurns = Boolean(threadSlice?.turns && threadSlice.turns.length > 0);
  const externalWriter = threadSlice?.externalWriter === true;

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const paneOnlineRef = useRef(paneOnline);
  paneOnlineRef.current = paneOnline;
  bridge.syncRuntimeFlags(paneOnline, isReadOnly);
  // 按 6072e9be6 恢复（LP-0023 / LP-0684）：经 ref 持有外部回调并按签名去重，彻底阻断回调引用变化触发 React #185 死循环。
  const onSyncSideStateRef = useRef(onSyncSideState);
  onSyncSideStateRef.current = onSyncSideState;
  const onRegisterSidePaneRef = useRef(onRegisterSidePane);
  onRegisterSidePaneRef.current = onRegisterSidePane;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const lastTabStateSignatureRef = useRef("");

  useEffect(() => {
    lastTabStateSignatureRef.current = "";
  }, [threadId]);

  useEffect(() => {
    sideController.syncPaneBackend(meta.backend, meta.instanceId, isEphemeral);
  }, [isEphemeral, meta.backend, meta.instanceId, sideController]);

  const { draft, draftDirtyRef, updateDraft, clearDraft, flushDraftNow, setDraftComposing } = useSideSessionDraft(composer, threadId);
  const { loading, errorMessage, errorCode, missingState, loadSideThread, handleRecheckMissing } = useSideThreadLoader({
    threadId,
    visible,
    hasTurns,
    isEphemeral,
    rawThread,
    authScope: authState.authScope,
    paneOnlineRef,
    sideController,
    preloadHandle,
    loadSideThread: sharedLoadSideThread,
  });
  const missingRef = useRef(missingState.missing);
  missingRef.current = missingState.missing;

  useSidePanePresenceAndFocus({
    paneId,
    threadId,
    visible,
    isReadOnly,
    skipInitialFocus: true,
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

  const liveStatus = threadSlice?.status;
  const sideStateSync = useMemo(
    () =>
      buildSideTabStateSyncPayload({
        threadId,
        rawThread,
        liveStatus,
        isRunning,
        tabTitle: tab.title,
        paneOnline,
        missing: missingState.missing || missingState.checking,
        externalWriter,
        composerReady: !isReadOnly,
      }),
    [externalWriter, isReadOnly, isRunning, liveStatus, missingState.checking, missingState.missing, paneOnline, rawThread, tab.title, threadId],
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
    draftDirtyRef,
    updateDraft,
    clearDraft,
    flushDraftNow,
    setDraftComposing,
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
  const { context, composer, approval, authState, copyCommands, onCopyText, onNotice } = props;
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
  useSideSubmittedDraftClear({
    composer,
    ownerKey,
    threadId,
    sideDraftRef,
    sideDraftDirtyRef: runtime.draftDirtyRef,
    onClearMatched: () => {
      setEditingQueued(false);
      setQueueInsertBeforeIds([]);
      runtime.clearDraft();
    },
  });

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
        if (accepted.action === "createScheduledMessage" && threadId) {
          void props.scheduledMessages?.reloadScheduledMessages(threadId, { allowNonSelectedThread: true }).catch(() => {});
        }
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
      runtime.flushDraftNow({ resetComposing: true });
      let outcome;
      try {
        outcome = await composer.submitMessage({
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
      } catch (submitError) {
        const msg = submitError instanceof Error && submitError.message ? submitError.message : "消息发送失败";
        onNotice?.(msg, true);
        return;
      }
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
          hasActiveReceipt: () => Boolean(threadId && workspaceStores.receipt.getState().getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId }))),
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
    onCopyRecoveryDraft: (draftText: string) => {
      if (copyCommands) void copyCommands.copyPlainText(draftText);
      else onCopyText?.(draftText);
    },
    onResumeQueuedEdit: (editId: string) => void approval.resumePendingQueuedMessageEdit(ownerKey, threadId, editId),
    onDismissQueuedEdit: (editId: string) => void approval.dismissQueuedMessageEdit(ownerKey, threadId, editId),
    onManualUnlockQueuedEdit: (editId: string) => void approval.manualUnlockQueuedMessageEdit(ownerKey, threadId, editId),
  };

  return { handleSubmitPrompt, handleStopRun, queueActionHandlers };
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
        // 持久侧边（ephemeral: false）开放目标模式能力，临时侧边（ephemeral: true）保持禁用；缺失/重查期间同步锁定为只读；审批与后台任务提示按本面板所属会话独立判定。
        capabilityOverrides: {
          readOnly: isReadOnly || isMissing,
          canUseGoalAndSchedule: !isEphemeral,
          canApprove: sideCanApprove,
          canQuote: canSideQuote,
          backgroundTasksIndicator: true,
        },
      }),
    [backend, canSideQuote, instanceId, isEphemeral, isMissing, isReadOnly, paneId, sideCanApprove, threadId],
  );
  const sideConfirmed = threadSlice?.windowMode === "detached" ? undefined : receiptOwner?.confirmedMessages;
  const items = useMemo(
    () => projectSideTranscriptItems(threadSlice, sideConfirmed, { backend, threadId, cwd: threadCwd, threadRunning: isRunning }),
    [backend, isRunning, sideConfirmed, threadCwd, threadId, threadSlice],
  );
  // 用户要求（2026-12-23）：侧边会话与主会话一致，透传 threadId、activeReceipt 与 confirmedMessages，
  // 使已受理并进入侧边正文的 Claude 引导立即从排队区移除。
  const queuedMessages = useMemo(
    () =>
      projectQueuedMessages(threadSlice?.queue.messages, {
        threadId,
        activeReceipt: receiptOwner?.pending ?? null,
        confirmedMessages: receiptOwner?.confirmedMessages,
      }),
    [receiptOwner?.confirmedMessages, receiptOwner?.pending, threadId, threadSlice?.queue.messages],
  );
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
  const { sideCompaction, sideCompactionControl, sideCompactionHandlers } = useSideCompactionControls({
    authState,
    threadSlice,
    backend,
    instanceId,
    threadId,
    readOnly: isReadOnly || isMissing || Boolean(meta.sideExpiredMode) || externalWriter,
    paneOnline: meta.paneOnline,
    isRunning,
    receiptOwner,
    hasPendingReceipts: pendingReceipts.length > 0,
    sideController: runtime.sideController,
    loadSideThread: runtime.loadSideThread,
    onNotice,
  });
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
function useSideSessionCoreState({
  props,
  shared,
  threadId,
  rawThread,
  threadSlice,
  tokenUsageVersion,
  scrollAnchorRef,
  editorHandleRef,
}: {
  readonly props: SideSessionViewProps;
  readonly shared: SharedSideSlideRuntime;
  readonly threadId: string;
  readonly rawThread: Record<string, unknown> | undefined;
  readonly threadSlice: ReturnType<typeof workspaceStores.threadLive.getState>["byThreadId"][string] | undefined;
  readonly tokenUsageVersion: number;
  readonly scrollAnchorRef: { current: ScrollAnchorController | null };
  readonly editorHandleRef: { current: PromptEditorHandle | null };
}) {
  const { authState, transportConnected, context } = props;
  const { tab } = context;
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
  const runtime = useSideSessionRuntime({ props, shared, meta, threadSlice, rawThread, isRunning, scrollAnchorRef, editorHandleRef });
  const { sideOwnership, composerMetrics } = useSideAuxiliaryControllers({
    props,
    meta,
    threadSlice,
    rawThread,
    isRunning,
    tokenUsageVersion,
    runtime,
    editorHandleRef,
  });
  return { meta, isRunning, runtime, sideOwnership, composerMetrics };
}

export function SideSessionView(props: SideSessionViewProps) {
  const { context, transport, authState, transportConnected, fallbackBackend, fallbackInstanceId, onSyncSideState, onHistoryCommitted } = props;
  const { scopeKey, threadId, visible, tab, deferContentMount = false } = context;
  const paneId = `side-pane-${threadId || tab.id}`;
  const [preloadHandle] = useState(createSessionSlidePreloadHandle);
  const [initialDefaults] = useState(() => ({
    backend: fallbackBackend,
    instanceId: fallbackInstanceId,
    ephemeral: tab.sideSessionData?.ephemeral,
  }));
  const [bridge] = useState(() =>
    createSideControllerBridge({
      paneOnline: transportConnected,
      isReadOnly: authState.readOnly,
      authScope: authState.authScope ?? "",
      scopeKey,
      onSyncSideState,
      onHistoryCommitted,
    }),
  );

  useLayoutEffect(() => {
    bridge.syncOuterProps({
      authScope: authState.authScope ?? "",
      scopeKey,
      onSyncSideState,
      onHistoryCommitted,
      deferContentMount,
      transportConnected,
      authReadOnly: authState.readOnly,
    });
  }, [authState.authScope, authState.readOnly, bridge, deferContentMount, onHistoryCommitted, onSyncSideState, scopeKey, transportConnected]);

  const sideController = useMemo(
    () =>
      createSideSlideController({
        transport,
        paneId,
        threadId,
        authReadOnly: authState.readOnly,
        fallbackBackend: initialDefaults.backend,
        fallbackInstanceId: initialDefaults.instanceId,
        sideEphemeral: initialDefaults.ephemeral,
        bridge,
      }),
    [authState.readOnly, bridge, initialDefaults, paneId, threadId, transport],
  );

  useEffect(() => () => sideController.dispose(), [sideController]);

  const loadSideThread = useSideSlideInitialPreload({
    threadId,
    visible,
    authScope: authState.authScope,
    sideSessionEphemeral: tab.sideSessionData?.ephemeral,
    sideController,
    preloadHandle,
  });

  if (deferContentMount) {
    return null;
  }

  return <SideSessionBody props={props} shared={{ paneId, sideController, preloadHandle, loadSideThread, bridge }} />;
}

function SideSessionBody({ props, shared }: { readonly props: SideSessionViewProps; readonly shared: SharedSideSlideRuntime }) {
  const { context, composer, approval, authState, models, isDesktopClient = false, isAndroidContainer = false } = props;
  const { createPromptEditor, copyCommands, onNotice } = props;
  const { threadId, tab, onOpenFile } = context;
  const { paneId } = shared;
  const ownerKey = useMemo(() => sideReceiptOwnerKey(threadId || tab.id), [tab.id, threadId]);

  // 阶段 2-1：侧边会话订阅结构切片，流式输出的正文文字由 MessageTextBubble 独立订阅。
  const threadSlice = useThreadStructure(threadId);
  const tokenUsageVersion = useThreadLiveStore(selectThreadTokenUsageVersion(threadId || null));
  const { sideTargetKey, receiptOwner } = useSideReceiptOwner(ownerKey, threadId, tab.id);
  useSyncAcceptedQueueMessages(ownerKey, threadId, threadSlice?.queue.messages, authState.authEpoch);

  const [dockMode, setDockMode] = useState<ApprovalDockMode>("card");
  const scrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const editorHandleRef = useRef<PromptEditorHandle | null>(null);
  const expandComposerForQuoteRef = useRef<((opts?: { readonly expandApproval?: boolean }) => void) | null>(null);
  const sideDraftRef = useRef<ComposerDraftPayload>(EMPTY_COMPOSER_DRAFT);
  const handleRegisterExpandComposerForQuote = useCallback((fn: ((opts?: { readonly expandApproval?: boolean }) => void) | null) => {
    expandComposerForQuoteRef.current = fn;
  }, []);

  const rawThread = threadSlice?.thread as Record<string, unknown> | undefined;
  const { meta, isRunning, runtime, sideOwnership, composerMetrics } = useSideSessionCoreState({
    props,
    shared,
    threadId,
    rawThread,
    threadSlice,
    tokenUsageVersion,
    scrollAnchorRef,
    editorHandleRef,
  });
  sideDraftRef.current = runtime.draft;
  const sidePromptOpt = useSidePromptOptimization(
    buildSidePromptOptContext({
      props,
      paneId,
      meta,
      threadSlice,
      receiptOwner,
      missing: runtime.missingState.missing || runtime.missingState.checking,
      draft: runtime.draft,
      updateDraft: runtime.updateDraft,
      editorHandleRef,
    }),
  );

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

  // 在审批/问答投影完成后再执行 PC 右侧侧边面板首次聚焦判定，确保存在待处理审批/问答时不抢焦。
  useSidePaneInitialFocus({
    visible: context.visible,
    isReadOnly: meta.isReadOnly,
    hasActiveDock: approvals.length > 0 || questions.length > 0 || elicitations.length > 0,
    editorHandleRef,
  });

  // 用户要求（2026-12-22）：将侧边会话划词浮动条与右键引用接入侧边自身草稿与编辑器，避免缺少 onQuoteMessage 导致无引用菜单。
  const handleSideQuoteMessage = useSideQuoteMessageHandler({
    threadId,
    isReadOnly: meta.isReadOnly,
    canSideQuote,
    sideDraftRef,
    editorHandleRef,
    expandComposerForQuoteRef,
    updateDraft: runtime.updateDraft,
    onNotice,
  });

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
    backend: meta.backend,
    updateDraft: runtime.updateDraft,
    warm: { composer, threadId, instanceId: meta.instanceId, capabilities: authState.capabilities },
    onNotice,
    onOpenFile,
  });
  const { sideLocalFileMenu, sideSupportsScheduled, sideScheduledItems, handleToggleGoalMode, handleCancelScheduledMessage, handleEditScheduledMessage } =
    useSideScheduledAndFileBindings({
      props,
      threadId,
      rawThread,
      meta,
      missing: runtime.missingState.missing,
      sideDraftRef,
      editorHandleRef,
      updateDraft: runtime.updateDraft,
      onOpenFile,
      onNotice,
    });

  const { sideSending, sideSendStatusText } = useSideSendingState({
    composer,
    receiptOwner,
    authScope: authState.authScope,
    threadId,
    isRunning,
    threadSlice,
  });

  const combinedSidePendingReceipts = useSideCombinedPendingReceipts({
    composer,
    threadId,
    authScope: authState.authScope,
    readOnly: meta.isReadOnly,
    sending: sideSending,
    busy: receiptOwner?.activities.busy === true,
    pendingReceipts,
    currentDraft: runtime.draft,
    onApplyDraft: nextDraft => runtime.updateDraft(() => nextDraft),
    onNotice,
  });
  const resolvedHistoryError = runtime.errorMessage || (threadSlice?.historyError ? threadSlice.historyError : null);
  const resolvedHistoryErrorCode = runtime.errorCode || (threadSlice?.historyErrorCode ? threadSlice.historyErrorCode : null);

  const { sideActiveGoal, sideThreadCapabilities, sideHasBackgroundTasks } = useSideSessionOverlayState({
    missing: runtime.missingState.missing,
    checking: runtime.missingState.checking,
    sideExpiredMode: meta.sideExpiredMode,
    paneOnline: meta.paneOnline,
    threadId,
    rawThread,
    sessionCapabilities: authState.capabilities,
  });

  return (
    <SideConversationPane
      pane={pane}
      contentVisible={context.contentVisible !== false}
      items={items}
      hasBackgroundTasks={sideHasBackgroundTasks}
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
      sending={sideSending}
      sendStatusText={sideSendStatusText}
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
      onToggleGoalMode={handleToggleGoalMode}
      onClearGoalMode={() => runtime.updateDraft(p => ({ ...p, goalMode: false }))}
      supportsScheduled={sideSupportsScheduled}
      scheduledMessages={sideScheduledItems}
      onCancelScheduledMessage={handleCancelScheduledMessage}
      onEditScheduledMessage={handleEditScheduledMessage}
      {...dockActionHandlers}
      {...runtime.draft}
      {...draftAndFileHandlers}
      onOpenBrowser={isDesktopClient || isAndroidContainer ? path => sideLocalFileMenu.openBrowser(path) : undefined}
      getFileMenuOptions={sideLocalFileMenu.getFileMenuOptions}
      prefetchFileContextMenu={sideLocalFileMenu.prefetchFileContextMenu}
      {...sideLocalFileMenu.implicitFileRefProps}
      composerText={runtime.draft.text}
      onComposerBlur={() => runtime.flushDraftNow({ resetComposing: true })}
      onComposerCompositionChange={runtime.setDraftComposing}
      composerEditorHandleRef={editorHandleRef}
      onQuoteMessage={handleSideQuoteMessage}
      onRegisterExpandComposerForQuote={handleRegisterExpandComposerForQuote}
      onCopySelection={copyCommands?.copySelection}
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
      scheduledCompactionDisabled={sideCompactionControl.scheduledCompactionDisabled}
      onToggleCompactMode={() =>
        runtime.updateDraft(p => {
          if (!p.scheduledAtMs) return p;
          return p.compactMode ? { ...p, compactMode: false } : applyScheduledPromptSpacing({ ...p, compactMode: true }, p.scheduledAtMs).draft;
        })
      }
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
      onGiveUpPendingReceipt={() => void composer.abandonPendingReceipt(ownerKey, { targetKey: sideTargetKey, threadId })}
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
      onCopyMessageText={copyCommands?.copyMessage}
      onCopyCode={copyCommands?.copyCode}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      className="min-h-0 min-w-0 flex-1"
    />
  );
}
