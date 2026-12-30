import type { MutableRefObject } from "react";
import { type ReceiptTargetViewSlice, workspaceStores } from "../../stores";
import type { ConversationDockStageOptionalExtras } from "../conversation/ConversationDockStage";
import type { ConversationPaneProps, PromptEditorHandle } from "../conversation/index";
import type { ComposerDraftPayload } from "../runtime/composerController";
import { type ConversationController, createConversationController } from "../runtime/conversationController";
import { inferConversationBackend, readNonEmptyString } from "../workspaceViewProjectors";
import type { SessionSlidePreloadHandle } from "./sessionSlidePreload";
import { type SideSessionViewProps, createReaderControllerTransport, type useSideSessionMeta } from "./SideSessionViewParts";

export type SideThreadSlice = ReturnType<typeof workspaceStores.threadLive.getState>["byThreadId"][string] | undefined;
export type SideSessionMeta = ReturnType<typeof useSideSessionMeta>;
export type SideReceiptOwner = ReceiptTargetViewSlice | undefined;

export interface SideControllerBridge {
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

export interface SharedSideSlideRuntime {
  readonly paneId: string;
  readonly sideController: ConversationController;
  readonly preloadHandle: SessionSlidePreloadHandle;
  readonly loadSideThread: (force?: boolean) => Promise<void>;
  readonly bridge: SideControllerBridge;
}

export function createSideControllerBridge(initial: {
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

export function createSideSlideController(params: {
  readonly transport: SideSessionViewProps["transport"];
  readonly paneId: string;
  readonly threadId: string;
  readonly authReadOnly: boolean;
  readonly fallbackBackend: SideSessionViewProps["fallbackBackend"];
  readonly fallbackInstanceId: string;
  readonly ephemeral: boolean;
  readonly bridge: SideControllerBridge;
}): ConversationController {
  const { transport, paneId, threadId, authReadOnly, fallbackBackend, fallbackInstanceId, ephemeral, bridge } = params;
  const initialRaw = threadId ? (workspaceStores.threadLive.getState().byThreadId[threadId]?.thread as Record<string, unknown> | undefined) : undefined;
  const rawKind = readNonEmptyString(initialRaw?.backend) ?? readNonEmptyString(initialRaw?.sessionType);
  const initialBackend = rawKind ? inferConversationBackend(rawKind, threadId) : fallbackBackend;
  const initialInstanceId = readNonEmptyString(initialRaw?.instanceId) ?? fallbackInstanceId;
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
    ephemeral,
    capabilityOverrides: { readOnly: authReadOnly },
    // 按 6072e9be6 恢复（LP-0028）：旧位置 assets/harness/features/messages/user-content.js:363,407；
    // 侧边控制器内部已读上报按当前侧边面板所属后端独立判活，且成功后同步清除侧边标签未读状态。
    isBackendOnline: bridge.getPaneOnline,
    onThreadRead: bridge.emitThreadRead,
    onHistoryCommitted: bridge.emitHistoryCommitted,
  });
}

export function buildSideSkillsInput(
  props: SideSessionViewProps,
  meta: SideSessionMeta,
  missingState: { readonly missing: boolean; readonly checking: boolean },
  rawThread: Record<string, unknown> | undefined,
) {
  return {
    composer: props.composer,
    authenticated: props.authState.authenticated,
    authScope: props.authState.authScope,
    capabilities: props.authState.capabilities,
    backend: meta.backend,
    instanceId: meta.instanceId,
    threadId: props.context.threadId,
    cwd: meta.threadCwd || props.workspaceCwd,
    visible: props.context.visible,
    paneOnline: meta.paneOnline,
    isReadOnly: meta.isReadOnly,
    isEphemeral: meta.isEphemeral,
    isClosed: meta.isClosed,
    sideExpiredMode: meta.sideExpiredMode,
    missing: missingState.missing,
    missingChecking: missingState.checking,
    rawThread,
  };
}

export function buildSideFastInput(
  props: SideSessionViewProps,
  meta: SideSessionMeta,
  missingState: { readonly missing: boolean; readonly checking: boolean },
  rawThread: Record<string, unknown> | undefined,
  receiptOwner: SideReceiptOwner,
  reloadThread: (id: string) => Promise<unknown>,
) {
  return {
    composer: props.composer,
    authScope: props.authState.authScope,
    capabilities: props.authState.capabilities,
    backend: meta.backend,
    instanceId: meta.instanceId,
    threadId: props.context.threadId,
    selectedModelId: meta.selectedModelId,
    models: props.models,
    threadFastMode: typeof rawThread?.fastMode === "boolean" ? rawThread.fastMode : undefined,
    visible: props.context.visible,
    connected: meta.paneOnline,
    readOnly: meta.isReadOnly || missingState.missing || missingState.checking,
    busySending: Boolean(receiptOwner?.activities.sending || receiptOwner?.activities.busy),
    hasPendingReceipt: Boolean(receiptOwner?.pending && receiptOwner.pending.state !== "failed"),
    onReloadThread: reloadThread,
    onNotice: props.onNotice,
  };
}

export interface SideRuntimeProjectionSlice {
  readonly sideController: ConversationController;
  readonly loading: boolean;
  readonly missingState: { readonly missing: boolean; readonly checking: boolean; readonly reason: string | null };
  readonly draft: ComposerDraftPayload;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly flushDraftNow: (opts?: { readonly resetComposing?: boolean }) => void;
  readonly setDraftComposing: (composing: boolean) => void;
  readonly loadSideThread: (force?: boolean) => Promise<void>;
  readonly handleRecheckMissing: () => Promise<void>;
  readonly reportSideRead: () => Promise<unknown>;
  readonly errorMessage: string | null;
  readonly errorCode: string | null;
}

export interface SideProjSummary {
  readonly pane: ConversationPaneProps["pane"];
  readonly items: ConversationPaneProps["items"];
  readonly approvals: ConversationPaneProps["approvals"];
  readonly questions: ConversationPaneProps["questions"];
  readonly elicitations: ConversationPaneProps["elicitations"];
  readonly dockRequestOrder: ConversationPaneProps["dockRequestOrder"];
  readonly sideQueueProps: {
    readonly queuedMessages: ConversationPaneProps["queuedMessages"];
  };
  readonly handleHydrateToolOutput: ConversationPaneProps["onHydrateToolOutput"];
}

/** 组装侧边 ConversationPane 的基础透传属性（纯函数，避免 React Compiler 对 40+ 透传项逐项生成缓存槽）。 */
export function buildSidePaneBaseProps(
  props: SideSessionViewProps,
  meta: SideSessionMeta,
  threadSlice: SideThreadSlice,
  isRunning: boolean,
  ownerKey: string,
  sideTargetKey: string,
  runtime: SideRuntimeProjectionSlice,
  proj: SideProjSummary,
  editorHandleRef: MutableRefObject<PromptEditorHandle | null>,
  dockActionHandlers: Record<string, unknown>,
  draftAndFileHandlers: Record<string, unknown>,
  scheduledAndFile: {
    readonly sideLocalFileMenu: {
      readonly openBrowser: (path: string) => void;
      readonly getFileMenuOptions: ConversationPaneProps["getFileMenuOptions"];
      readonly prefetchFileContextMenu: ConversationPaneProps["prefetchFileContextMenu"];
      readonly implicitFileRefProps: Record<string, unknown>;
    };
    readonly sideSupportsScheduled: boolean;
    readonly sideScheduledItems: ConversationPaneProps["scheduledMessages"];
    readonly handleToggleGoalMode: ConversationPaneProps["onToggleGoalMode"];
    readonly handleCancelScheduledMessage: ConversationPaneProps["onCancelScheduledMessage"];
    readonly handleEditScheduledMessage: ConversationPaneProps["onEditScheduledMessage"];
  },
  sideSending: boolean,
  sideSendStatusText: string | undefined,
  combinedSidePendingReceipts: ConversationPaneProps["pendingReceipts"],
  sideHasBackgroundTasks: boolean,
  sideOwnership: {
    readonly description?: string;
    readonly canRelease: boolean;
    readonly releaseConfirmDescription?: string;
    readonly retrying: boolean;
    readonly releasing: boolean;
    readonly onRelease: () => void;
  },
): ConversationPaneProps & Partial<ConversationDockStageOptionalExtras> {
  const { context, composer, models, createPromptEditor, isDesktopClient = false, isAndroidContainer = false } = props;
  const { threadId } = context;
  const resolvedHistoryError = runtime.errorMessage || (threadSlice?.historyError ? threadSlice.historyError : null);
  const resolvedHistoryErrorCode = runtime.errorCode || (threadSlice?.historyErrorCode ? threadSlice.historyErrorCode : null);
  const { sideLocalFileMenu } = scheduledAndFile;
  return {
    pane: proj.pane,
    contentVisible: context.contentVisible !== false,
    items: proj.items,
    hasBackgroundTasks: sideHasBackgroundTasks,
    windowMode: threadSlice?.windowMode ?? "live_tail",
    onReturnToLatest: () => void runtime.sideController.returnToLiveTail(threadId),
    onMarkRead: () => void runtime.reportSideRead(),
    onHydrateToolOutput: proj.handleHydrateToolOutput,
    confirmedRunning: isRunning,
    isStreaming: isRunning,
    sending: sideSending,
    sendStatusText: sideSendStatusText,
    hasOlderItems: threadSlice?.hasOlder === true,
    onAtTopLoadOlder: () => (threadId ? runtime.sideController.loadOlderHistory(threadId).then(() => undefined) : undefined),
    historyError: proj.items.length === 0 ? resolvedHistoryError : null,
    historyErrorCode: proj.items.length === 0 ? resolvedHistoryErrorCode : null,
    onRetryHistory: () => void runtime.loadSideThread(true),
    missingThreadError: proj.items.length === 0 && runtime.missingState.missing ? runtime.missingState.reason : null,
    missingThreadChecking: runtime.missingState.checking,
    onRecheckMissingThread: () => void runtime.handleRecheckMissing(),
    queuedMessages: proj.sideQueueProps.queuedMessages,
    supportsRemoteQueue: true,
    approvals: proj.approvals,
    questions: proj.questions,
    elicitations: proj.elicitations,
    dockRequestOrder: proj.dockRequestOrder,
    onCheckBlockingStatus: () => runtime.loadSideThread(true),
    onClearGoalMode: () => runtime.updateDraft(p => ({ ...p, goalMode: false })),
    supportsScheduled: scheduledAndFile.sideSupportsScheduled,
    scheduledMessages: scheduledAndFile.sideScheduledItems,
    onCancelScheduledMessage: scheduledAndFile.handleCancelScheduledMessage,
    onEditScheduledMessage: scheduledAndFile.handleEditScheduledMessage,
    ...dockActionHandlers,
    ...runtime.draft,
    ...draftAndFileHandlers,
    onOpenBrowser: isDesktopClient || isAndroidContainer ? path => sideLocalFileMenu.openBrowser(path) : undefined,
    getFileMenuOptions: sideLocalFileMenu.getFileMenuOptions,
    prefetchFileContextMenu: sideLocalFileMenu.prefetchFileContextMenu,
    ...sideLocalFileMenu.implicitFileRefProps,
    composerText: runtime.draft.text,
    onComposerBlur: () => runtime.flushDraftNow({ resetComposing: true }),
    onComposerCompositionChange: runtime.setDraftComposing,
    composerEditorHandleRef: editorHandleRef,
    connected: meta.paneOnline,
    sideExpiredMode: meta.sideExpiredMode,
    externalWriter: threadSlice?.externalWriter === true,
    externalWriterDescription: sideOwnership.description,
    canReleaseExternalWriter: sideOwnership.canRelease,
    externalWriterReleaseConfirmDescription: sideOwnership.releaseConfirmDescription,
    externalWriterRetrying: sideOwnership.retrying,
    externalWriterReleasing: sideOwnership.releasing,
    onReleaseExternalWriter: sideOwnership.onRelease,
    pendingReceipts: combinedSidePendingReceipts,
    onCheckPendingReceipt: r => void composer.pollPendingReceipt(ownerKey, r.id, { threadId }),
    onGiveUpPendingReceipt: () => void composer.abandonPendingReceipt(ownerKey, { targetKey: sideTargetKey, threadId }),
    instanceDisplayName: meta.instanceDisplayName,
    models,
    selectedModelId: meta.selectedModelId,
    onModelChange: meta.setSelectedModelId,
    reasoningEffort: meta.reasoningEffort,
    onReasoningEffortChange: meta.setReasoningEffort,
    createPromptEditor,
    showUserMessageNavRail: false,
    isDesktopClient,
    isAndroidContainer,
    className: "min-h-0 min-w-0 flex-1",
  };
}
