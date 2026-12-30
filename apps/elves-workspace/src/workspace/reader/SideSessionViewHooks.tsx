import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { coreStateStore, getNativeConnectionVersion } from "../../protocol/core/state";
import { workspaceStores } from "../../stores";
import {
  type ReceiptTargetViewSlice,
  buildReceiptTargetKey,
  buildReceiptTargetViewSlice,
  isReceiptSending,
  sideReceiptOwnerKey,
  useReceiptStore,
} from "../../stores/receiptStore";
import type { ComposerMetricsSnapshot } from "../conversation/composerFooterHelpers";
import type { SlashAutocompleteItem } from "../conversation/composerAutocompleteModel";
import {
  EMPTY_SLASH_AUTOCOMPLETE_ITEMS,
  type InstanceModelCatalogEntry,
  type SideSkillsCatalogParams,
  type SkillCatalogUiState,
  buildComposerModelCatalogMeta,
  buildFastModeControllerDeps,
  isFastModeCapabilitiesEnabled,
  makeSkillCatalogUiState,
  mapSkillCatalogEntriesToSlashItems,
  peekInstanceModelCatalog,
  peekMappedSkillCatalogItems,
  resolveSideSkillsScope,
  runInstanceFastCatalogLoad,
  runSideSkillsLoad,
  subscribeInstanceModelCatalog,
  subscribeSkillCatalogScopeUpdates,
} from "../conversation/composerCatalogHelpers";
import { resolveThreadCompactionControlState } from "../conversation/compactionControl";
import { areDraftContentsEqual } from "../conversation/composerModel";
import type { ComposerModelCapability, ConversationBackend, PendingReceiptItem, PromptComposerFastModeState, PromptEditorHandle } from "../conversation/index";
import {
  type PanePromptOptimizationContext,
  type PromptOptimizationRunnerViewState,
  buildPanePromptOptimizationViewProps,
  createPanePromptOptimizationRunner,
} from "../conversation/promptOptimizationState";
import type { AuthControllerState } from "../runtime/authController";
import {
  type ComposerController,
  type ComposerDraftPayload,
  type ExtendedFailedInputRecoveryRecord,
  canRestoreFailedRecovery,
  isComposerDraftEmpty,
  isMatchingSubmittedPendingDraft,
} from "../runtime/composerController";
import type { RuntimeTransport } from "../runtime/runtimeTransport";
import { buildSideSessionMetricsInput } from "../runtime/sidePresenceManager";
import {
  createFastModeController,
  createSessionMetricsController,
  formatPromptOptimizationAppliedNotice,
  formatPromptOptimizationFailureNotice,
  isPromptOptimizationThreadReadOnly,
  resolveComposerFastModeView,
  resolveScopedThreadFastOverride,
  useExternalOwnershipActions,
} from "../useWorkspaceRootAux";
import { EMPTY_COMPOSER_DRAFT } from "../workspaceViewProjectors";
import { type SideSessionViewProps, createSideCompactionHandlers, projectSideCompactionState, type useSideSessionMeta } from "./SideSessionViewParts";

/** 按 6072e9be6 恢复（LP-0113）并补齐 UI-042③：侧边会话独立提示词优化与零抢焦守卫，消费 `/` 待优化正文并在 applyDraft 同步刷新 ctxRef.current.draft。 */
export function useSidePromptOptimization(ctx: PanePromptOptimizationContext) {
  const [view, setView] = useState<PromptOptimizationRunnerViewState>({ status: "idle", canUndo: false });
  const ctxRef = useRef<PanePromptOptimizationContext>(ctx);
  ctxRef.current = {
    ...ctx,
    onConsumePendingSlashText: nextText => {
      ctxRef.current = {
        ...ctxRef.current,
        draft: { ...ctxRef.current.draft, text: nextText },
      };
    },
    applyDraft: next => {
      ctxRef.current = {
        ...ctxRef.current,
        draft: {
          ...ctxRef.current.draft,
          text: next.text,
          skills: next.skills,
          fileMentions: next.fileMentions,
          inlineQuotes: next.inlineQuotes,
        },
      };
      ctx.applyDraft(next);
    },
    onViewChange: setView,
  };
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
type SideReceiptOwnerLike = ReceiptTargetViewSlice | undefined;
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
    deviceReadOnly: authState.readOnly,
    isThreadDeleted: tid => workspaceStores.sidebar.getState().isThreadDeleted(tid, authState.deviceId || undefined),
    isThreadReadOnly: tid => isPromptOptimizationThreadReadOnly(tid, authState.readOnly),
    hasPendingReceiptForThread: tid =>
      Boolean(useReceiptStore.getState().getPendingForTarget(sideReceiptOwnerKey(tid), buildReceiptTargetKey({ threadId: tid }))),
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
  readonly sideDraftDirtyRef?: MutableRefObject<boolean>;
  readonly onClearMatched: () => void;
}): void {
  const { composer, ownerKey, threadId, sideDraftRef, sideDraftDirtyRef, onClearMatched } = params;
  const clearRef = useRef(onClearMatched);
  clearRef.current = onClearMatched;
  useEffect(() => {
    return composer.subscribeSubmittedDraftClear(cleared => {
      if (cleared.ownerKey !== ownerKey || cleared.creating || !threadId || cleared.threadId !== threadId) return;
      const matchesSubmitted = !cleared.submittedDraft || isMatchingSubmittedPendingDraft(sideDraftRef.current, cleared.submittedDraft);
      const matchesStalePreSend =
        !sideDraftDirtyRef?.current && Boolean(cleared.stalePreSendDraft) && areDraftContentsEqual(sideDraftRef.current, cleared.stalePreSendDraft!);
      if (!matchesSubmitted && !matchesStalePreSend) return;
      clearRef.current();
    });
  }, [composer, ownerKey, sideDraftDirtyRef, sideDraftRef, threadId]);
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

/** 合并侧边会话待确认回执与失败发送恢复项，供 SideSessionView 统一交给停靠区渲染。 */
export function useSideCombinedPendingReceipts(params: {
  readonly composer: SideSessionViewProps["composer"];
  readonly threadId: string;
  readonly authScope: string;
  readonly readOnly: boolean;
  readonly sending: boolean;
  readonly busy: boolean;
  readonly pendingReceipts: readonly PendingReceiptItem[];
  readonly currentDraft: ComposerDraftPayload;
  readonly onApplyDraft: (nextDraft: ComposerDraftPayload) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): readonly PendingReceiptItem[] {
  const sideFailedRecoveryItems = useSideFailedRecoveries({
    composer: params.composer,
    threadId: params.threadId,
    authScope: params.authScope,
    readOnly: params.readOnly,
    sending: params.sending,
    busy: params.busy,
    hasPending: params.pendingReceipts.length > 0,
    currentDraft: params.currentDraft,
    onApplyDraft: params.onApplyDraft,
    onNotice: params.onNotice,
  });
  return useMemo(
    () => (sideFailedRecoveryItems.length > 0 ? [...params.pendingReceipts, ...sideFailedRecoveryItems] : params.pendingReceipts),
    [params.pendingReceipts, sideFailedRecoveryItems],
  );
}

/** 订阅并组装侧边面板当前目标的回执与活动态视图投影，避免主组件膨胀并保持目标隔离。 */
export function useSideReceiptOwner(
  ownerKey: string,
  threadId: string,
  fallbackId: string,
): { readonly sideTargetKey: string; readonly receiptOwner: ReceiptTargetViewSlice | undefined } {
  // 必须直接通过 use* 标识符调用 useReceiptStore，禁止改为 workspaceStores.receipt(...) 成员表达式：
  // 1) 生产构建启用 React Compiler 1.0，非 use* 成员调用会被误判为普通函数并包进条件缓存分支，
  //    二次渲染参数未变时跳过 3 次 Hook 调用触发 React #310（Rendered fewer hooks than expected），在无 ErrorBoundary 时导致整页白屏；
  // 2) 直接导入 receiptStore 也可避免单文件打包场景下 stores/index.ts 循环初始化导致 workspaceStores.receipt 为 undefined。
  const rawReceiptOwner = useReceiptStore(state => state.owners[ownerKey]);
  const sideTargetKey = useMemo(() => buildReceiptTargetKey({ threadId: threadId || fallbackId }), [fallbackId, threadId]);
  const sideTargetPending = useReceiptStore(state => state.getPendingForTarget(ownerKey, sideTargetKey));
  const sideTargetActivity = useReceiptStore(state => state.getActivityForTarget(ownerKey, sideTargetKey));
  const receiptOwner = useMemo<ReceiptTargetViewSlice | undefined>(
    () =>
      buildReceiptTargetViewSlice({
        ownerKey,
        rawOwner: rawReceiptOwner,
        pending: sideTargetPending,
        activities: sideTargetActivity,
        confirmedMessages: threadId ? useReceiptStore.getState().getConfirmedMessagesForThread(ownerKey, threadId) : rawReceiptOwner?.confirmedMessages,
      }),
    [ownerKey, rawReceiptOwner, sideTargetActivity, sideTargetPending, threadId],
  );
  return { sideTargetKey, receiptOwner };
}

/**
 * 用户要求（UI-042②）：侧边会话输入 `/` 时展示当前会话所属实例与工作目录可用 Skill，
 * 按 (backend, instanceId, cwd) 复用并静默预热共享 Skill 缓存（paneScope: true），更新与失败期间保留已有目录。
 */
export function useSideSkillsCatalog(params: SideSkillsCatalogParams): {
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly loadingSkills: boolean;
  readonly slashErrorMessage: string;
  readonly onRefreshAntigravityCatalog: () => void;
} {
  const scope = resolveSideSkillsScope(params);
  const { primaryKey, fallbackKey, syncKey } = scope;
  const [skillState, setSkillState] = useState<SkillCatalogUiState>(() =>
    makeSkillCatalogUiState(
      primaryKey,
      peekMappedSkillCatalogItems(params.composer, primaryKey, fallbackKey, params.backend) ?? EMPTY_SLASH_AUTOCOMPLETE_ITEMS,
    ),
  );
  const [invalidationRev, setInvalidationRev] = useState(0);
  const lastInvalidationRevRef = useRef(0);
  const latestRef = useRef({ params, scope });

  useLayoutEffect(() => {
    latestRef.current = { params, scope };
  }, [params, scope]);

  useEffect(
    () =>
      subscribeSkillCatalogScopeUpdates(
        params.composer,
        primaryKey,
        fallbackKey,
        () => latestRef.current.params.backend,
        () => setInvalidationRev(v => v + 1),
        setSkillState,
      ),
    [params.composer, fallbackKey, primaryKey],
  );

  useEffect(() => {
    const force = invalidationRev !== lastInvalidationRevRef.current;
    lastInvalidationRevRef.current = invalidationRev;
    return runSideSkillsLoad(latestRef.current.params, latestRef.current.scope, force, setSkillState);
  }, [params.composer, syncKey, invalidationRev]);

  const onRefreshAntigravityCatalog = useCallback(() => {
    const { params: cur, scope: curScope } = latestRef.current;
    const loadSkillsFn = cur.composer?.loadSkills;
    if (cur.backend !== "antigravity" || !cur.paneOnline || cur.isReadOnly || !cur.threadId || typeof loadSkillsFn !== "function") return;
    void loadSkillsFn({
      backend: "antigravity",
      instanceId: cur.instanceId,
      threadId: cur.threadId,
      ...(curScope.effectiveCwd ? { cwd: curScope.effectiveCwd } : {}),
      paneScope: true,
      interactive: true,
      background: false,
      forceReload: true,
    })
      .then(snap => {
        const mapped = mapSkillCatalogEntriesToSlashItems(snap.skills ?? [], "antigravity");
        setSkillState(prev => (prev.scopeKey === curScope.primaryKey ? makeSkillCatalogUiState(curScope.primaryKey, mapped) : prev));
      })
      .catch(() => {});
  }, []);

  const scopeMatches = skillState.scopeKey === primaryKey;
  return {
    slashItems: scopeMatches ? skillState.items : EMPTY_SLASH_AUTOCOMPLETE_ITEMS,
    loadingSkills: scopeMatches ? skillState.loading : false,
    slashErrorMessage: scopeMatches ? skillState.errorMessage : "",
    onRefreshAntigravityCatalog,
  };
}

interface SideFastModeParams {
  readonly composer: ComposerController;
  readonly authScope: string;
  readonly capabilities: AuthControllerState["capabilities"];
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId: string;
  readonly selectedModelId: string;
  readonly models: readonly ComposerModelCapability[];
  readonly threadFastMode: boolean | undefined;
  readonly visible: boolean;
  readonly connected: boolean;
  readonly readOnly: boolean;
  readonly busySending: boolean;
  readonly hasPendingReceipt: boolean;
  readonly onReloadThread: (threadId: string) => Promise<unknown>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

/**
 * 用户要求（UI-017）：侧边 Codex 会话接入与主会话一致的 Fast 模式开关与原因反馈，
 * 复用 resolveComposerFastModeView 与 createFastModeController，隔离侧边写入锁与线程状态。
 */
export function useSideFastMode(params: SideFastModeParams): {
  readonly fastMode: PromptComposerFastModeState | null;
  readonly onToggleFastMode: (nextEnabled: boolean) => void;
} {
  const fastSupported = isFastModeCapabilitiesEnabled(params.backend, params.capabilities);
  const [catalogState, setCatalogState] = useState<InstanceModelCatalogEntry>(() =>
    peekInstanceModelCatalog(params.composer, params.instanceId, params.backend, fastSupported),
  );
  const [catalogRev, setCatalogRev] = useState(0);
  const [threadFastOverride, setThreadFastOverride] = useState<{ readonly scope: string; readonly threadId: string; readonly enabled: boolean } | null>(null);
  const [fastLoading, setFastLoading] = useState(false);
  const [connVer, setConnVer] = useState<number>(() => getNativeConnectionVersion());
  const fastContextRef = useRef<SideFastModeParams>(params);
  const fastCtrlRef = useRef<ReturnType<typeof createFastModeController> | null>(null);

  useLayoutEffect(() => {
    fastContextRef.current = params;
    if (!fastCtrlRef.current) {
      let ctrl!: ReturnType<typeof createFastModeController>;
      ctrl = createFastModeController(
        buildFastModeControllerDeps({
          getContext: () => {
            const cur = fastContextRef.current;
            return {
              authScope: cur.authScope,
              backend: cur.backend,
              instanceId: cur.instanceId,
              creating: false,
              threadId: cur.threadId || null,
              modelId: cur.selectedModelId,
              nativeConnectionVersion: getNativeConnectionVersion(),
              busySending: cur.busySending,
              hasPendingReceipt: cur.hasPendingReceipt,
            };
          },
          getComposer: () => fastContextRef.current.composer,
          onApplyThreadFast: (tid, enabled) => {
            setThreadFastOverride({ scope: fastContextRef.current.authScope, threadId: tid, enabled });
            workspaceStores.threadLive.getState().ingestThreadMeta(tid, { fastMode: enabled });
          },
          onReloadThread: tid => fastContextRef.current.onReloadThread(tid),
          onWritingChange: () => setFastLoading(ctrl.isWritingForCurrent()),
          showNotice: (msg, isErr) => fastContextRef.current.onNotice?.(msg, isErr),
        }),
      );
      fastCtrlRef.current = ctrl;
    }
  }, [params]);

  const resetKey = `${params.authScope}|${params.instanceId}|${params.threadId}|${String(params.threadFastMode)}`;
  useEffect(() => {
    setThreadFastOverride(null);
    setFastLoading(Boolean(fastCtrlRef.current?.isWritingForCurrent()));
  }, [resetKey]);

  useEffect(() => {
    if (!fastSupported || !params.instanceId) return;
    return subscribeInstanceModelCatalog(params.composer, params.instanceId, () => setCatalogRev(v => v + 1));
  }, [params.composer, fastSupported, params.instanceId]);

  const loadKey = `${fastSupported ? 1 : 0}|${params.authScope}|${params.backend}|${params.instanceId}|${params.threadId}|${params.visible ? 1 : 0}|${params.connected ? 1 : 0}`;
  useEffect(() => {
    const cur = fastContextRef.current;
    return runInstanceFastCatalogLoad({
      composer: cur.composer,
      backend: cur.backend,
      instanceId: cur.instanceId,
      threadId: cur.threadId,
      visible: cur.visible,
      connected: cur.connected,
      fastSupported,
      setCatalogState,
    });
  }, [params.composer, fastSupported, loadKey, catalogRev]);

  useEffect(() => {
    const syncConnVer = () => setConnVer(getNativeConnectionVersion());
    syncConnVer();
    return coreStateStore.subscribe(syncConnVer);
  }, []);

  const matched = catalogState.instanceId === params.instanceId;
  const modelCatalog = buildComposerModelCatalogMeta(matched ? catalogState.snap : null, params.models, matched ? catalogState.error : "");
  const preference = resolveScopedThreadFastOverride({
    authScope: params.authScope,
    selectedThreadId: params.threadId || null,
    override: threadFastOverride,
    fallback: params.threadFastMode,
  });
  const fastView = resolveComposerFastModeView({
    capabilities: params.capabilities,
    backend: params.backend,
    creating: false,
    selectedThreadId: params.threadId || null,
    selectedModelId: params.selectedModelId,
    modelCatalog,
    fastOwner: JSON.stringify([params.authScope, params.instanceId, connVer]),
    preference,
    writing: fastLoading,
    connected: params.connected,
    readOnly: params.readOnly,
    busySending: params.busySending,
    hasPendingReceipt: params.hasPendingReceipt,
  });

  const onToggleFastMode = useCallback(
    (nextEnabled: boolean) => {
      if (!fastView.state || fastView.state.disabled || fastLoading) return;
      void fastCtrlRef.current?.toggle({ nextEnabled, supported: fastView.supported, canDisable: fastView.canDisable });
    },
    [fastLoading, fastView],
  );

  return { fastMode: fastView.state, onToggleFastMode };
}
