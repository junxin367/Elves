// Elves 整壳会话读取与演进控制器（纯 TypeScript，零 React UI 依赖）：
// 驱动 useThreadLiveStore / useReceiptStore 完成选会话加载、历史分页、turnsAround DETACHED 定位与返回尾流、
// 工具输出单飞水合、已读上报与 DETACHED 抑制、行内编辑重发、指定轮次 Fork 与上下文压缩触发/查回执/手动解锁。

import { describeToolOutputPipeline, isDeferredToolOutputStub } from "../../../../../assets/harness/core/object-capabilities.js";
import { requestsSnapshotIsVersioned } from "../../protocol/approval-state";
import { COMPACTION_COPY, compactionQueueSendReason } from "../../protocol/conversation/compaction";
import {
  pendingOpenReadVersion,
  pendingPassiveReadThreadId,
  resetNotifiedPassiveState,
  setPendingOpenReadVersion,
  setPendingPassiveReadThreadId,
} from "../../protocol/conversation/event-sync";
import { mergeClaudeLiveItemsIntoSnapshot, unpackTurnsAroundResult } from "../../protocol/conversation/history";
import { clearThreadInlineError, completedItem, legacySentDisplayTurn } from "../../protocol/conversation/history-state";
import { currentLiveThreadLimit, isVirtualSentTurn, liveThreadMatchesFingerprint } from "../../protocol/conversation/live-store";
import { acceptedSendItem } from "../../protocol/conversation/pending-state";
import {
  acquireSessionLease as acquireProtocolSessionLease,
  createSessionLifecycleState,
  isEphemeralSideSession,
  isMissingThreadErrorForSession,
  reduceSessionLifecycle,
  releaseSessionLease as releaseProtocolSessionLease,
} from "../../protocol/conversation/session-model";
import { clearStreamPacer } from "../../protocol/conversation/stream-pacer";
import { mergeItemProjection, mergeRemoteImageProjection } from "../../protocol/conversation/transcript-events";
import { computeContiguousTailOlderCursor } from "../../protocol/conversation/windowed-transcript";
import { notifySidePanesCompactionChanged, readMainSessionState } from "../../protocol/core/pane-registry";
import { session as coreSession } from "../../protocol/core/state";
import { SESSION_STORE_SYNCING_ERROR_CODE, isSessionStoreSyncingError, sessionStoreSyncingMessage } from "../../protocol/core/store";
import { transcriptCache } from "../../protocol/core/stores";
import { randomId } from "../../protocol/core/util";
import { notice, confirmAction as protocolConfirmAction, syncNoticeOwner } from "../../protocol/ui/host-hooks";
import {
  collectEvictedBranchIdentities,
  getEditCutRevision,
  getEvictedEditTurnsMap,
  isMessageEditApplied,
  isTurnEvictedByEdit,
  isTurnIdEvictedByEdit,
  markMessageEditApplied,
  noteLocalEditReverted,
  noteLocalMessageEditFailed,
  noteLocalMessageEditStarted,
  recordEvictedEditTurns,
  settleLocalEditRevertAfterApply,
} from "../../protocol/messages/message-edit";
import { isPartialTurnSummary, sentMessageIdentities } from "../../protocol/queue/sent-display";
import { antigravityThreadId, claudeThreadId, normalizeRelatedView, privateInputScope } from "../../protocol/session/capabilities";
import { clearAllWaveWatermarks, clearWaveWatermarksForThread } from "../waveLifecycleModel";
import {
  applyRelatedThreadMetadata,
  clearMissingThreadSelection,
  clearOwnedSideCreationHistory,
  isMissingThreadError,
  relatedViewForThread,
} from "../../protocol/session/related";
import {
  conversationHistoryKey,
  conversationHistoryPosition,
  relatedExitTransition,
  relatedHistoryKey,
  relatedSessionView,
  setRelatedBackPending,
  setRelatedSessionView,
  sideCreationView,
} from "../../protocol/session/related-state";
import {
  cacheDisplayData,
  getActiveReadCache,
  persistentThreadDisplayAllowed,
  rememberReadingPosition as protocolRememberReadingPosition,
  threadDisplayKey,
  threadDisplays,
} from "../../protocol/session/thread-cache";
import { rememberThreadDisplay } from "../../protocol/session/thread-display";
import {
  cancelSidebarReadSuppression,
  isLocalPriorityClearableInSidebar,
  markSidebarPriorityDeferredReadRefresh,
  runWithSidebarReadSuppression,
} from "../../protocol/sidebar/list-state";
import type {
  RawProtocolRequest,
  ReceiptOwnerKey,
  SidebarProjectGroup,
  SidebarState,
  SidebarStoreHook,
  SidebarThreadSummary,
  ThreadCompactionState,
  ThreadLiveSlice,
  ThreadQueueMessage,
  ThreadRecordLike,
  ThreadTurnItem,
  ThreadTurnRecord,
} from "../../stores";
import { MAIN_RECEIPT_OWNER_KEY, isThreadSliceActive, normalizeThreadStatusType, sideReceiptOwnerKey, useSidebarStore } from "../../stores";
import { DEFAULT_ABANDONABLE_AFTER_MS, buildReceiptTargetKey } from "../../stores/receiptStore";
import { clearProtocolStreamPacerForThread, streamPacerExternalStore } from "../../stores/streamPacerStore";
import type {
  ConversationBackend,
  ConversationPaneIdentity,
  ConversationPaneKind,
  DraftPersistenceBacking,
  FailedInputRecoveryRecord,
  TopQuoteCard,
} from "../conversation/conversationModel";
import {
  createConversationPaneIdentity,
  createDraftPersistenceAdapter,
  isPaneEventStale,
  rebindConversationPane,
  shouldSuppressReadReport,
} from "../conversation/conversationModel";
import type { BaseRuntimeControllerOptions, QueueSnapshotFields, ReceiptEnvelope, ResolvedRuntimeDeps, SimpleStorageLike } from "./authController";
import type { RuntimeServerEvent } from "./runtimeTransport";
import {
  assertThreadWritable,
  classifyOperationErrorState,
  compactFields,
  createIdempotencyKey,
  createLocalApiError,
  normalizeReceiptEnvelopeState,
  resolveBrowserStorage,
  resolveRuntimeStores,
  syncQueueSnapshot,
  toApiError,
} from "./authController";
import { buildPersistableTranscriptPayload, scheduleIdleTranscriptPersist } from "./workspaceRecovery";

const COMPACTION_STORAGE_KEY = "elves-compact-pending";
// 与 workspaceViewProjectors.ts::EDITED_FILE_DIFF_LIMIT 同口径（1 MiB）：仅在统计预算内自动水合被 session-store 拆离的 fileChange diff 存根。
const DEFERRED_FILE_CHANGE_DIFF_BUDGET = 1_048_576;
const DEFERRED_FILE_CHANGE_HYDRATE_CONCURRENCY = 6;
export const MAX_HYDRATED_BLOB_ENTRIES = 64;
export const MAX_HYDRATED_BLOB_BYTES = 8 * 1024 * 1024;
const CHANGE_DEFERRED_FIELDS = ["diff", "patch", "content"] as const;
// 按 6072e9be6 恢复（LP-0410）：与 assets/harness/core/object-capabilities.js:1760 及 blob_codec.rs 对齐的白名单，
// 严禁包含 result，防止误吞 mcpToolCall / dynamicToolCall 等常规业务 JSON 对象。
const DEFERRED_TOP_LEVEL_FIELDS = ["deferredOutput", "backgroundOutput", "aggregatedOutput", "output", "stdout", "stderr", "diff", "content"] as const;

function canSyncBrowserHistory(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.location) &&
    Boolean(window.history) &&
    typeof window.history.replaceState === "function" &&
    window.location.origin !== "null"
  );
}

// 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:31-51）及 6072e9be6 恢复（LP-0013）：
// 主会话选中或切换时将地址栏同步为 #thread=<id>，写入 elvesConversationPosition 与关联会话 elvesRelatedSession，
// 切换不同会话时同步清理旧手机阅读器路由状态（elvesReaderMobileDepth），桌面与手机共用。
export function syncThreadHash(id: string, { replace = false }: { readonly replace?: boolean } = {}): void {
  const trimmed = id.trim();
  if (!trimmed || !canSyncBrowserHistory()) return;
  if (relatedExitTransition && trimmed === readMainSessionState().selectedId) return;
  const hash = new URLSearchParams(window.location.hash.slice(1));
  const previousId = hash.get("thread");
  hash.set("thread", trimmed);
  const rawState = window.history.state && typeof window.history.state === "object" ? { ...(window.history.state as Record<string, unknown>) } : {};
  if (previousId !== trimmed) {
    delete rawState.elvesReaderMobileDepth;
    delete rawState.elvesFiles;
    delete rawState.elvesTools;
    delete rawState.elvesTaskView;
  }
  rawState[conversationHistoryKey] = conversationHistoryPosition(rawState) + (previousId !== trimmed && !replace ? 1 : 0);
  if (relatedSessionView?.threadId === trimmed) {
    const nextView = normalizeRelatedView(relatedSessionView, trimmed);
    // 同历史条目 replaceState 写回时，若该条目此前因 H3 嵌套工具路由被跨断点/被动清理而显式失效 returnToParent，
    // 不得由 2s 轮询 reloadThread 重新复活 returnToParent: true。（LP-0013 按 6072e9be6 恢复）
    const existingHistoryView = previousId === trimmed ? (window.history.state as Record<string, any> | null)?.[relatedHistoryKey] : null;
    if (nextView && existingHistoryView?.threadId === trimmed && existingHistoryView.returnToParent !== true) {
      delete nextView.returnToParent;
    }
    rawState[relatedHistoryKey] = nextView;
  } else {
    delete rawState[relatedHistoryKey];
  }
  const url = `${window.location.pathname}${window.location.search}#${hash}`;
  if (!replace && previousId !== trimmed && typeof window.history.pushState === "function") {
    window.history.pushState(rawState, "", url);
  } else {
    window.history.replaceState(rawState, "", url);
  }
}

// 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:52-60）及 6072e9be6 恢复（LP-0013）：
// 切入新建会话或当前会话被清空时移除地址栏 #thread 与 elvesRelatedSession 参数。
export function syncNewChatHash({ replace = false }: { readonly replace?: boolean } = {}): void {
  if (!canSyncBrowserHistory()) return;
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (!hash.has("thread")) return;
  hash.delete("thread");
  const rawState = window.history.state && typeof window.history.state === "object" ? { ...(window.history.state as Record<string, unknown>) } : {};
  delete rawState.elvesReaderMobileDepth;
  delete rawState.elvesFiles;
  delete rawState.elvesTools;
  delete rawState.elvesTaskView;
  delete rawState[relatedHistoryKey];
  rawState[conversationHistoryKey] = conversationHistoryPosition(rawState) + (replace ? 0 : 1);
  const url = `${window.location.pathname}${window.location.search}${hash.size ? `#${hash}` : ""}`;
  if (!replace && typeof window.history.pushState === "function") {
    window.history.pushState(rawState, "", url);
  } else {
    window.history.replaceState(rawState, "", url);
  }
}

export interface ThreadReadPayload extends ThreadRecordLike, QueueSnapshotFields {
  readonly requests?: readonly RawProtocolRequest[];
  readonly requestsEpoch?: string | null;
  readonly requestsRevision?: number | null;
  readonly requestsKnown?: boolean;
  readonly historyFingerprint?: Readonly<Record<string, unknown>> | null;
  readonly compaction?: { readonly state?: string; readonly turnId?: string | null; readonly itemId?: string | null } | null;
}
export interface HistoryReadResponse {
  readonly threadId?: string;
  readonly data?: readonly ThreadTurnRecord[];
  readonly nextCursor?: string | null;
  readonly scope?: string;
  readonly turnId?: string;
  readonly itemsComplete?: boolean;
  readonly itemsNextCursor?: string | null;
  readonly itemsPageComplete?: boolean;
  readonly newestSnapshotItemId?: string | null;
  readonly transcriptEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly order?: readonly string[];
  // Claude / Antigravity /api/read/history 返回权威全量 turnIds（LP-0591）
  readonly turnIds?: readonly string[];
  readonly totalTurns?: number;
  readonly sessionPlan?: readonly unknown[] | null;
}
export type TurnIndexResponse = { readonly threadId?: string; readonly turns?: readonly Readonly<Record<string, unknown>>[]; readonly totalTurns?: number };
export interface TurnsAroundResponse {
  readonly turns?: readonly unknown[];
  readonly anchorTurnId?: string | null;
  readonly anchorTurnSeq?: number | null;
  readonly olderCursor?: string | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly totalTurns?: number;
}
export interface HydrateToolOutputBlobEntry {
  readonly blobId?: string;
  readonly blob_id?: string;
  readonly fieldName?: string;
  readonly byteLen?: number;
  readonly path?: string | null;
}
export type HydrateToolOutputInput = {
  readonly blobId?: string;
  readonly blob_id?: string;
  readonly turnId?: string;
  readonly itemId?: string;
  readonly field?: string;
  readonly fieldName?: string;
  readonly blobs?: readonly HydrateToolOutputBlobEntry[];
};
export interface HydrateToolOutputResult {
  readonly hydrated: boolean;
  readonly stale?: boolean;
  readonly content?: string;
  readonly turnId?: string;
  readonly itemId?: string;
  readonly hydratedBlobIds?: readonly string[];
}
export interface RefreshTurnMediaParams {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly source: string;
  readonly expectedSelectionEpoch?: number;
  readonly expectedAuthEpoch?: number;
  readonly expectedDeviceId?: string | null;
  readonly isOwnerCurrent?: () => boolean;
}
export interface RefreshedMediaAsset {
  readonly url?: string;
  readonly mime?: string;
  readonly mediaReadVersion?: number;
}
export interface MessageEditOriginalAttachments {
  readonly content?: readonly unknown[];
  readonly fileAttachments?: readonly unknown[];
  readonly remoteImages?: readonly unknown[];
  readonly remoteVideos?: readonly unknown[];
}

export interface MessageEditInput {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly prompt: string;
  readonly quotes?: readonly unknown[];
  readonly skills?: readonly { readonly name: string; readonly path: string }[];
  readonly originalAttachments?: MessageEditOriginalAttachments | null;
  readonly historyHead?: string;
  readonly clientUserMessageId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  // 按 6072e9be6 恢复（LP-0630）：提交前二次状态校验上下文（防止在途切会话/断线/停止/权限变化仍发送）
  readonly expectedSelectionEpoch?: number;
  readonly isConnected?: () => boolean;
  readonly isStopping?: () => boolean;
  readonly isEditAllowed?: () => boolean;
  // 按 6072e9be6 恢复（LP-0106）：允许调用方传入确认后静默补读与回退失败全量重选回调
  readonly reloadThread?: (threadId: string) => Promise<unknown>;
  readonly onForceSelectThread?: (threadId: string) => void;
}
export interface MessageEditOutcome {
  readonly status: "completed" | "pending" | "unknown" | "failed";
  readonly receiptId: string;
  readonly clientUserMessageId: string;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly error?: string;
  // 按 6072e9be6 恢复（LP-0001 / LP-0289 / LP-0106）：保留错误码、AGY 引导命令/实例名、回退后失败标记、恢复记录 ID 与交接结果
  readonly errorCode?: string;
  readonly onboardingCommand?: string;
  readonly instanceLabel?: string;
  readonly revertedBeforeFail?: boolean;
  readonly recoveryId?: string;
  readonly needsFullSelect?: boolean;
  readonly alreadyApplied?: boolean;
}
export interface AcceptedMessageEditInput {
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly prompt?: string;
  readonly quotes?: readonly unknown[];
  readonly skills?: readonly { readonly name: string; readonly path: string }[];
  readonly originalAttachments?: MessageEditOriginalAttachments | null;
  readonly clientUserMessageId?: string | null;
  readonly result?: Readonly<{
    readonly turnId?: string | null;
    readonly messageId?: string | null;
    readonly status?: string;
    readonly item?: ThreadTurnItem | null;
    readonly clientUserMessageId?: string | null;
  }> | null;
}
export interface AcceptedMessageEditResult {
  readonly applied: boolean;
  readonly rendered: boolean;
  readonly needsFullSelect: boolean;
  readonly alreadyApplied?: boolean;
}
export interface ActiveMessageEditSnapshot {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly text: string;
  readonly originalText: string;
  readonly quotes: readonly unknown[];
  readonly originalQuotes: readonly unknown[];
  readonly submitting: boolean;
  readonly historyHead?: string;
  readonly clientUserMessageId?: string | null;
}
export interface MessageEditStaleTarget {
  readonly turnId: string;
  readonly messageId: string;
  readonly historyHead?: string | null;
}
export interface MessageEditStaleThreadLike {
  readonly capabilities?: Readonly<{ readonly messageEditHistory?: boolean }> | null;
  readonly editHistoryHead?: string | null;
  readonly editableMessage?: Readonly<{ readonly turnId?: string | null; readonly messageId?: string | null }> | null;
}
/**
 * 判定当前打开的行内编辑目标是否已因会话历史变更而陈旧（unavailable）。
 * 按 6072e9be6 恢复（LP-0628）：旧位置 assets/harness/features/messages/message-edit.js:731-743
 */
export function isMessageEditStale(
  edit: MessageEditStaleTarget | null | undefined,
  thread: MessageEditStaleThreadLike | null | undefined,
  turns?: readonly ThreadTurnRecord[] | null,
): boolean {
  if (!edit || !thread) return false;
  if (thread.capabilities?.messageEditHistory === true) {
    // Codex 和 Claude 均保留开始编辑时的原生历史头；其他端新增内容后需重新核对编辑目标。
    if (!edit.historyHead || edit.historyHead !== thread.editHistoryHead) return true;
    if (Array.isArray(turns)) {
      const targetTurn = turns.find(turn => turn.id === edit.turnId);
      const item = targetTurn?.items?.find((entry: ThreadTurnItem) => entry.id === edit.messageId && entry.type === "userMessage");
      if (!item) return true;
      const meta = (item as { readonly messageMetadata?: { readonly editable?: boolean } }).messageMetadata;
      if (meta && meta.editable !== true) return true;
    }
    return false;
  }
  const hasEditableField = Object.hasOwn(thread, "editableMessage");
  if (hasEditableField && (thread.editableMessage?.turnId !== edit.turnId || thread.editableMessage?.messageId !== edit.messageId)) {
    return true;
  }
  return Boolean(edit.historyHead && thread.editHistoryHead && edit.historyHead !== thread.editHistoryHead);
}
export interface ForkThreadOutcome {
  readonly status: "created" | "pending" | "unknown" | "failed";
  readonly receiptId: string;
  readonly threadId?: string;
  readonly warning?: string;
  readonly error?: string;
}
export interface CompactionRecord {
  readonly threadId: string;
  readonly state: "idle" | "pending" | "running" | "unknown";
  readonly receiptId: string | null;
  readonly deviceId?: string | null;
  readonly turnId: string | null;
  readonly itemId: string | null;
  readonly liveItemId?: string | null;
  readonly independentLifecycle?: boolean;
  readonly baselineTurnId?: string | null;
  readonly baselineItemId?: string | null;
  readonly acknowledged: boolean;
  readonly nativeConfirmed?: boolean;
  readonly updatedAt: number;
}

/**
 * 判定当前压缩状态是否允许发起停止请求。
 * 用户要求压缩时显示可用的停止按钮；未确认送达或结果未知的压缩不能凭本地锁定状态发起停止。（LP-0094 按 6072e9be6 恢复）
 */
export function isCompactionStoppable(
  record: Pick<CompactionRecord, "state" | "acknowledged" | "nativeConfirmed"> | null | undefined,
  isClaude = false,
): boolean {
  if (!record) return false;
  if (isClaude) return record.state === "running";
  return record.state === "running" || (record.state === "pending" && (record.acknowledged === true || record.nativeConfirmed === true));
}
export type ReportReadOptions = {
  readonly pageHidden?: boolean;
  readonly paneVisible?: boolean;
  readonly manuallyMarkedUnread?: boolean;
  readonly clearManualUnreadHold?: boolean;
  readonly opened?: boolean;
  readonly followMessages?: boolean;
  readonly force?: boolean;
  readonly backendOnline?: boolean;
  readonly onMarkedRead?: (threadId: string) => void;
  // 按 6072e9be6 恢复（LP-0638）：5 秒已读抑制窗口到期且仍缺服务端 recentPriorityClearableIds 时的静默后台侧栏补拉回调
  readonly onDeferredSidebarReload?: () => void;
};
export interface StreamStateSnapshot {
  readonly connected?: boolean;
  readonly readyState?: number | null;
  readonly inErrorBackoff?: boolean;
  readonly streamRetry?: unknown;
  readonly streamBackoff?: number | null;
}

export interface ConversationReadCacheLike {
  readonly activate?: (scope: string) => Promise<unknown>;
  readonly get: (scope: string, kind: string, id: string) => Promise<unknown>;
  readonly put?: (scope: string, kind: string, id: string, value: unknown, options?: { readonly maxAge?: number }) => Promise<unknown>;
  readonly remove?: (scope: string, kind: string, id: string) => Promise<unknown>;
}

export interface ConversationLifecycleHooks {
  readonly onReleasePresence?: (threadId: string) => void;
  readonly onSyncPresence?: (threadId: string) => void;
  readonly onUpdateComposer?: () => void;
  readonly onRenderMessages?: (force?: boolean) => void;
  readonly onSyncTabState?: (force?: boolean) => void;
}

export interface ConversationControllerOptions extends BaseRuntimeControllerOptions {
  readonly paneId?: string;
  readonly paneKind?: ConversationPaneKind;
  readonly initialThreadId?: string | null;
  readonly backend?: ConversationBackend;
  readonly instanceId?: string;
  readonly capabilityOverrides?: Partial<ConversationPaneIdentity["capabilities"]>;
  readonly storage?: SimpleStorageLike | null;
  readonly draftBacking?: DraftPersistenceBacking | null;
  readonly sidebarStore?: SidebarStoreHook;
  readonly getActiveMessageEdit?: () => ActiveMessageEditSnapshot | null;
  readonly onAbortIdleMessageEdit?: (threadId: string, options: { readonly reason: string }) => unknown;
  readonly onCancelMessageEdit?: (threadId?: string) => void;
  readonly onScheduleEditReceiptPoll?: (params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly receiptId: string;
    readonly delayMs: number;
    readonly threadId: string;
    readonly clientUserMessageId: string;
    readonly text: string;
  }) => void;
  readonly onEditMessageSettled?: (params: { readonly threadId: string; readonly receiptId?: string | null; readonly clientMessageId?: string | null }) => void;
  // 按 6072e9be6 恢复（LP-0300）：注入实时 SSE 连接状态与离线只读缓存，区分冷启动 SSE CONNECTING 与真正离线回退 IDB。
  readonly getStreamState?: () => StreamStateSnapshot | null;
  readonly readCache?: ConversationReadCacheLike | null;
  // 按 6072e9be6 恢复（LP-0289）：历史编辑直接失败写入恢复记录后通知订阅者立即刷新 .pending-area 横幅。
  readonly onFailedRecoverySaved?: (record: FailedInputRecoveryRecord) => void;
  // 按 6072e9be6 恢复（LP-0582）：切会话与挂起时的终态轮次展示缓存落盘、阅读位置记录与 60ms 延迟写盘调度。
  readonly persistTranscriptSnapshot?: (threadId: string, snapshot: Record<string, unknown>) => void;
  readonly rememberReadingPosition?: (position: Record<string, unknown> | null) => void;
  readonly liveThreadLimit?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
  // 按 6072e9be6 恢复（LP-0101）：压缩回执落盘失败、刷新失败或压缩失败通知回调。
  readonly onNotice?: (message: string, isError?: boolean) => void;
  // 按 6072e9be6 恢复（LP-0071）：压缩小事件排队同步与能力/选区版本查询回调。
  readonly onCompactionQueuedResult?: (threadId: string, result: Readonly<Record<string, unknown>>) => void;
  readonly getCompactionCapabilities?: () => Readonly<{ readonly compactionItemEvents?: boolean }> | null;
  readonly getSelectionVersion?: () => number;
  // 按 6072e9be6 恢复（LP-0106）：历史编辑交接全量重选、追随态恢复、在途回执唤醒与取消延迟写盘回调。
  readonly onForceSelectThread?: (threadId: string) => void;
  readonly onFollowMessagesChange?: (threadId: string, follow: boolean) => void;
  readonly onWakeEditReceipt?: (threadId: string, clientMessageId: string) => void;
  readonly onCancelTranscriptPersist?: (threadId: string) => void;
  // 按 6072e9be6 恢复（LP-0296）：reduceSessionLifecycle 6 类声明式副作用回调。
  readonly lifecycleHooks?: ConversationLifecycleHooks;
  // 按 6072e9be6 恢复（LP-0028）：旧位置 assets/harness/features/messages/user-content.js:363,407；
  // 侧边面板按目标会话自身所属后端独立判活，并在已读回执成功后同步清除面板未读态。
  readonly isBackendOnline?: (threadId: string) => boolean;
  // 按 6072e9be6 恢复（LP-0039 C2-0722）：隐藏态侧边标签即使请求打开确认也不标记已读，显示后再按原确认流程提交已读。
  readonly isPaneVisible?: () => boolean;
  readonly onThreadRead?: (threadId: string) => void;
  /** 历史写进正文之前调用：用于先放出事件桥里攒着的增量（如无 textOffset 的命令输出与思考），防止先写历史再放导致重复一段。 */
  readonly onBeforeHistoryCommit?: (threadId: string) => void;
  /** 历史写进正文以后调用；返回 true 表示还有增量接不上，需要再读一次。 */
  readonly onHistoryCommitted?: (threadId: string) => boolean;
  // 按 6072e9be6 恢复（LP-0638）：旧位置 assets/harness/features/messages/user-content.js:374,383-404；读取当前滚底跟随状态与 5 秒延迟补拉回调。
  readonly getFollowMessages?: () => boolean;
  readonly onDeferredSidebarReload?: () => void;
  // 按 6072e9be6 恢复（LP-0276 / LP-0573）：生产主路径手动解除压缩锁定经 confirmAction 确认与并发重验后通知侧边面板。
  readonly confirmAction?: (title: string, body: string, confirmLabel?: string, danger?: boolean, kind?: string) => Promise<boolean>;
  readonly onCompactionUnlocked?: (threadId: string) => void;
  // 按 6072e9be6 恢复（LP-0552）：显式声明侧边会话是否临时，避免持久侧边（ephemeral:false）410 误走 SIDE_EXPIRED。
  readonly ephemeral?: boolean | null;
  // 按 6072e9be6 恢复（LP-0557）：旧位置 assets/harness/features/conversation/conversation-pane.js:2118-2126；绑定代次变更后通知输入区重绑。
  readonly onRebind?: (options: { readonly expectDraftRestore: boolean }) => void;
}

const nonNegativeInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** 直接委托原样迁移真源 `protocol/conversation/history.ts::unpackTurnsAroundResult`。 */
function unpackTurnsAround(result: TurnsAroundResponse | null | undefined) {
  const unpacked = unpackTurnsAroundResult(result);
  const turns = (Array.isArray(unpacked?.turns) ? unpacked.turns : []) as ThreadTurnRecord[];
  const explicitId = typeof result?.anchorTurnId === "string" && result.anchorTurnId.trim() ? result.anchorTurnId.trim() : null;
  return {
    turns,
    anchorTurnId: (typeof unpacked?.anchorTurnId === "string" && unpacked.anchorTurnId ? unpacked.anchorTurnId : explicitId) as string | null,
    anchorTurnSeq: nonNegativeInt(unpacked?.anchorTurnSeq ?? result?.anchorTurnSeq),
    hasOlder: unpacked?.hasOlder === true,
    hasNewer: unpacked?.hasNewer === true,
    totalTurns: nonNegativeInt(unpacked?.totalTurns ?? result?.totalTurns) ?? turns.length,
  };
}

function toStoreCompaction(src: Partial<Omit<CompactionRecord, "state">> & { readonly state?: string }, updatedAt: number): ThreadCompactionState {
  const active = src.state === "pending" || src.state === "running" || src.state === "unknown";
  return {
    active,
    completed: !active,
    turnId: src.turnId ?? null,
    itemId: src.itemId ?? null,
    updatedAt,
    ...compactFields({ state: src.state, receiptId: src.receiptId }),
    ...(src.acknowledged !== undefined ? { acknowledged: src.acknowledged } : {}),
  };
}

function mergeUniqueTurns(primary: readonly ThreadTurnRecord[], secondary: readonly ThreadTurnRecord[]): ThreadTurnRecord[] {
  const seen = new Set<string>();
  return [...primary, ...secondary].filter(t => (t?.id && !seen.has(t.id) ? Boolean(seen.add(t.id)) : false));
}

// 按 6072e9be6 恢复（LP-0410）：旧位置 assets/harness/core/object-capabilities.js:1816-1910
// 统一委托 isDeferredToolOutputStub 单一真源校验存根（兼容 blob_id / byte_len / bytes / previewText，拒绝非法负数或非字符串预览）。
function readDeferredOutputStub(value: unknown): { readonly blobId: string; readonly byteLen: number } | null {
  if (!isDeferredToolOutputStub(value)) return null;
  const rec = value as Record<string, unknown>;
  const rawId = typeof rec.blobId === "string" && rec.blobId.trim() ? rec.blobId.trim() : typeof rec.blob_id === "string" ? rec.blob_id.trim() : "";
  if (!rawId) return null;
  const pickByteLen = (): number => {
    for (const key of ["byteLen", "byte_len", "bytes"] as const) {
      const n = rec[key];
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return 0;
  };
  return { blobId: rawId, byteLen: pickByteLen() };
}

function applyChangeBlobsToItem(item: ThreadTurnItem, resolved: ReadonlyMap<string, string>): ThreadTurnItem {
  if (resolved.size === 0 || !Array.isArray(item.changes)) return item;
  let itemMutated = false;
  const nextChanges = item.changes.map(rawChange => {
    if (!rawChange || typeof rawChange !== "object") return rawChange;
    const change = rawChange as Record<string, unknown>;
    let changeMutated = false;
    let nextChange = change;
    for (const field of CHANGE_DEFERRED_FIELDS) {
      const stub = readDeferredOutputStub(change[field]);
      if (!stub) continue;
      const hydrated = resolved.get(stub.blobId);
      if (hydrated === undefined) continue;
      if (!changeMutated) {
        nextChange = { ...change };
        changeMutated = true;
      }
      nextChange[field] = hydrated;
    }
    if (changeMutated) itemMutated = true;
    return nextChange;
  });
  return itemMutated ? { ...item, changes: nextChanges } : item;
}

export interface ResolvePreservedEarlierLiveTurnsInput {
  readonly switchToLiveTail: boolean;
  readonly windowMode?: "live_tail" | "detached";
  readonly hasExistingSlice: boolean;
  readonly currentOlderCursor?: string | null;
  readonly baseExistingTurns: readonly ThreadTurnRecord[];
  readonly mergedPageTurns: readonly ThreadTurnRecord[];
  readonly appendedLiveTailTurns: readonly ThreadTurnRecord[];
  readonly effectiveOrder?: readonly string[];
  readonly authoritativeOrder?: readonly string[];
  readonly respNextCursor?: string | null;
  readonly respTotalTurns?: number;
  readonly threadEvicted?: ReadonlyMap<string, number>;
  readonly editCutRevAtStart?: number;
}

export interface ResolvePreservedEarlierLiveTurnsResult {
  readonly preservedEarlierTurns: readonly ThreadTurnRecord[];
  readonly olderCursor: string | null;
}

// 对齐基线 history.ts::applyHistoryPageToState（ARCH-R11）：
// LIVE_TAIL 增量重读最新页（尤其 Claude / Antigravity limit: 4 短页校准）时，完整保留已加载且与最新页连续衔接的更早历史轮次，
// 并按权威全量 turnIds（computeContiguousTailOlderCursor）或既有分页游标同步 olderCursor，
// 彻底杜绝回复完成后重读把上方已加载历史整段截断引发 scrollTop 钳制跳变与顶部重复分页加载。
export function resolvePreservedEarlierLiveTurns(input: ResolvePreservedEarlierLiveTurnsInput): ResolvePreservedEarlierLiveTurnsResult {
  const fallbackCursor = input.respNextCursor ?? null;
  if (
    input.switchToLiveTail ||
    input.windowMode === "detached" ||
    !input.hasExistingSlice ||
    input.baseExistingTurns.length === 0 ||
    input.mergedPageTurns.length === 0
  ) {
    return { preservedEarlierTurns: [], olderCursor: fallbackCursor };
  }

  const pageTurnIds = new Set(input.mergedPageTurns.map(turn => turn.id));
  const appendedIds = new Set(input.appendedLiveTailTurns.map(turn => turn.id));
  const authoritativeSet = Array.isArray(input.authoritativeOrder) ? new Set(input.authoritativeOrder) : null;
  const isEligibleEarlierTurn = (turn: ThreadTurnRecord | undefined): turn is ThreadTurnRecord => {
    if (!turn || typeof turn.id !== "string" || !turn.id) return false;
    if (pageTurnIds.has(turn.id) || appendedIds.has(turn.id)) return false;
    if (isVirtualSentTurn(turn) || legacySentDisplayTurn(turn)) return false;
    if ((turn as { readonly remoteConfirmedDisplay?: boolean }).remoteConfirmedDisplay === true || turn.id.startsWith("remote-sent:")) return false;
    if (input.threadEvicted) {
      if (input.threadEvicted.has(turn.id)) return false;
      const nativeUid = typeof turn._nativeUserId === "string" ? turn._nativeUserId.trim() : "";
      if (nativeUid && input.threadEvicted.has(nativeUid)) return false;
    }
    if (authoritativeSet && !authoritativeSet.has(turn.id)) return false;
    return true;
  };

  let preservedEarlierTurns: ThreadTurnRecord[] = [];
  if (Array.isArray(input.effectiveOrder) && input.effectiveOrder.length > 0) {
    const firstPageId = input.mergedPageTurns[0]?.id;
    const firstPageOrderIdx = firstPageId ? input.effectiveOrder.indexOf(firstPageId) : -1;
    if (firstPageOrderIdx > 0) {
      const existingById = new Map<string, ThreadTurnRecord>();
      for (const turn of input.baseExistingTurns) {
        if (isEligibleEarlierTurn(turn)) existingById.set(turn.id, turn);
      }
      let startIdx = firstPageOrderIdx;
      while (startIdx > 0) {
        const prevOrderId = input.effectiveOrder[startIdx - 1];
        if (!prevOrderId || !existingById.has(prevOrderId)) break;
        startIdx -= 1;
      }
      if (startIdx < firstPageOrderIdx) {
        preservedEarlierTurns = input.effectiveOrder
          .slice(startIdx, firstPageOrderIdx)
          .map(id => existingById.get(id))
          .filter((turn): turn is ThreadTurnRecord => turn !== undefined);
      }
    }
  } else {
    const firstSharedIdx = input.baseExistingTurns.findIndex(turn => Boolean(turn?.id && pageTurnIds.has(turn.id)));
    if (firstSharedIdx > 0) {
      preservedEarlierTurns = input.baseExistingTurns.slice(0, firstSharedIdx).filter(isEligibleEarlierTurn);
    }
  }

  const keptIds = new Set<string>();
  for (const turn of preservedEarlierTurns) keptIds.add(turn.id);
  for (const turn of input.mergedPageTurns) keptIds.add(turn.id);
  for (const turn of input.appendedLiveTailTurns) keptIds.add(turn.id);

  let olderCursor = fallbackCursor;
  if (Array.isArray(input.authoritativeOrder) && input.authoritativeOrder.length > 0) {
    // 仅在服务端返回全量权威轮次表（authoritativeOrder，从首轮 index=0 起算）时调用 computeContiguousTailOlderCursor；
    // 若读取期间发生实时 $session:claudeOrder 更新，effectiveOrder 仅代表当前已加载局部窗口，严禁误算为 index=0 抹掉真实 olderCursor。
    const computed = computeContiguousTailOlderCursor(input.authoritativeOrder, keptIds);
    if (computed !== undefined) {
      olderCursor = computed;
    }
  } else if (preservedEarlierTurns.length > 0 && input.currentOlderCursor !== undefined) {
    const hasUnloadedServerHistory =
      input.currentOlderCursor === null &&
      fallbackCursor !== null &&
      typeof input.respTotalTurns === "number" &&
      Number.isInteger(input.respTotalTurns) &&
      input.respTotalTurns > keptIds.size;
    olderCursor = hasUnloadedServerHistory ? fallbackCursor : input.currentOlderCursor;
  }

  return { preservedEarlierTurns, olderCursor };
}

function applyHydratedBlobsToTurns(
  turns: readonly ThreadTurnRecord[],
  resolved: ReadonlyMap<string, string>,
): { readonly turns: readonly ThreadTurnRecord[]; readonly mutatedTurns: ThreadTurnRecord[] } {
  if (resolved.size === 0 || turns.length === 0) return { turns, mutatedTurns: [] };
  const mutatedTurns: ThreadTurnRecord[] = [];
  const nextTurns = turns.map(turn => {
    let turnMutated = false;
    const nextItems = turn.items.map(item => {
      const updated = applyChangeBlobsToItem(item, resolved);
      if (updated !== item) turnMutated = true;
      return updated;
    });
    if (!turnMutated) return turn;
    const nextTurn: ThreadTurnRecord = { ...turn, items: nextItems };
    mutatedTurns.push(nextTurn);
    return nextTurn;
  });
  return { turns: mutatedTurns.length > 0 ? nextTurns : turns, mutatedTurns };
}

// 按 v0.1.3 基线还原（UIP-0130 / UIP-0512）：session-store 将超过 4096B 的 fileChange.changes[*].diff 拆离为 deferOutput 存根，
// 收集无顶层 turn.diff 的轮次中预算内的待水合 blobId，自动补齐以还原完整的已编辑文件增删行统计。
function collectDeferredFileChangeBlobIds(turns: readonly ThreadTurnRecord[], resolved: ReadonlyMap<string, string>): string[] {
  const blobIds: string[] = [];
  const seen = new Set<string>();
  for (const turn of turns) {
    if (typeof turn.diff === "string" && turn.diff.length > 0 && turn.diff.length <= DEFERRED_FILE_CHANGE_DIFF_BUDGET) continue;
    let turnBudgetUsed = 0;
    for (const item of turn.items ?? []) {
      const status = typeof item?.status === "string" ? item.status.trim().toLowerCase() : "";
      if (item?.type !== "fileChange" || (status && status !== "completed")) continue;
      if (!Array.isArray(item.changes)) continue;
      for (const rawChange of item.changes) {
        if (!rawChange || typeof rawChange !== "object") continue;
        const change = rawChange as Record<string, unknown>;
        const changeStatus = typeof change.status === "string" ? change.status.trim().toLowerCase() : "";
        if (changeStatus && changeStatus !== "completed") continue;
        if (typeof change.diff === "string") {
          turnBudgetUsed += change.diff.length;
          continue;
        }
        const stub = readDeferredOutputStub(change.diff);
        if (!stub) continue;
        if (turnBudgetUsed + stub.byteLen > DEFERRED_FILE_CHANGE_DIFF_BUDGET) continue;
        turnBudgetUsed += stub.byteLen;
        if (!resolved.has(stub.blobId) && !seen.has(stub.blobId)) {
          seen.add(stub.blobId);
          blobIds.push(stub.blobId);
        }
      }
    }
  }
  return blobIds;
}

interface InFlightHydrateRecord {
  readonly promise: Promise<HydrateToolOutputResult>;
  readonly bindingEpoch: number;
  readonly authEpoch: number;
  readonly threadId: string;
  readonly itemId?: string;
  readonly blobIds: readonly string[];
  readonly isCurrent: () => boolean;
}

// 按 6072e9be6 恢复（LP-0636）：旧位置 assets/harness/features/conversation/conversation-pane.js:1386-1400；
// 追踪活动控制器在途补水任务，供虚拟滚动卸载重挂的工具卡按 blobId / itemId 立即恢复禁用加载态并防止重复请求。
const activeHydrationTaskRegistry = new Set<InFlightHydrateRecord>();

export function lookupActivePendingHydration(keys: string | readonly string[]): Promise<HydrateToolOutputResult> | null {
  const list = Array.isArray(keys) ? keys : typeof keys === "string" && keys ? [keys] : [];
  if (list.length === 0 || activeHydrationTaskRegistry.size === 0) return null;
  const targets = new Set<string>();
  for (const raw of list) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed) targets.add(trimmed);
  }
  if (targets.size === 0) return null;
  for (const record of activeHydrationTaskRegistry) {
    if (!record.isCurrent()) continue;
    if (record.itemId && targets.has(record.itemId)) return record.promise;
    if (record.blobIds.some(blobId => targets.has(blobId))) return record.promise;
  }
  return null;
}

const DEFERRED_HYDRATE_TOP_FIELD_SET = new Set<string>(DEFERRED_TOP_LEVEL_FIELDS);
const DEFERRED_HYDRATE_CHANGE_FIELD_RE = /^changes\[(\d+)\]\.(diff|patch|content)$/u;

interface NormalizedHydrateEntry {
  readonly blobId: string;
  readonly fieldName: string;
}

// 按 6072e9be6 恢复（LP-0553）：旧位置 assets/harness/features/conversation/conversation-pane.js:89-102
function normalizeHydrateRequests(input: HydrateToolOutputInput | null | undefined): NormalizedHydrateEntry[] {
  if (!input || typeof input !== "object") return [];
  const rawList: readonly HydrateToolOutputBlobEntry[] =
    Array.isArray(input.blobs) && input.blobs.length > 0
      ? input.blobs
      : [{ blobId: input.blobId, blob_id: input.blob_id, fieldName: input.fieldName ?? input.field }];
  const entries: NormalizedHydrateEntry[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const blobId =
      typeof raw.blobId === "string" && raw.blobId.trim() ? raw.blobId.trim() : typeof raw.blob_id === "string" && raw.blob_id.trim() ? raw.blob_id.trim() : "";
    if (!blobId) continue;
    const fieldName = typeof raw.fieldName === "string" ? raw.fieldName.trim() : "";
    entries.push({ blobId, fieldName });
  }
  return entries;
}

function collectHydrateBlobIdsForInput(
  turns: readonly ThreadTurnRecord[] | undefined,
  input: HydrateToolOutputInput,
  normalizedEntries: readonly NormalizedHydrateEntry[],
): readonly string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const addId = (raw: unknown) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  };
  for (const entry of normalizedEntries) addId(entry.blobId);
  if (Array.isArray(turns) && turns.length > 0) {
    const candidates = input.turnId ? turns.filter(t => t.id === input.turnId) : turns;
    for (const turn of candidates) {
      for (const item of turn.items ?? []) {
        if (!item || typeof item !== "object") continue;
        const pipeline = describeToolOutputPipeline(item, { canHydrate: true });
        if (pipeline.mode !== "deferred") continue;
        const itemMatched =
          (input.itemId && item.id === input.itemId) ||
          (pipeline.blobId && seen.has(pipeline.blobId)) ||
          pipeline.deferredBlobs.some(entry => seen.has(entry.blobId));
        if (!itemMatched) continue;
        for (const entry of pipeline.deferredBlobs) addId(entry.blobId);
        addId(pipeline.blobId);
      }
    }
  }
  return ids;
}

// 按 6072e9be6 恢复（LP-0553）：旧位置 assets/harness/features/conversation/conversation-pane.js:155-181
function assignTopLevelHydratedField(nextItem: Record<string, unknown>, fieldName: string, hydratedText: string): void {
  if (fieldName === "deferredOutput") {
    delete nextItem.deferredOutput;
    if (nextItem.type === "commandExecution") {
      if (isDeferredToolOutputStub(nextItem.output) && typeof nextItem.aggregatedOutput === "string") {
        nextItem.output = hydratedText;
      } else {
        nextItem.aggregatedOutput = hydratedText;
      }
    } else {
      nextItem.output = hydratedText;
    }
    return;
  }
  nextItem[fieldName] = hydratedText;
  // commandExecution 的常规展示管线优先读取 backgroundOutput/aggregatedOutput/output；
  // 当仅 stdout/stderr 为延迟存根且三者为空时，同步填充 output 保证补水后可立即渲染正文。（LP-0553 按 6072e9be6 恢复）
  if (nextItem.type === "commandExecution" && (fieldName === "stdout" || fieldName === "stderr")) {
    const hasPrimaryOutput =
      typeof nextItem.backgroundOutput === "string" ||
      (typeof nextItem.aggregatedOutput === "string" && nextItem.aggregatedOutput.length > 0) ||
      (typeof nextItem.output === "string" && nextItem.output.length > 0);
    if (!hasPrimaryOutput && !isDeferredToolOutputStub(nextItem.aggregatedOutput) && !isDeferredToolOutputStub(nextItem.output)) {
      nextItem.output = hydratedText;
    }
  }
}

function applyHydratedBlobsMap(
  turn: ThreadTurnRecord,
  input: HydrateToolOutputInput,
  normalizedEntries: readonly NormalizedHydrateEntry[],
  contentByBlobId: ReadonlyMap<string, string>,
): { readonly turn: ThreadTurnRecord; readonly touchedItemKeys: readonly string[] } | null {
  if (contentByBlobId.size === 0) return null;
  let mutated = false;
  const touchedItemKeys: string[] = [];
  const field = input.field?.trim() || input.fieldName?.trim() || "output";
  const primaryBlobId =
    (typeof input.blobId === "string" && input.blobId.trim()) ||
    (typeof input.blob_id === "string" && input.blob_id.trim()) ||
    normalizedEntries[0]?.blobId ||
    "";
  const primaryContent = contentByBlobId.get(primaryBlobId) ?? [...contentByBlobId.values()][0] ?? "";
  const items = turn.items.map((item, itemIndex) => {
    const itemMatchesExplicitId = Boolean(input.itemId && item.id === input.itemId);
    let nextItem = applyChangeBlobsToItem(item, contentByBlobId);
    let itemChanged = nextItem !== item;
    // 按 6072e9be6 恢复（LP-0553 / LP-0112 / LP-0410 / LP-0636）：旧位置 assets/harness/features/conversation/conversation-pane.js:183-235 & core/object-capabilities.js:1760
    // 优先按 entries 显式 fieldName（含 changes[idx].*、deferredOutput、stdout/stderr）写回，再扫描白名单延迟拆离字段。
    const record: Record<string, unknown> = { ...(nextItem as Record<string, unknown>) };
    let recordChanged = false;
    if (itemMatchesExplicitId && normalizedEntries.length > 0) {
      let nextChanges = Array.isArray(record.changes) ? (record.changes as unknown[]).slice() : null;
      let changesMutated = false;
      for (const entry of normalizedEntries) {
        const hydratedText = contentByBlobId.get(entry.blobId);
        if (hydratedText === undefined || !entry.fieldName) continue;
        const changeMatch = entry.fieldName.match(DEFERRED_HYDRATE_CHANGE_FIELD_RE);
        if (changeMatch && nextChanges) {
          const idx = Number(changeMatch[1]);
          const changeField = changeMatch[2]!;
          const target = nextChanges[idx];
          if (idx >= 0 && idx < nextChanges.length && target && typeof target === "object") {
            nextChanges[idx] = { ...(target as Record<string, unknown>), [changeField]: hydratedText };
            changesMutated = true;
            continue;
          }
        }
        if (DEFERRED_HYDRATE_TOP_FIELD_SET.has(entry.fieldName)) {
          if (nextItem.type === "userMessage" && entry.fieldName === "content") continue;
          assignTopLevelHydratedField(record, entry.fieldName, hydratedText);
          recordChanged = true;
        }
      }
      if (changesMutated && nextChanges) {
        record.changes = nextChanges;
        recordChanged = true;
      }
    }
    for (const key of DEFERRED_TOP_LEVEL_FIELDS) {
      if (nextItem.type === "userMessage" && key === "content") continue;
      const stub = readDeferredOutputStub(record[key]);
      if (stub && contentByBlobId.has(stub.blobId)) {
        assignTopLevelHydratedField(record, key, contentByBlobId.get(stub.blobId)!);
        recordChanged = true;
      }
    }
    if (recordChanged) {
      nextItem = { ...(record as unknown as ThreadTurnItem), outputDeferred: false, hydrating: false, hydrateError: undefined };
      itemChanged = true;
    } else if (itemChanged) {
      nextItem = { ...nextItem, outputDeferred: false, hydrating: false, hydrateError: undefined };
    } else if (
      itemMatchesExplicitId ||
      (typeof item.deferredBlobId === "string" && contentByBlobId.has(item.deferredBlobId)) ||
      (typeof item.outputBlobId === "string" && contentByBlobId.has(item.outputBlobId))
    ) {
      nextItem = { ...item, [field]: primaryContent, outputDeferred: false, hydrating: false, hydrateError: undefined };
      itemChanged = true;
    }
    if (itemChanged) {
      mutated = true;
      touchedItemKeys.push(`${turn.id}:${nextItem.id ?? itemIndex}`);
    }
    return nextItem;
  });
  return mutated ? { turn: { ...turn, items }, touchedItemKeys } : null;
}

const TERMINAL_LIGHT_RELOAD_STATUSES = new Set<string>(["idle", "completed", "failed", "interrupted"]);
const TERMINAL_TURN_STATUS_SET = new Set<string>(["completed", "failed", "interrupted"]);

// 按 6072e9be6 恢复（LP-0307）：旧位置 assets/harness/features/conversation/session-reader.js:81-167
// 同谱系（touchEpoch 一致）严格按 seq > baselineRev 判定，避免常规对象替换产生假阳性导致倒插陈旧轮次或覆写服务端终态。
function createSliceTouchProbe(slice: ThreadLiveSlice | undefined, baselineEpoch: number | null, baselineRev: number) {
  if (!slice) {
    return {
      isTurnTouchedAfter: (_turnId: string) => false,
      isItemTouchedAfter: (_itemKey: string) => false,
      isFieldTouchedAfter: (_fieldKey: string) => false,
    };
  }
  const sameLineage = Number.isInteger(baselineEpoch) && (baselineEpoch as number) > 0 && slice.touchEpoch === baselineEpoch;
  const check = (seqMap: ReadonlyMap<string, number>, touchedSet: ReadonlySet<string>, key: string): boolean => {
    if (!key) return false;
    if (sameLineage) {
      return (seqMap.get(key) ?? 0) > baselineRev;
    }
    return touchedSet.has(key);
  };
  return {
    isTurnTouchedAfter: (turnId: string) => check(slice.touchedTurnSeq, slice.touchedTurns, turnId),
    isItemTouchedAfter: (itemKey: string) => check(slice.touchedItemSeq, slice.touchedItems, itemKey),
    isFieldTouchedAfter: (fieldKey: string) => check(slice.touchedFieldSeq, slice.touchedFields, fieldKey),
  };
}

function computeMaxWindowTurnSeq(turns: readonly ThreadTurnRecord[]): number | null {
  let maxSeq: number | null = null;
  for (const turn of turns) {
    const seq = (turn as { readonly turnSeq?: unknown }).turnSeq;
    if (typeof seq === "number" && Number.isInteger(seq) && seq >= 0) {
      maxSeq = maxSeq === null ? seq : Math.max(maxSeq, seq);
    }
  }
  return maxSeq;
}

function canIncludeUnpersistedTailTurn(params: {
  readonly turnId: string;
  readonly turn: ThreadTurnRecord;
  readonly idx: number;
  readonly lastSharedIdx: number;
  readonly authoritativeTurnIds: ReadonlySet<string> | null;
  readonly maxWindowTurnSeq: number | null;
  readonly liveStoreSyncState: string | null;
  readonly touchedAfterStart: boolean;
  readonly touchedSinceDetached: boolean;
  readonly wasDetached: boolean;
}): boolean {
  if (params.authoritativeTurnIds?.has(params.turnId)) return false;
  const seq = (params.turn as { readonly turnSeq?: unknown }).turnSeq;
  if (typeof seq === "number" && Number.isInteger(seq) && params.maxWindowTurnSeq !== null && seq <= params.maxWindowTurnSeq) {
    return false;
  }
  if (params.lastSharedIdx >= 0) return params.idx > params.lastSharedIdx;
  if (params.wasDetached) {
    return params.touchedAfterStart || params.touchedSinceDetached;
  }
  if (params.liveStoreSyncState === "stale") return params.touchedAfterStart;
  // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/conversation/history.js & 17-history-edit-handoff.case.mjs:2466
  // Codex 首轮编辑后，非 DETACHED 实时态中未落盘的新建进行中尾轮（如 t4-new）在无交集分页补读后仍须留在历史末尾。
  return params.touchedAfterStart || params.turn.status === "inProgress";
}

interface HistoryPageLiveMergeContext {
  readonly prevTurnsById: ReadonlyMap<string, ThreadTurnRecord>;
  readonly currentSlice: ThreadLiveSlice | undefined;
  readonly respThread: Record<string, unknown> | undefined;
  readonly afterStartProbe: TouchProbeLike;
  readonly liveThreadSettledIdle: boolean;
  readonly confirmedEditHandoffActive: boolean;
  readonly confirmedEditTurn: ThreadTurnRecord | null;
}

export interface MergeHistoryItemsWithLiveOptions {
  readonly threadViewKind?: string | null;
  readonly passiveActiveTurnId?: string | null;
  readonly touchedItemKeys?: ReadonlySet<string>;
  readonly turnTouched?: boolean;
}

function measureCompletedItemTextLength(item: ThreadTurnItem): number {
  const rec = item as Record<string, unknown>;
  if (rec.type === "agentMessage") {
    return String(rec.text || "").length;
  }
  if (rec.type === "reasoning") {
    const content = Array.isArray(rec.content) ? rec.content : [];
    return content
      .map(part => {
        if (part && typeof part === "object" && "text" in part) return String((part as { readonly text?: unknown }).text ?? "");
        return String(part ?? "");
      })
      .join("").length;
  }
  return -1;
}

// 按 6072e9be6 恢复（LP-0339 / LP-0301）：旧位置 assets/harness/features/conversation/history.js:865-935,991-1002
// 1) AGY 冷却期重连快照文本/思考严格更长且本地无新更新时补全尾段，快照更短或本地较新时绝不截断；
// 2) 非子代理视图命中 passiveActiveTurnId 时启用 passiveStreaming 保留尚未落盘的实时条目，子代理视图严格隔离。
export function mergeHistoryItemsWithLive(
  prevTurn: ThreadTurnRecord | undefined,
  serverTurn: ThreadTurnRecord,
  elevatedItemKeys?: ReadonlySet<string>,
  opts?: MergeHistoryItemsWithLiveOptions,
): ThreadTurnRecord {
  if (!prevTurn || prevTurn.items.length === 0) return serverTurn;
  const prevById = new Map<string, ThreadTurnItem>(prevTurn.items.map(it => [it.id, it]));
  const remainingLive = new Map<string, ThreadTurnItem>(prevById);
  const touchedItems = opts?.touchedItemKeys;
  const passiveStreaming = opts?.threadViewKind !== "subagent" && Boolean(opts?.passiveActiveTurnId) && opts?.passiveActiveTurnId === serverTurn.id;
  const streaming = (serverTurn.status === "inProgress" && prevTurn.status === "inProgress") || passiveStreaming;
  const liveTurnCompleted =
    opts?.turnTouched === true && typeof prevTurn.status === "string" && TERMINAL_TURN_STATUS_SET.has(prevTurn.status) && serverTurn.status === "inProgress";
  let mutated = false;
  const mergedItems = serverTurn.items.map(item => {
    const live = item?.id ? prevById.get(item.id) : undefined;
    if (item?.id) remainingLive.delete(item.id);
    if (!live) return item;
    // 按 6072e9be6 恢复（LP-0293）：静默重读对账产生的纯文本 remoteConfirmedInput 占位不得覆盖已确认编辑投影中保留的原图片/Skill/文件/视频附件。
    if (live.remoteConfirmedInput === true && item.remoteConfirmedInput === true) {
      const liveRec = live as Record<string, unknown>;
      const liveContent = Array.isArray(liveRec.content) ? liveRec.content : null;
      const itemContent = Array.isArray((item as Record<string, unknown>).content) ? ((item as Record<string, unknown>).content as unknown[]) : null;
      const preserved = {
        ...item,
        ...(liveContent && (!itemContent || liveContent.length > itemContent.length) ? { content: liveContent } : {}),
        ...(Array.isArray(liveRec.fileAttachments) && liveRec.fileAttachments.length > 0 ? { fileAttachments: liveRec.fileAttachments } : {}),
        ...(Array.isArray(liveRec.remoteImages) && liveRec.remoteImages.length > 0 ? { remoteImages: liveRec.remoteImages } : {}),
        ...(Array.isArray(liveRec.remoteVideos) && liveRec.remoteVideos.length > 0 ? { remoteVideos: liveRec.remoteVideos } : {}),
        ...(Array.isArray(liveRec.quotes) && liveRec.quotes.length > 0 ? { quotes: liveRec.quotes } : {}),
      } as ThreadTurnItem;
      mutated = true;
      return preserved;
    }
    // 按 6072e9be6 恢复（LP-0301）：旧位置 assets/harness/features/conversation/history.js:881-918
    // live 活跃态合并服务端已核对终态 -> 升级为 completed；live 已核对终态合并迟到无 ID/活跃态 -> 保持 completed 与 agentThreadId；
    // active -> active 合并亦经 mergeItemProjection 保留已绑定 agentThreadId。
    const itemKey = `${serverTurn.id}:${item.id}`;
    const keepLiveNewer = elevatedItemKeys?.has(itemKey) === true;
    const liveComplete = completedItem(live);
    const snapshotComplete = completedItem(item);
    let next: ThreadTurnItem;
    if (liveComplete || snapshotComplete) {
      let keepLive = liveComplete && !snapshotComplete;
      if (liveComplete && snapshotComplete) {
        const liveCompletedAt = (live as { readonly completedAtMs?: unknown }).completedAtMs;
        const snapCompletedAt = (item as { readonly completedAtMs?: unknown }).completedAtMs;
        const comparable =
          typeof liveCompletedAt === "number" && Number.isFinite(liveCompletedAt) && typeof snapCompletedAt === "number" && Number.isFinite(snapCompletedAt);
        const snapshotTextLen = measureCompletedItemTextLength(item);
        const liveTextLen = measureCompletedItemTextLength(live);
        // 停止冷却期或本地转录重投影会对已 completed 的同 ID 文本/思考项补充更完整尾段内容；
        // 当本地在本次历史读取后未收到新更新（!keepLiveNewer）、双方时间戳不可比且服务端快照正文严格更长时，必须采纳更完整的服务端快照。（LP-0339 按 6072e9be6 恢复）
        const snapshotTextGrew = !keepLiveNewer && !comparable && liveTextLen >= 0 && snapshotTextLen > liveTextLen;
        const liveTouched = touchedItems ? touchedItems.has(itemKey) : false;
        keepLive =
          comparable && liveCompletedAt !== snapCompletedAt
            ? (liveCompletedAt as number) > (snapCompletedAt as number)
            : keepLiveNewer ||
              (!comparable &&
                !snapshotTextGrew &&
                (liveTouched ||
                  (typeof liveCompletedAt === "number" && Number.isFinite(liveCompletedAt)) ||
                  (liveTextLen >= 0 && snapshotTextLen >= 0 && snapshotTextLen < liveTextLen)));
      }
      next = (keepLive ? mergeItemProjection(item, live) : mergeItemProjection(live, item)) as ThreadTurnItem;
    } else {
      // 按 6072e9be6 恢复（LP-0339）与 T16 对齐：双方均未完成时单调保留更长正文——
      // 若服务端补读快照正文严格更长（补齐缺口），采纳服务端快照；否则本地更新或更长时保留本地流式内容，绝不反向截断。
      const liveTextLen = measureCompletedItemTextLength(live);
      const snapshotTextLen = measureCompletedItemTextLength(item);
      const snapshotTextGrew = liveTextLen >= 0 && snapshotTextLen >= 0 && snapshotTextLen > liveTextLen;
      const keepLongerStream = liveTextLen >= 0 && snapshotTextLen >= 0 && liveTextLen > snapshotTextLen;
      next = (!snapshotTextGrew && (keepLiveNewer || keepLongerStream) ? mergeItemProjection(item, live) : mergeItemProjection(live, item)) as ThreadTurnItem;
    }
    if (next !== item) mutated = true;
    return next;
  });

  const serverRec = serverTurn as Record<string, unknown>;
  const prevRec = prevTurn as Record<string, unknown>;
  const serverIsPartialPage = serverRec.itemsPageComplete === true && serverRec.itemsComplete === false;
  let paginationOverride: Record<string, unknown> | null = null;
  if (serverIsPartialPage) {
    // 阶段 3.1（恢复旧基线 protocol/conversation/history.ts:957-977 分页前缀保留，根治 codex 01a2bc3a >40 步轮次收尾补读丢弃已加载前序步骤）：
    // 当服务端返回尾页 40 条 + remoteHistoryContext 摘要，而本地 prevTurn 内存中已持有更完整的连续前序步骤时，
    // 完整保留已加载前缀并用服务端 context 条目就地补齐 messageMetadata / fileAttachments，绝不反向截断回残缺断层态；
    // 同时不得在此提前 return，确保尾部刚到达的已确认引导消息与进行中新条目继续走下方 remainingLive 合流逻辑。
    const pageAnchors = new Set<string>(
      mergedItems
        .filter(
          it =>
            Boolean(it?.id) && (it as Record<string, unknown>).remoteHistoryContext !== true && (it as Record<string, unknown>).remoteCompactionInput !== true,
        )
        .map(it => it.id),
    );
    const overlapIdx = prevTurn.items.findIndex(it => Boolean(it?.id) && pageAnchors.has(it.id));
    if (overlapIdx > 0) {
      const mergedById = new Map<string, ThreadTurnItem>(mergedItems.filter(it => Boolean(it?.id)).map(it => [it.id, it]));
      const nonContextTail = mergedItems.filter(it => (it as Record<string, unknown>).remoteHistoryContext !== true);
      const nonContextIds = new Set<string>(nonContextTail.map(it => it.id));
      const prevWasComplete = prevRec.itemsComplete === true || (!prevRec.itemsNextCursor && prevRec.itemsComplete !== false);
      const preservedPrefix: ThreadTurnItem[] = [];
      for (let i = 0; i < overlapIdx; i += 1) {
        const prevItem = prevTurn.items[i]!;
        if (nonContextIds.has(prevItem.id)) continue;
        const contextMatch = mergedById.get(prevItem.id);
        if (contextMatch) {
          let combined = contextMatch;
          const prevWasContinuous = prevWasComplete || (prevItem as Record<string, unknown>).remoteHistoryContext !== true;
          if (prevWasContinuous && (combined as Record<string, unknown>).remoteHistoryContext === true) {
            const { remoteHistoryContext: _drop, ...clean } = combined as Record<string, unknown>;
            combined = clean as ThreadTurnItem;
          }
          preservedPrefix.push(combined);
        } else {
          preservedPrefix.push(prevItem);
          remainingLive.delete(prevItem.id);
        }
      }
      if (preservedPrefix.length > 0) {
        mergedItems.splice(0, mergedItems.length, ...preservedPrefix, ...nonContextTail);
        mutated = true;
      }
      if (prevWasComplete) {
        paginationOverride = {
          itemsComplete: true,
          itemsNextCursor: null,
          itemsView: "full",
        };
      } else if (typeof prevRec.itemsNextCursor === "string" && prevRec.itemsNextCursor) {
        paginationOverride = {
          itemsComplete: false,
          itemsNextCursor: prevRec.itemsNextCursor,
          ...(prevRec.itemsCursorAnchor !== undefined ? { itemsCursorAnchor: prevRec.itemsCursorAnchor } : {}),
        };
      }
    }
  }

  if (remainingLive.size > 0) {
    for (const live of remainingLive.values()) {
      const itemKey = `${serverTurn.id}:${live.id}`;
      const keepLiveNewer = elevatedItemKeys?.has(itemKey) === true;
      const liveTouched = touchedItems ? touchedItems.has(itemKey) : false;
      const liveIdentities = new Set<string>();
      for (const id of sentMessageIdentities(live) as string[]) {
        if (typeof id === "string" && id.trim()) liveIdentities.add(id.trim());
      }
      for (const extra of [live.clientId, live.clientMessageId, live.serverUserMessageId, live.nativeId]) {
        if (typeof extra === "string" && extra.trim()) liveIdentities.add(extra.trim());
      }
      const hasMatchedNativeUser = Boolean(
        live.remoteConfirmedInput === true &&
          liveIdentities.size > 0 &&
          mergedItems.some(entry => {
            if (entry.type !== "userMessage") return false;
            const entryIds = [...(sentMessageIdentities(entry) as string[]), entry.clientId, entry.clientMessageId, entry.serverUserMessageId, entry.nativeId];
            return entryIds.some(id => typeof id === "string" && id.trim().length > 0 && liveIdentities.has(id.trim()));
          }),
      );
      const isPromotedInPartialHole =
        isPartialTurnSummary(serverTurn) && live.remotePendingInput === false && (live as { readonly pendingSteering?: boolean }).pendingSteering !== true;
      const keepConfirmedProjection = live.remoteConfirmedInput === true && !hasMatchedNativeUser && !isPromotedInPartialHole;
      if (!keepConfirmedProjection && !keepLiveNewer && !((streaming || liveTurnCompleted) && (liveTouched || live.status === "inProgress"))) continue;
      const index = prevTurn.items.findIndex(candidate => candidate.id === live.id);
      const nextSibling = prevTurn.items.slice(index + 1).find(candidate => mergedItems.some(entry => entry.id === candidate.id));
      let insertion = nextSibling ? mergedItems.findIndex(entry => entry.id === nextSibling.id) : mergedItems.length;
      if (!nextSibling && (live as { readonly pendingSteering?: boolean }).pendingSteering !== true) {
        while (insertion > 0 && (mergedItems[insertion - 1] as { readonly pendingSteering?: boolean } | undefined)?.pendingSteering === true) {
          insertion -= 1;
        }
      }
      mergedItems.splice(insertion, 0, live);
      mutated = true;
    }
  }

  if (!mutated && !paginationOverride) return serverTurn;
  return { ...serverTurn, ...(paginationOverride ?? {}), items: mergedItems } as ThreadTurnRecord;
}

type PlanAnnotatedTurn = ThreadTurnRecord & {
  readonly remotePlanEpoch?: unknown;
  readonly remotePlanRevision?: unknown;
  readonly _nativeUserId?: unknown;
  readonly _process?: unknown;
  readonly _nativeDone?: unknown;
  readonly itemsComplete?: unknown;
};

type TouchProbeLike = {
  readonly isTurnTouchedAfter: (turnId: string) => boolean;
  readonly isItemTouchedAfter: (itemKey: string) => boolean;
  readonly isFieldTouchedAfter: (fieldKey: string) => boolean;
} | null;

// 按 6072e9be6 恢复（LP-0098）：旧位置 assets/harness/features/conversation/history.js:761-774,987
// Codex 任务计划历史合流保护：同 remotePlanEpoch 低修订号或读取期间实时触达不得倒退；新引擎代次无 plan 时不得保留旧缓存或无代次旧缓存。
function stripMigratedSplitTurnPrevItems(prevTurn: ThreadTurnRecord | undefined, splitChildTurns: readonly ThreadTurnRecord[]): ThreadTurnRecord | undefined {
  if (!prevTurn || splitChildTurns.length === 0) return prevTurn;
  const migratedItemIds = new Set<string>();
  for (const child of splitChildTurns) {
    for (const childItem of child.items) {
      if (childItem?.id) migratedItemIds.add(childItem.id);
    }
  }
  if (migratedItemIds.size === 0) return prevTurn;
  const keptPrevItems = prevTurn.items.filter(it => !it?.id || !migratedItemIds.has(it.id));
  return keptPrevItems.length !== prevTurn.items.length ? { ...prevTurn, items: keptPrevItems } : prevTurn;
}

function filterReturnedPendingSteeringItems(turn: ThreadTurnRecord, liveQueued: readonly ThreadQueueMessage[] | undefined): ThreadTurnRecord {
  if (!liveQueued || liveQueued.length === 0 || !turn.items.some(it => it?.type === "userMessage" && it.pendingSteering === true)) {
    return turn;
  }
  const returnedIds = new Set<string>();
  for (const msg of liveQueued) {
    if (!msg || msg.remoteDeliveryState === "accepted" || msg.action === "compact") continue;
    for (const mid of sentMessageIdentities(msg) as string[]) returnedIds.add(mid);
  }
  if (returnedIds.size === 0) return turn;
  const filtered = turn.items.filter(
    it => !(it?.type === "userMessage" && it.pendingSteering === true && (sentMessageIdentities(it) as string[]).some(mid => returnedIds.has(mid))),
  );
  return filtered.length !== turn.items.length ? { ...turn, items: filtered } : turn;
}

function reconcileTurnPlanWithLive(
  prevTurn: ThreadTurnRecord | undefined,
  nextTurn: ThreadTurnRecord,
  serverTurn: ThreadTurnRecord,
  afterStartProbe: TouchProbeLike,
  planMigratedToSplitTurn = false,
): ThreadTurnRecord {
  const prev = prevTurn as PlanAnnotatedTurn | undefined;
  const snap = serverTurn as PlanAnnotatedTurn;
  const prevEpoch = typeof prev?.remotePlanEpoch === "string" && prev.remotePlanEpoch ? prev.remotePlanEpoch : undefined;
  const snapEpoch = typeof snap.remotePlanEpoch === "string" && snap.remotePlanEpoch ? snap.remotePlanEpoch : undefined;
  const prevRev = typeof prev?.remotePlanRevision === "number" && Number.isSafeInteger(prev.remotePlanRevision) ? prev.remotePlanRevision : undefined;
  const snapRev = typeof snap.remotePlanRevision === "number" && Number.isSafeInteger(snap.remotePlanRevision) ? snap.remotePlanRevision : undefined;
  const livePlan = Boolean(
    afterStartProbe?.isFieldTouchedAfter(`${serverTurn.id}:plan`) ||
      (prevEpoch && prevEpoch === snapEpoch && prevRev !== undefined && snapRev !== undefined && prevRev > snapRev),
  );
  // 阶段 3.1 返工（antigravity-8e00857f 实证）+ R2 复验 Neon P1：服务端 remote/resync 将带引导轮次拆分为 -steer-turn-* 子轮并把 plan 迁至子轮后，
  // 即便读取期间父轮曾收到实时 turn/plan/updated（livePlan=true），严禁再把拆轮前缓存的 prev.plan 粘回原父轮，保证流式终态与冷重载一致。
  if (!Array.isArray(snap.plan) && planMigratedToSplitTurn) {
    const cleaned: Record<string, unknown> = { ...nextTurn };
    delete cleaned.plan;
    delete cleaned.remotePlanRevision;
    return cleaned as unknown as ThreadTurnRecord;
  }
  if (livePlan && prev) {
    return {
      ...nextTurn,
      plan: prev.plan,
      ...(prevEpoch !== undefined ? { remotePlanEpoch: prevEpoch } : {}),
      ...(prevRev !== undefined ? { remotePlanRevision: prevRev } : {}),
    };
  }
  if (!Array.isArray(snap.plan)) {
    // 服务重建后的新代次没有旧计划的恢复证据，不能继续把旧浏览器缓存当作当前任务。（LP-0098 按 6072e9be6 恢复）
    if (prev && snapEpoch && prevEpoch !== snapEpoch) {
      const cleaned: Record<string, unknown> = { ...nextTurn, remotePlanEpoch: snapEpoch };
      delete cleaned.plan;
      delete cleaned.remotePlanRevision;
      return cleaned as unknown as ThreadTurnRecord;
    }
    if (prev?.plan !== undefined) {
      return {
        ...nextTurn,
        plan: prev.plan,
        ...(prevEpoch !== undefined ? { remotePlanEpoch: prevEpoch } : {}),
        ...(prevRev !== undefined ? { remotePlanRevision: prevRev } : {}),
      };
    }
  }
  return nextTurn;
}

// 按 6072e9be6 恢复（LP-0098）并按阶段 0.5 统一推送演进：
// Claude 完整历史轮次与实时 item/updated 共用正式条目编号，不再维护临时预览；
// 读取开始后收到的完整通知优先，单条目更新委托 mergeClaudeLiveItemsIntoSnapshot 保序合流。
function hasClaudeAuthoritativeWaveSeal(turn: ThreadTurnRecord | undefined): boolean {
  if (!turn || turn.status === "inProgress") return false;
  if (typeof turn.status === "string" && TERMINAL_TURN_STATUS_SET.has(turn.status)) return true;
  return Boolean(turn.items?.some(it => (it as Record<string, unknown> | undefined)?.waveCompleted === true));
}

function mergeClaudeCompleteHistoryTurn(
  prevTurn: ThreadTurnRecord | undefined,
  serverTurn: ThreadTurnRecord,
  afterStartProbe: TouchProbeLike,
  liveThreadSettledIdle = false,
): ThreadTurnRecord | null {
  const snap = serverTurn as PlanAnnotatedTurn;
  if (!snap._nativeUserId || snap.itemsComplete !== true) return null;
  const prev = prevTurn as PlanAnnotatedTurn | undefined;
  // 阶段 3.1（修复诱因 ①B）：实时 claude/history/updated 已将当前轮次落定为非 inProgress（如 unknown + waveCompleted），
  // 迟到返回的在途 HTTP 历史快照（仍带 status: "inProgress"）严禁把已收尾轮次倒退回 inProgress。
  const prevAlreadySettled =
    Boolean(prev && prev.status !== "inProgress" && snap.status === "inProgress") && (liveThreadSettledIdle || hasClaudeAuthoritativeWaveSeal(prev));
  const authoritative = prev && (afterStartProbe?.isTurnTouchedAfter(serverTurn.id) || prevAlreadySettled) ? prev : snap;
  const items: ThreadTurnItem[] =
    authoritative === snap && prev
      ? (mergeClaudeLiveItemsIntoSnapshot(
          authoritative.items ?? [],
          prev.items ?? [],
          itemId => afterStartProbe?.isItemTouchedAfter(`${serverTurn.id}:${itemId}`) === true,
          snap.status,
        ) as ThreadTurnItem[])
      : [...(authoritative.items ?? [])];
  return { ...authoritative, items };
}

function toLiveFingerprintView(
  slice: ThreadLiveSlice | undefined,
  opts?: { readonly knownTurnCount?: number | null },
): Readonly<Record<string, unknown>> | null {
  if (!slice || slice.turns.length === 0) return null;
  const turnsMap = new Map<string, ThreadTurnRecord>();
  for (const turn of slice.turns) {
    if (turn?.id) turnsMap.set(turn.id, turn);
  }
  const knownTurnCount =
    opts && typeof opts.knownTurnCount === "number" && Number.isInteger(opts.knownTurnCount)
      ? opts.knownTurnCount
      : typeof slice.totalTurns === "number" && Number.isInteger(slice.totalTurns)
        ? slice.totalTurns
        : slice.turns.length;
  return {
    thread: slice.thread,
    turns: turnsMap,
    knownTurnCount,
    hydrated: true,
    syncState: slice.syncState,
  };
}

// 按 6072e9be6 恢复（LP-0101）：旧位置 assets/harness/features/conversation/compaction.js:497-514
function compactionEventMatches(
  current: CompactionRecord | undefined,
  item: Readonly<Record<string, unknown>> | null | undefined,
  turnId: string | null,
  completed = false,
): boolean {
  if (!current || current.state === "idle") return true;
  if (completed && current.receiptId && !current.turnId && (!current.itemId || current.itemId === "pending-manual-context-compaction")) return false;
  if (
    current.receiptId &&
    !current.itemId &&
    !current.turnId &&
    current.baselineItemId &&
    item?.id === current.baselineItemId &&
    turnId === current.baselineTurnId
  ) {
    return false;
  }
  if (current.itemId && current.itemId !== "pending-manual-context-compaction" && typeof item?.id === "string" && current.itemId !== item.id) return false;
  if (current.turnId && turnId && current.turnId !== turnId) return false;
  return !(current.receiptId && !current.turnId && (!current.itemId || current.itemId === "pending-manual-context-compaction") && item?.source === "automatic");
}

const threadDisplayCacheListeners = new Set<() => void>();

// 按 6072e9be6 恢复（LP-0068）：持久化目标/队列展示缓存异步恢复或后台事件更新时通知主壳轻量刷新展示回退。
export function subscribeThreadDisplayCacheRevision(listener: () => void): () => void {
  threadDisplayCacheListeners.add(listener);
  return () => {
    threadDisplayCacheListeners.delete(listener);
  };
}

export function notifyThreadDisplayCacheRevision(): void {
  for (const listener of threadDisplayCacheListeners) {
    listener();
  }
}

const beforeHistoryCommitFlushersByStore = new WeakMap<object, Set<(threadId: string) => void>>();

/** 阶段 1 返工 F1-4：按 threadLiveStore 实例关联事件桥的待提交增量冲刷器，历史写进正文之前自动先放出攒着的增量。 */
export function registerBeforeHistoryCommitFlusher(liveStore: object, flusher: (threadId: string) => void): () => void {
  let bucket = beforeHistoryCommitFlushersByStore.get(liveStore);
  if (!bucket) {
    bucket = new Set<(threadId: string) => void>();
    beforeHistoryCommitFlushersByStore.set(liveStore, bucket);
  }
  bucket.add(flusher);
  return () => {
    const cur = beforeHistoryCommitFlushersByStore.get(liveStore);
    if (!cur) return;
    cur.delete(flusher);
    if (cur.size === 0) beforeHistoryCommitFlushersByStore.delete(liveStore);
  };
}

function flushBeforeHistoryCommitForStore(liveStore: object, threadId: string): void {
  const bucket = beforeHistoryCommitFlushersByStore.get(liveStore);
  if (!bucket || bucket.size === 0) return;
  for (const flusher of [...bucket]) {
    flusher(threadId);
  }
}

function extractAttachmentsFromTurnItem(turn: ThreadTurnRecord | undefined, messageId: string | null): MessageEditOriginalAttachments | null {
  if (!turn || !Array.isArray(turn.items)) return null;
  const target =
    (messageId ? turn.items.find(it => it?.id === messageId && it.type === "userMessage") : null) ?? turn.items.find(it => it?.type === "userMessage");
  if (!target) return null;
  const rec = target as Record<string, unknown>;
  const content = Array.isArray(rec.content)
    ? rec.content.filter(part => part && typeof part === "object" && (part as Record<string, unknown>).type !== "text")
    : [];
  const fileAttachments = Array.isArray(rec.fileAttachments) ? rec.fileAttachments : [];
  const remoteImages = Array.isArray(rec.remoteImages) ? rec.remoteImages : [];
  const remoteVideos = Array.isArray(rec.remoteVideos) ? rec.remoteVideos : [];
  if (content.length === 0 && fileAttachments.length === 0 && remoteImages.length === 0 && remoteVideos.length === 0) return null;
  return {
    ...(content.length > 0 ? { content } : {}),
    ...(fileAttachments.length > 0 ? { fileAttachments } : {}),
    ...(remoteImages.length > 0 ? { remoteImages } : {}),
    ...(remoteVideos.length > 0 ? { remoteVideos } : {}),
  };
}

class ConversationControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly sidebarStore: SidebarStoreHook;
  private readonly storage: SimpleStorageLike | null;
  private readonly draftAdapter: ReturnType<typeof createDraftPersistenceAdapter> | null;
  private getActiveMessageEditFn: (() => ActiveMessageEditSnapshot | null) | null;
  private onAbortIdleMessageEditFn: ((threadId: string, options: { readonly reason: string }) => unknown) | null;
  private onCancelMessageEditFn: ((threadId?: string) => void) | null;
  private readonly onScheduleEditReceiptPollFn:
    | ((params: {
        readonly ownerKey: ReceiptOwnerKey;
        readonly receiptId: string;
        readonly delayMs: number;
        readonly threadId: string;
        readonly clientUserMessageId: string;
        readonly text: string;
      }) => void)
    | null;
  private readonly onEditMessageSettledFn:
    | ((params: { readonly threadId: string; readonly receiptId?: string | null; readonly clientMessageId?: string | null }) => void)
    | null;
  private readonly getStreamStateFn: (() => StreamStateSnapshot | null) | null;
  private readonly readCache: ConversationReadCacheLike | null;
  private readonly paneKind: ConversationPaneKind;
  private paneIdentity: ConversationPaneIdentity;
  private readonly activeReads = new Map<string, AbortController>();
  private readonly activeReadThreads = new Map<string, string>();
  private readonly inFlightMediaRefreshes = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly targets: Map<string, Set<string>>;
      readonly mediaReadVersion: number;
      promise: Promise<Map<string, ThreadTurnItem> | null> | null;
    }
  >();
  private mediaReadSequence = 0;
  // 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:65,232-237；
  // 维护按会话隔离的 mediaReadVersion 与订阅列表，历史读取与单轮图片刷新成功后推进版本号通知失败占位自动重载。
  private readonly mediaReadVersionByThread = new Map<string, number>();
  private readonly mediaReadListeners = new Set<() => void>();
  private followMessagesState = true;
  private readonly activeReadSuppressionTokens = new Map<string, { readonly storeToken: number; readonly protoToken: unknown }>();
  private readonly pendingTranscriptPersists = new Map<
    string,
    { readonly threadId: string; readonly cancel: (dropStaged?: boolean) => void; readonly run: () => void }
  >();
  private readonly onFailedRecoverySavedFn: ((record: FailedInputRecoveryRecord) => void) | null;
  private readonly persistTranscriptSnapshotFn: ((threadId: string, snapshot: Record<string, unknown>) => void) | null;
  private readonly rememberReadingPositionFn: ((position: Record<string, unknown> | null) => void) | null;
  private readonly liveThreadLimitFn: () => number;
  private readonly hasCustomSetTimer: boolean;
  private readonly setTimerFn: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimerFn: (timerId: unknown) => void;
  private readonly onNoticeFn: ((message: string, isError?: boolean) => void) | null;
  private readonly onCompactionQueuedResultFn: ((threadId: string, result: Readonly<Record<string, unknown>>) => void) | null;
  private readonly getCompactionCapabilitiesFn: (() => Readonly<{ readonly compactionItemEvents?: boolean }> | null) | null;
  private readonly getSelectionVersionFn: (() => number) | null;
  private readonly onForceSelectThreadFn: ((threadId: string) => void) | null;
  private readonly onFollowMessagesChangeFn: ((threadId: string, follow: boolean) => void) | null;
  private readonly onWakeEditReceiptFn: ((threadId: string, clientMessageId: string) => void) | null;
  private readonly onCancelTranscriptPersistFn: ((threadId: string) => void) | null;
  private readonly lifecycleHooks: ConversationLifecycleHooks;
  private readonly isBackendOnlineFn: ((threadId: string) => boolean) | null;
  private readonly isPaneVisibleFn: (() => boolean) | null;
  private readonly onThreadReadFn: ((threadId: string) => void) | null;
  private readonly onBeforeHistoryCommitFn: ((threadId: string) => void) | null;
  private readonly onHistoryCommittedFn: ((threadId: string) => boolean) | null;
  private readonly getFollowMessagesFn: (() => boolean) | null;
  private readonly onDeferredSidebarReloadFn: (() => void) | null;
  private readonly confirmActionFn: ((title: string, body: string, confirmLabel?: string, danger?: boolean, kind?: string) => Promise<boolean>) | null;
  private readonly onCompactionUnlockedFn: ((threadId: string) => void) | null;
  private readonly onRebindFn: ((options: { readonly expectDraftRestore: boolean }) => void) | null;
  private bindingToken: string = String(randomId());
  private lifecycleState: ReturnType<typeof createSessionLifecycleState>;
  private lastExecutedEffects: string[] = [];
  private leasedThreadId: string | null = null;
  private selectionVersion = 0;
  private readonly inFlightHydrates = new Map<string, InFlightHydrateRecord>();
  private readonly inFlightBlobPromises = new Map<string, Promise<string>>();
  private readonly hydratedBlobs = new Map<string, string>();
  private hydratedBlobsBytes = 0;
  private unsubscribeThreadEviction: (() => void) | null = null;
  private readonly inFlightMarkReads = new Map<string, Promise<{ readonly reported: boolean; readonly suppressed: boolean }>>();
  private readonly compactions = new Map<string, CompactionRecord>();
  private readonly pendingCompactionStartTimers = new Map<string, unknown>();
  private readonly pendingRevertReloadTimers = new Map<string, unknown>();
  private readonly pendingDeltaGapResyncThreads = new Set<string>();
  private readonly gapResyncAt = new Map<string, number>();
  private readonly gapResyncTimers = new Map<string, unknown>();
  private readonly pendingRenderDirtyThreads = new Set<string>();
  private readonly activeSelections = new Map<symbol, string>();
  private readonly inFlightCompactionStops = new Map<string, Promise<{ readonly submitted: boolean; readonly ok: boolean; readonly reason?: string }>>();
  private protocolLease: { readonly scope: string; readonly threadId: string } | null = null;
  private disposed = false;

  constructor(options: ConversationControllerOptions) {
    this.paneKind = options.paneKind ?? "main";
    this.deps = resolveRuntimeStores(options, { isSidePanel: this.paneKind !== "main" });
    this.sidebarStore = options.sidebarStore ?? useSidebarStore;
    this.storage = resolveBrowserStorage("sessionStorage", options.storage);
    const localBacking = options.draftBacking ?? this.createDefaultLocalBacking();
    this.draftAdapter = localBacking
      ? createDraftPersistenceAdapter(localBacking, "elves:drafts:v2", {
          sessionStorage: this.storage,
          getDeviceId: () => this.deps.sessionStore.getState().deviceId || "",
        })
      : null;
    this.getActiveMessageEditFn = options.getActiveMessageEdit ?? null;
    this.onAbortIdleMessageEditFn = options.onAbortIdleMessageEdit ?? null;
    this.onCancelMessageEditFn = options.onCancelMessageEdit ?? null;
    this.onScheduleEditReceiptPollFn = options.onScheduleEditReceiptPoll ?? null;
    this.onEditMessageSettledFn = options.onEditMessageSettled ?? null;
    this.getStreamStateFn = options.getStreamState ?? null;
    this.readCache = options.readCache ?? null;
    this.onFailedRecoverySavedFn = options.onFailedRecoverySaved ?? null;
    this.persistTranscriptSnapshotFn = options.persistTranscriptSnapshot ?? null;
    this.rememberReadingPositionFn = options.rememberReadingPosition ?? null;
    this.liveThreadLimitFn = options.liveThreadLimit ?? (() => Number(currentLiveThreadLimit() ?? 1));
    this.hasCustomSetTimer = typeof options.setTimer === "function";
    this.setTimerFn = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimerFn = options.clearTimer ?? (id => clearTimeout(id as ReturnType<typeof setTimeout>));
    this.onNoticeFn = options.onNotice ?? null;
    this.onCompactionQueuedResultFn = options.onCompactionQueuedResult ?? null;
    this.getCompactionCapabilitiesFn = options.getCompactionCapabilities ?? null;
    this.getSelectionVersionFn = options.getSelectionVersion ?? null;
    this.onForceSelectThreadFn = options.onForceSelectThread ?? null;
    this.onFollowMessagesChangeFn = options.onFollowMessagesChange ?? null;
    this.onWakeEditReceiptFn = options.onWakeEditReceipt ?? null;
    this.onCancelTranscriptPersistFn = options.onCancelTranscriptPersist ?? null;
    this.lifecycleHooks = options.lifecycleHooks ?? {};
    this.isBackendOnlineFn = options.isBackendOnline ?? null;
    this.isPaneVisibleFn = options.isPaneVisible ?? null;
    this.onThreadReadFn = options.onThreadRead ?? null;
    this.onBeforeHistoryCommitFn = options.onBeforeHistoryCommit ?? null;
    this.onHistoryCommittedFn = options.onHistoryCommitted ?? null;
    this.getFollowMessagesFn = options.getFollowMessages ?? null;
    this.onDeferredSidebarReloadFn = options.onDeferredSidebarReload ?? null;
    this.confirmActionFn = options.confirmAction ?? null;
    this.onCompactionUnlockedFn = options.onCompactionUnlocked ?? null;
    this.onRebindFn = options.onRebind ?? null;
    const paneId = options.paneId ?? `${this.paneKind}-pane`;
    this.paneIdentity = createConversationPaneIdentity({
      paneId,
      paneKind: this.paneKind,
      threadId: options.initialThreadId ?? null,
      backend: options.backend,
      instanceId: options.instanceId,
      capabilityOverrides: options.capabilityOverrides,
    });
    this.lifecycleState = createSessionLifecycleState({
      ephemeral: typeof options.ephemeral === "boolean" ? options.ephemeral : this.paneKind === "side" ? null : false,
    });
    activeConversationControllers.add(this);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", this.handleWindowPageHide);
    }
    this.unsubscribeThreadEviction = this.deps.liveStore.getState().subscribeThreadEviction(evicted => {
      if (evicted === "all") {
        this.clearHydratedBlobs();
        return;
      }
      for (const tid of evicted) {
        this.evictHydratedBlobsForThread(tid);
      }
    });
    if (options.initialThreadId) {
      this.syncSessionLease(options.initialThreadId);
    }
    this.restoreCompactions();
  }

  // 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/conversation/conversation-pane.js:661-675；
  // 同步维护 React threadLiveStore 与协议层 session-model 的独立面板租约，供双面板隔离与登出清零。
  private syncSessionLease(nextThreadId: string | null): void {
    const trimmed = typeof nextThreadId === "string" ? nextThreadId.trim() : "";
    const target = trimmed || null;
    const nextScope = target ? this.scope() : "";
    if (
      this.leasedThreadId === target &&
      ((!target && !this.protocolLease) || (this.protocolLease?.threadId === target && this.protocolLease.scope === nextScope))
    ) {
      return;
    }
    const prevLeased = this.leasedThreadId;
    const live = this.deps.liveStore.getState();
    this.leasedThreadId = target;
    // 先为目标会话续租并刷新 LRU，再释放旧会话租约并按 liveThreadCacheLimit 驱动超限空闲会话淘汰，
    // 防止切回池内最旧会话时先释放旧租约误把目标会话提前驱逐（OPT-052）。
    if (target && prevLeased !== target) {
      live.acquireSessionLease(target, this.paneIdentity.paneId);
      live.touchThread(target);
    }
    if (target && nextScope && (!this.protocolLease || this.protocolLease.threadId !== target || this.protocolLease.scope !== nextScope)) {
      if (this.protocolLease) {
        releaseProtocolSessionLease(this.protocolLease.scope, this.protocolLease.threadId, this.paneIdentity.paneId);
      }
      acquireProtocolSessionLease(nextScope, target, this.paneIdentity.paneId);
      this.protocolLease = { scope: nextScope, threadId: target };
    } else if ((!target || !nextScope) && this.protocolLease) {
      releaseProtocolSessionLease(this.protocolLease.scope, this.protocolLease.threadId, this.paneIdentity.paneId);
      this.protocolLease = null;
    }
    if (prevLeased && prevLeased !== target) {
      live.releaseSessionLease(prevLeased, this.paneIdentity.paneId, { maxCached: this.liveThreadLimitFn() });
    }
  }

  releaseSessionLease = (): void => {
    this.syncSessionLease(null);
  };

  getLastExecutedEffects = (): readonly string[] => [...this.lastExecutedEffects];

  getLifecycleState = (): ReturnType<typeof createSessionLifecycleState> => this.lifecycleState;

  // 按 6072e9be6 恢复（LP-0622）：旧位置 assets/harness/features/messages/media.js:65,232-237
  // 内联图片在服务重启后经内容哈希重新注册仍保留同一 URL；只有服务端完成更新一轮历史读取（mediaVersion 推进）时，
  // 才放弃旧的“重试图片”失败占位并重新加载，避免流式重绘反复触发 404，也避免缓存先 404 后永远卡死在失败按钮。（LP-0622 按 6072e9be6 恢复）
  getMediaReadVersion = (threadId: string | null | undefined): number => {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    return id ? (this.mediaReadVersionByThread.get(id) ?? 0) : 0;
  };

  subscribeMediaReadVersion = (listener: () => void): (() => void) => {
    this.mediaReadListeners.add(listener);
    return () => {
      this.mediaReadListeners.delete(listener);
    };
  };

  private advanceMediaReadVersion(threadId: string, explicitVersion?: number): number {
    const id = threadId.trim();
    if (!id) return 0;
    const next = typeof explicitVersion === "number" && explicitVersion > 0 ? explicitVersion : (this.mediaReadSequence += 1);
    if (next > this.mediaReadSequence) this.mediaReadSequence = next;
    const prev = this.mediaReadVersionByThread.get(id) ?? 0;
    const applied = Math.max(prev, next);
    this.mediaReadVersionByThread.set(id, applied);
    for (const listener of this.mediaReadListeners) {
      listener();
    }
    return applied;
  }

  // 按 6072e9be6 恢复（LP-0638）：旧位置 assets/harness/features/messages/user-content.js:374
  // 同步面板实时滚底跟随状态，供被动已读上报在滚离底部查看旧历史时拦截误消未读蓝点。
  setFollowMessages = (follow: boolean): void => {
    this.followMessagesState = follow !== false;
  };

  // 按 6072e9be6 恢复（LP-0555）：旧位置 assets/harness/features/conversation/conversation-pane.js:2211-2229
  // 统一重置正文视图状态：以「重置正文视图」中止在途读请求、清空窗口化状态/流式节拍器/水合缓存/版本追踪/sessionPlan，
  // 并将 lifecycleState.historyFetch 复位为 idle 且将 stale freshness 复位为 unknown。
  resetTranscriptState = (
    rawThreadId?: string | null,
  ): {
    readonly handled: boolean;
    readonly abortedReads: number;
    readonly clearedPacerEntries: number;
    readonly lifecycleState: ReturnType<typeof createSessionLifecycleState>;
  } => {
    if (this.disposed) {
      return {
        handled: false,
        abortedReads: 0,
        clearedPacerEntries: 0,
        lifecycleState: this.lifecycleState,
      };
    }
    const targetId = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    const abortedReads = targetId ? this.abortThreadReads(targetId, "重置正文视图") : this.abortDisplayReads("重置正文视图");
    const clearedPacerEntries = targetId ? clearProtocolStreamPacerForThread(targetId) : streamPacerExternalStore.clearAllPacerEntries();
    if (targetId) clearWaveWatermarksForThread(targetId);
    else clearAllWaveWatermarks();
    if (!targetId) clearStreamPacer();
    if (targetId) {
      clearThreadInlineError(targetId);
      this.pendingRenderDirtyThreads.delete(targetId);
      const threadPrefix = `${targetId}:`;
      for (const [key, rec] of [...this.inFlightHydrates.entries()]) {
        if (key.startsWith(threadPrefix) || key.includes(JSON.stringify(targetId))) {
          activeHydrationTaskRegistry.delete(rec);
          this.inFlightHydrates.delete(key);
        }
      }
      for (const key of [...this.inFlightBlobPromises.keys()]) {
        if (key.startsWith(threadPrefix) || key.includes(JSON.stringify(targetId))) {
          this.inFlightBlobPromises.delete(key);
        }
      }
      const nowMs = this.deps.now();
      const live = this.deps.liveStore.getState();
      const existingSlice = live.byThreadId[targetId];
      if (existingSlice) {
        live.setWindowMode(targetId, {
          windowMode: "live_tail",
          anchorTurnId: null,
          anchorTurnSeq: null,
          olderCursor: null,
          hasOlder: false,
          hasNewer: false,
          totalTurns: null,
          updatedAt: nowMs,
        });
        live.putLiveSnapshot(
          targetId,
          {
            thread: existingSlice.thread,
            turns: [],
            order: null,
            sessionPlan: null,
            transcriptEvents: [],
            savedView: null,
            olderCursor: null,
            hasOlder: false,
            hasNewer: false,
            totalTurns: null,
            syncState: existingSlice.syncState,
            updatedAt: nowMs,
          },
          { resetTouches: true },
        );
        live.ingestTurnsPatch(targetId, {
          mode: "replace",
          turns: [],
          order: null,
          transcriptEvents: [],
          sessionPlan: null,
          savedView: null,
          olderCursor: null,
          hasOlder: false,
          hasNewer: false,
          totalTurns: null,
          historyError: "",
          historyErrorCode: "",
          transcriptChecking: false,
          updatedAt: nowMs,
        });
      }
    } else {
      this.pendingRenderDirtyThreads.clear();
      this.clearHydrationState();
    }
    this.lifecycleState = {
      ...this.lifecycleState,
      historyFetch: { ...this.lifecycleState.historyFetch, status: "idle", error: "" },
      freshness: this.lifecycleState.freshness === "stale" ? "unknown" : this.lifecycleState.freshness,
    };
    return {
      handled: true,
      abortedReads,
      clearedPacerEntries,
      lifecycleState: this.lifecycleState,
    };
  };

  // 按 6072e9be6 恢复（LP-0296）：旧位置 assets/harness/features/conversation/session-reader.js:282-390 & conversation-pane.test.mjs:1632
  // 统一经 reduceSessionLifecycle 真实执行 clearTranscript / removeLiveStore / stripLiveFields / releasePresence / markThreadNotLoaded / markSideThreadExpired 等声明式副作用。
  dispatchLifecycle = (
    event: Readonly<Record<string, unknown>>,
    ctx: { readonly threadId?: string | null; readonly ephemeral?: boolean } = {},
  ): { readonly state: unknown; readonly effects: readonly string[] } => {
    const targetId = (ctx.threadId ?? this.paneIdentity.threadId ?? "").trim();
    if (typeof ctx.ephemeral === "boolean") {
      this.lifecycleState = createSessionLifecycleState({ ephemeral: ctx.ephemeral });
    }
    const reduced = reduceSessionLifecycle(this.lifecycleState, event) as {
      readonly state: ReturnType<typeof createSessionLifecycleState>;
      readonly effects: readonly string[];
    };
    this.lifecycleState = reduced.state;
    const effects = Array.isArray(reduced.effects) ? [...reduced.effects] : [];
    const executed: string[] = [];
    const live = this.deps.liveStore.getState();
    for (const effect of effects) {
      executed.push(effect);
      if (effect === "clearTranscript" && targetId) {
        if (live.byThreadId[targetId]) {
          live.ingestTurnsPatch(targetId, { mode: "replace", turns: [], transcriptEvents: [], olderCursor: null, hasOlder: false, updatedAt: this.deps.now() });
        }
      } else if (effect === "removeLiveStore" && targetId) {
        live.removeThread(targetId);
      } else if (effect === "stripLiveFields" && targetId) {
        if (this.deps.liveStore.getState().byThreadId[targetId]) {
          this.deps.liveStore.getState().ingestThreadMeta(targetId, { status: { type: "idle" }, requests: [], updatedAt: this.deps.now() });
          this.deps.liveStore.getState().ingestStatus(targetId, { status: { type: "idle" }, updatedAt: this.deps.now() });
        }
      } else if (effect === "markThreadNotLoaded" && targetId) {
        if (this.deps.liveStore.getState().byThreadId[targetId]) {
          this.deps.liveStore.getState().ingestThreadMeta(targetId, { status: { type: "notLoaded" }, updatedAt: this.deps.now() });
          this.deps.liveStore.getState().ingestStatus(targetId, { status: { type: "notLoaded" }, updatedAt: this.deps.now() });
        }
      } else if ((effect === "markThreadExpired" || effect === "markSideThreadExpired") && targetId) {
        // 按 6072e9be6 恢复（LP-0088 / LP-0085）：旧位置 assets/harness/features/conversation/session-reader.js:1143-1169
        // 临时侧边 404/410 过期置只读过期态且保留已有正文（不清空 turns）；缺失重查转 410 时无既有 slice 也必须写入 sideThreadExpired。
        const existingThread = this.deps.liveStore.getState().byThreadId[targetId]?.thread;
        this.deps.liveStore.getState().ingestThreadMeta(targetId, {
          ...(existingThread ? {} : { id: targetId, viewKind: "side", ephemeral: true }),
          sideThreadExpired: true,
          readOnly: true,
          sideThreadClosed: false,
          hasUnreadTurn: false,
          updatedAt: this.deps.now(),
        });
      } else if (effect === "markThreadIdleReleased" && targetId) {
        if (this.deps.liveStore.getState().byThreadId[targetId]) {
          this.deps.liveStore.getState().ingestThreadMeta(targetId, {
            sideIdleReleased: true,
            readOnly: true,
            hasUnreadTurn: false,
            updatedAt: this.deps.now(),
          });
        }
      } else if (effect === "releasePresence" && targetId) {
        this.lifecycleHooks.onReleasePresence?.(targetId);
      } else if (effect === "syncPresence" && targetId) {
        this.lifecycleHooks.onSyncPresence?.(targetId);
      } else if (effect === "updateComposer") {
        this.lifecycleHooks.onUpdateComposer?.();
      } else if (effect === "renderMessages") {
        this.lifecycleHooks.onRenderMessages?.(true);
      } else if (effect === "syncTabState") {
        this.lifecycleHooks.onSyncTabState?.(true);
      }
    }
    this.lastExecutedEffects = executed;
    return { state: this.lifecycleState, effects: executed };
  };

  private createDefaultLocalBacking(): DraftPersistenceBacking | null {
    const st = resolveBrowserStorage("localStorage");
    if (!st) return null;
    return {
      get: key => st.getItem(key),
      set: (key, value) => st.setItem(key, value),
      remove: key => st.removeItem?.(key),
    };
  }

  private scope = (): string => this.deps.transport.getAuthScope?.() || this.deps.sessionStore.getState().deviceId || "default";

  private unreadHoldScope = (): string =>
    this.deps.transport.getAuthScope?.() || this.sidebarStore.getState().scope || this.deps.sessionStore.getState().deviceId || "default";

  setMessageEditHooks = (hooks: {
    readonly getActiveMessageEdit?: (() => ActiveMessageEditSnapshot | null) | null;
    readonly onAbortIdleMessageEdit?: ((threadId: string, options: { readonly reason: string }) => unknown) | null;
    readonly onCancelMessageEdit?: ((threadId?: string) => void) | null;
  }): void => {
    if (hooks.getActiveMessageEdit !== undefined) this.getActiveMessageEditFn = hooks.getActiveMessageEdit;
    if (hooks.onAbortIdleMessageEdit !== undefined) this.onAbortIdleMessageEditFn = hooks.onAbortIdleMessageEdit;
    if (hooks.onCancelMessageEdit !== undefined) this.onCancelMessageEditFn = hooks.onCancelMessageEdit;
  };

  private restoreCompactions(): void {
    try {
      const parsed = JSON.parse(this.storage?.getItem(COMPACTION_STORAGE_KEY) || "[]");
      if (!Array.isArray(parsed)) return;
      const str = (v: unknown) => (typeof v === "string" ? v : null);
      for (const e of parsed) {
        if (typeof e?.threadId !== "string" || !e.threadId || !["pending", "running", "unknown"].includes(e.state)) continue;
        const updatedAt = typeof e.updatedAt === "number" ? e.updatedAt : this.deps.now();
        const { threadId, state } = e;
        const receiptId = str(e.receiptId);
        const turnId = str(e.turnId);
        const itemId = str(e.itemId);
        const restored: CompactionRecord = { threadId, state, receiptId, turnId, itemId, acknowledged: e.acknowledged === true, updatedAt };
        this.compactions.set(threadId, restored);
        // 按 6072e9be6 恢复（LP-0573）：恢复持久化未结压缩回执时同步写入 liveStore，确保冷启动首屏渲染待核对恢复横幅。
        this.deps.liveStore.getState().ingestStatus(threadId, { compaction: toStoreCompaction(restored, updatedAt), updatedAt });
      }
    } catch {}
  }

  getPaneIdentity = (): ConversationPaneIdentity & { readonly bindingToken: string } => ({
    ...this.paneIdentity,
    bindingToken: this.bindingToken,
  });

  // 按 6072e9be6 恢复（LP-0557）：旧位置 assets/harness/features/conversation/conversation-pane.js:2118-2126；
  // 推进主面板绑定代次：以「会话绑定代次变更」中止旧在途读请求、递增 bindingEpoch、按 resetToken 刷新 bindingToken 并触发 onRebind。
  bumpBinding = ({
    resetToken = true,
    expectDraftRestore = resetToken !== false,
  }: {
    readonly resetToken?: boolean;
    readonly expectDraftRestore?: boolean;
  } = {}): {
    readonly bindingEpoch: number;
    readonly bindingToken: string;
  } | null => {
    if (this.disposed || this.paneKind !== "main") return null;
    this.abortDisplayReads("会话绑定代次变更");
    this.paneIdentity = rebindConversationPane(this.paneIdentity, this.paneIdentity.threadId, { forceBumpEpoch: true });
    if (resetToken !== false) this.bindingToken = String(randomId());
    this.onRebindFn?.({ expectDraftRestore: expectDraftRestore !== false });
    return { bindingEpoch: this.paneIdentity.bindingEpoch, bindingToken: this.bindingToken };
  };

  private clearHydrationState(): void {
    for (const rec of new Set(this.inFlightHydrates.values())) {
      activeHydrationTaskRegistry.delete(rec);
    }
    this.inFlightHydrates.clear();
    this.inFlightBlobPromises.clear();
    this.clearHydratedBlobs();
  }

  private readonly handleWindowPageHide = (): void => {
    this.flushPendingTranscriptPersists();
  };

  private clearSharedTransientState(): void {
    for (const entry of this.pendingTranscriptPersists.values()) {
      entry.cancel(true);
    }
    this.pendingTranscriptPersists.clear();
    this.clearHydrationState();
    this.inFlightMarkReads.clear();
    for (const [id, entry] of this.activeReadSuppressionTokens.entries()) {
      this.sidebarStore.getState().cancelReadRefreshSuppression(id, entry.storeToken);
      cancelSidebarReadSuppression(id, entry.protoToken);
    }
    this.activeReadSuppressionTokens.clear();
    this.mediaReadListeners.clear();
    for (const map of [this.pendingCompactionStartTimers, this.pendingRevertReloadTimers, this.gapResyncTimers]) {
      for (const timer of map.values()) this.clearTimerFn(timer);
      map.clear();
    }
    this.gapResyncAt.clear();
    this.pendingDeltaGapResyncThreads.clear();
    this.pendingRenderDirtyThreads.clear();
    this.inFlightCompactionStops.clear();
  }

  resetForAuthChange = (): void => {
    this.abortDisplayReads("授权已变更");
    this.clearSharedTransientState();
    // 按 6072e9be6 恢复（LP-0071）：授权变更清空压缩状态时同步复位 liveStore 残留压缩态，防止回退读取旧授权 pending。
    const nowMs = this.deps.now();
    for (const tid of this.compactions.keys()) {
      if (this.deps.liveStore.getState().byThreadId[tid]) {
        this.deps.liveStore.getState().ingestStatus(tid, {
          compaction: {
            active: false,
            completed: false,
            state: "idle",
            receiptId: null,
            turnId: null,
            itemId: null,
            acknowledged: false,
            nativeConfirmed: false,
            updatedAt: nowMs,
          },
          updatedAt: nowMs,
        });
      }
    }
    this.compactions.clear();
    // 按 6072e9be6 恢复（LP-0292）：旧位置 assets/harness/features/conversation/transcript.js:57
    resetNotifiedPassiveState();
    try {
      this.storage?.removeItem?.(COMPACTION_STORAGE_KEY);
    } catch {}
  };

  // 按 6072e9be6 恢复（LP-0037 C2-0614 / LP-0113）：旧位置 assets/harness/features/session/lifecycle.js:500-515 & scripts/conversation-pane-parity-lifecycle.test.mjs:354-399
  // 后台仅取消显示读取，保留原写请求、未知回执、草稿与已显示正文；同步清空活跃选会话占位确保 hasInFlightRead 立即归零。
  abortDisplayReads = (reason = "页面已进入后台"): number => {
    let count = 0;
    this.activeSelections.clear();
    for (const controller of this.activeReads.values()) {
      controller.abort(new DOMException(reason, "AbortError"));
      count += 1;
    }
    this.activeReads.clear();
    this.activeReadThreads.clear();
    for (const req of this.inFlightMediaRefreshes.values()) {
      req.controller.abort(new DOMException(reason, "AbortError"));
    }
    this.inFlightMediaRefreshes.clear();
    return count;
  };

  abortReads = (reason = "页面已进入后台"): number => this.abortDisplayReads(reason);

  handlePageVisibilityChange = (pageVisible: boolean): number => (pageVisible ? 0 : this.abortDisplayReads("页面已进入后台"));

  // 按 6072e9be6 恢复（LP-0038 C2-0638）：删除目标会话收到明确成功回执后立即中止在途详情读取，防止迟到 409 覆盖错误态或复活已删会话。
  abortThreadReads = (threadId: string, reason = "会话已删除"): number => {
    const target = threadId.trim();
    if (!target) return 0;
    let count = 0;
    for (const [token, mappedId] of [...this.activeSelections.entries()]) {
      if (mappedId === target) this.activeSelections.delete(token);
    }
    for (const [slot, mappedId] of [...this.activeReadThreads.entries()]) {
      if (mappedId !== target) continue;
      const ctrl = this.activeReads.get(slot);
      ctrl?.abort(new DOMException(reason, "AbortError"));
      this.activeReads.delete(slot);
      this.activeReadThreads.delete(slot);
      count += 1;
    }
    this.inFlightMarkReads.delete(target);
    const pendingRevertTimer = this.pendingRevertReloadTimers.get(target);
    if (pendingRevertTimer !== undefined) {
      this.clearTimerFn(pendingRevertTimer);
      this.pendingRevertReloadTimers.delete(target);
    }
    for (const [reqKey, req] of [...this.inFlightMediaRefreshes.entries()]) {
      if (!reqKey.includes(JSON.stringify(target))) continue;
      req.controller.abort(new DOMException(reason, "AbortError"));
      this.inFlightMediaRefreshes.delete(reqKey);
      count += 1;
    }
    this.cancelPendingTranscriptPersist(target);
    this.evictHydratedBlobsForThread(target);
    return count;
  };

  // 按 6072e9be6 恢复（LP-0735 / LP-0554 / LP-0113）：旧位置 assets/harness/features/conversation/session-reader.js:1122-1124 & conversation-pane.js:2580
  // 暴露在途选会话或详情/历史读取状态，供侧栏 reconcileSelectedThread 判定 busy 与切后台中止验证。
  hasInFlightRead = (rawThreadId?: string | null): boolean => {
    const target = typeof rawThreadId === "string" ? rawThreadId.trim() : "";
    if (!target) {
      return this.activeSelections.size > 0 || this.activeReads.size > 0;
    }
    for (const mappedId of this.activeSelections.values()) {
      if (mappedId === target) return true;
    }
    for (const mappedId of this.activeReadThreads.values()) {
      if (mappedId === target) return true;
    }
    return false;
  };

  isPendingRenderDirty = (rawThreadId?: string | null): boolean => {
    const target = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    return Boolean(target && this.pendingRenderDirtyThreads.has(target));
  };

  // 按 6072e9be6 恢复（LP-0554）：旧位置 assets/harness/features/conversation/conversation-pane.js:1680-1705
  // 回退后中止在途读请求（"会话已回退"）、重置历史窗口并清空旧轮次/transcriptEvents/knownTurnCount/流式节拍器缓存，
  // 标记 stale 后前台延迟 50ms 重载，后台或隐藏面板仅标 pendingRenderDirty 防止增量合并反污染 liveStore。
  handleThreadReverted = (
    rawThreadId?: string | null,
    opts: { readonly visible?: boolean; readonly reloadDelayMs?: number } = {},
  ): {
    readonly handled: boolean;
    readonly abortedReads: number;
    readonly scheduledReload: boolean;
    readonly pendingRenderDirty: boolean;
  } => {
    const id = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    if (!id || this.disposed) {
      return { handled: false, abortedReads: 0, scheduledReload: false, pendingRenderDirty: false };
    }
    const abortedReads = this.abortThreadReads(id, "会话已回退");
    clearProtocolStreamPacerForThread(id);
    clearThreadInlineError(id);
    clearWaveWatermarksForThread(id);
    const nowMs = this.deps.now();
    const live = this.deps.liveStore.getState();
    if (live.byThreadId[id]) {
      live.setWindowMode(id, {
        windowMode: "live_tail",
        anchorTurnId: null,
        anchorTurnSeq: null,
        olderCursor: null,
        hasOlder: false,
        hasNewer: false,
        totalTurns: null,
        updatedAt: nowMs,
      });
      live.ingestTurnsPatch(id, {
        mode: "replace",
        turns: [],
        transcriptEvents: [],
        olderCursor: null,
        hasOlder: false,
        hasNewer: false,
        totalTurns: null,
        historyError: "",
        historyErrorCode: "",
        transcriptChecking: false,
        syncState: "stale",
        updatedAt: nowMs,
      });
    }
    this.dispatchLifecycle({ type: "MARK_STALE" }, { threadId: id });
    const isBoundThread = this.paneIdentity.threadId === id;
    const visible = typeof opts.visible === "boolean" ? opts.visible : isBoundThread && (this.isPaneVisibleFn ? this.isPaneVisibleFn() : true);
    if (visible) {
      this.pendingRenderDirtyThreads.delete(id);
      const delayMs = typeof opts.reloadDelayMs === "number" && Number.isFinite(opts.reloadDelayMs) && opts.reloadDelayMs >= 0 ? opts.reloadDelayMs : 50;
      const timer = this.setTimerFn(() => {
        if (this.pendingRevertReloadTimers.get(id) === timer) {
          this.pendingRevertReloadTimers.delete(id);
        }
        if (this.disposed || this.paneIdentity.threadId !== id) return;
        void this.reloadThread(id).catch(() => {});
      }, delayMs);
      this.pendingRevertReloadTimers.set(id, timer);
      return { handled: true, abortedReads, scheduledReload: true, pendingRenderDirty: false };
    }
    this.pendingRenderDirtyThreads.add(id);
    return { handled: true, abortedReads, scheduledReload: false, pendingRenderDirty: true };
  };

  // 按 6072e9be6 恢复（LP-0582）+ OPT-032（阶段 4 · 4-4）：
  // 将已定稿轮次（completed/failed/interrupted）写入 transcriptCache 与 IndexedDB 展示缓存；
  // 切出会话时立即以零序列化方式在内存与 readCache.pendingWrites 叠加层登记最新快照并记录阅读位置（保障 A -> B -> A 立刻切回零读旧），
  // 将 JSON.stringify / UTF-8 统计 / IndexedDB 落盘推迟到新会话首屏落稳后的空闲窗口，pagehide 兜底同步刷盘。
  rememberTranscriptSnapshot = (
    rawThreadId?: string | null,
    opts: { readonly deferPersist?: boolean; readonly position?: Record<string, unknown> | null } = {},
  ): void => {
    const targetId = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    if (!targetId) return;
    const currentScope = this.scope();
    const deviceId = this.deps.sessionStore.getState().deviceId || coreSession?.device?.id || currentScope;
    const persistKey = JSON.stringify([currentScope || deviceId, targetId]);
    const existingPersist = this.pendingTranscriptPersists.get(persistKey);
    if (existingPersist) {
      // 必须传入 dropStaged=true 立即释放旧 staged opId 与暂存叠加层，防止后续提前 return（编辑回退无终态轮次/会话已删/改走同步无写）
      // 导致旧 staged 条目滞留 readCache.pendingWrites 7 天并泄漏 2MB+ 闭包。
      existingPersist.cancel(true);
      this.pendingTranscriptPersists.delete(persistKey);
    }
    if (this.sidebarStore.getState().isThreadDeleted(targetId)) return;
    const slice = this.deps.liveStore.getState().byThreadId[targetId];
    if (!slice || slice.windowMode === "detached" || slice.turns.length === 0) return;

    const snapshot = {
      turns: slice.turns,
      olderCursor: slice.olderCursor ?? null,
      sessionPlan: slice.sessionPlan ?? null,
      transcriptEvents: [],
    };
    const hasCompletedTurn = slice.turns.some(turn => turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted");
    const allowDisplayCache = persistentThreadDisplayAllowed(targetId, slice.thread) && slice.thread?.viewKind !== "side";
    let activeStagedOpId = 0;
    const cacheTarget = (this.readCache ?? getActiveReadCache?.()) as {
      readonly stagePending?: (scope: string, kind: string, id: string, resolver: () => unknown) => number;
      readonly cancelPending?: (scope: string, kind: string, id: string, opId: number) => boolean;
    } | null;
    const releaseStagedOverlay = () => {
      if (activeStagedOpId && currentScope) {
        cacheTarget?.cancelPending?.(currentScope, "transcript", targetId, activeStagedOpId);
        activeStagedOpId = 0;
      }
    };
    const runPersist = () => {
      try {
        if (this.disposed || this.sidebarStore.getState().isThreadDeleted(targetId)) return;
        if (currentScope && this.scope() !== currentScope) return;
        const retained = deviceId ? (transcriptCache.put(deviceId, targetId, snapshot, null) ?? snapshot) : snapshot;
        const payload = buildPersistableTranscriptPayload(retained as { readonly turns?: readonly ThreadTurnRecord[] });
        if (!payload) return;
        if (this.persistTranscriptSnapshotFn) {
          this.persistTranscriptSnapshotFn(targetId, payload);
        } else if (allowDisplayCache) {
          cacheDisplayData("transcript", targetId, payload);
          if (this.readCache && this.readCache !== getActiveReadCache() && typeof this.readCache.put === "function" && currentScope) {
            void Promise.resolve(this.readCache.put(currentScope, "transcript", targetId, payload)).catch(() => {});
          }
        }
      } finally {
        // 无论提前 return、payload 为空还是 put 超限拒写，均释放原 staged 闭包防止在 pendingWrites 中长期滞留。
        releaseStagedOverlay();
      }
    };

    const canDeferPersist = opts.deferPersist === true && (this.liveThreadLimitFn() > 1 || !this.hasCustomSetTimer);
    if (canDeferPersist) {
      if (hasCompletedTurn) {
        if (deviceId && typeof transcriptCache.stage === "function") {
          transcriptCache.stage(deviceId, targetId, snapshot, null);
        }
        activeStagedOpId =
          allowDisplayCache && !this.persistTranscriptSnapshotFn && currentScope && typeof cacheTarget?.stagePending === "function"
            ? cacheTarget.stagePending(currentScope, "transcript", targetId, () => buildPersistableTranscriptPayload(snapshot))
            : 0;

        let scheduled: ReturnType<typeof scheduleIdleTranscriptPersist> | null = null;
        const entry = {
          threadId: targetId,
          cancel: (dropStaged = true) => {
            scheduled?.cancel();
            if (dropStaged) {
              releaseStagedOverlay();
              if (deviceId) {
                transcriptCache.remove(deviceId, targetId);
              }
            }
          },
          run: () => {
            if (this.pendingTranscriptPersists.get(persistKey) === entry) {
              this.pendingTranscriptPersists.delete(persistKey);
            }
            runPersist();
          },
        };
        this.pendingTranscriptPersists.set(persistKey, entry);
        scheduled = scheduleIdleTranscriptPersist({
          run: entry.run,
          isForegroundBusy: () => this.hasInFlightRead(),
          useCustomTimer: this.hasCustomSetTimer,
          setTimer: this.setTimerFn,
          clearTimer: this.clearTimerFn,
        });
      }
    } else if (hasCompletedTurn) {
      runPersist();
    }

    const pos = opts.position ?? null;
    if (this.rememberReadingPositionFn) {
      this.rememberReadingPositionFn(pos);
    } else {
      protocolRememberReadingPosition(pos);
    }
  };

  flushPendingTranscriptPersists = (): void => {
    const entries = [...this.pendingTranscriptPersists.values()];
    this.pendingTranscriptPersists.clear();
    for (const entry of entries) {
      entry.cancel(false);
      entry.run();
    }
  };

  getOwnerKey = (threadId?: string | null): ReceiptOwnerKey => {
    if (this.paneKind === "main") return MAIN_RECEIPT_OWNER_KEY;
    const resolved = (threadId ?? this.paneIdentity.threadId ?? "").trim();
    return resolved ? sideReceiptOwnerKey(resolved) : MAIN_RECEIPT_OWNER_KEY;
  };

  private resolveCurrentPaneThreadId(): string | null {
    return this.paneKind === "main" ? (this.deps.sessionStore.getState().selectedThreadId ?? this.paneIdentity.threadId) : this.paneIdentity.threadId;
  }

  syncPaneBackend = (backend?: ConversationBackend, instanceId?: string, ephemeral?: boolean | null): void => {
    if (typeof ephemeral === "boolean" && this.lifecycleState.ephemeral !== ephemeral) {
      this.lifecycleState = { ...this.lifecycleState, ephemeral };
    }
    const nextBackend = backend ?? this.paneIdentity.backend;
    const nextInstanceId = instanceId !== undefined ? instanceId.trim() : this.paneIdentity.instanceId;
    if (this.paneIdentity.backend === nextBackend && this.paneIdentity.instanceId === nextInstanceId) return;
    this.paneIdentity = rebindConversationPane(this.paneIdentity, this.paneIdentity.threadId, {
      backend: nextBackend,
      instanceId: nextInstanceId,
    });
  };

  private latestHistoryBody(threadId: string): Record<string, unknown> {
    const b = this.paneIdentity.backend;
    const isLight = b === "claude" || b === "antigravity" || /^(?:claude|antigravity|agy)[:_-]/i.test(threadId);
    return { threadId, cursor: null, ...(isLight ? { limit: 4 } : {}) };
  }

  private isStaleRead(threadId: string, epoch: number, authEpoch: number, signal?: AbortSignal): boolean {
    const expiredAuth = this.deps.receiptStore.getState().authEpoch !== authEpoch;
    return this.disposed || signal?.aborted === true || expiredAuth || isPaneEventStale(this.paneIdentity, epoch, threadId);
  }

  private async withExclusiveRead<T>(
    slot: string,
    threadId: string,
    parentSignal: AbortSignal | undefined,
    run: (ctx: { readonly signal: AbortSignal; readonly isStale: () => boolean }) => Promise<T>,
  ): Promise<T> {
    this.activeReads.get(slot)?.abort(new DOMException("被新读取替换", "AbortError"));
    const ctrl = new AbortController();
    this.activeReads.set(slot, ctrl);
    this.activeReadThreads.set(slot, threadId);
    if (parentSignal?.aborted) ctrl.abort(parentSignal.reason);
    else parentSignal?.addEventListener("abort", () => ctrl.abort(parentSignal.reason), { once: true });
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    try {
      return await run({ signal: ctrl.signal, isStale: () => this.isStaleRead(threadId, epoch, authEpoch, ctrl.signal) });
    } finally {
      if (this.activeReads.get(slot) === ctrl) {
        this.activeReads.delete(slot);
        this.activeReadThreads.delete(slot);
      }
    }
  }

  private getHydratedBlob(cacheKey: string): string | undefined {
    const value = this.hydratedBlobs.get(cacheKey);
    if (value === undefined) return undefined;
    this.hydratedBlobs.delete(cacheKey);
    this.hydratedBlobs.set(cacheKey, value);
    return value;
  }

  private setHydratedBlob(cacheKey: string, content: string): void {
    const existing = this.hydratedBlobs.get(cacheKey);
    if (existing !== undefined) {
      this.hydratedBlobs.delete(cacheKey);
      this.hydratedBlobsBytes = Math.max(0, this.hydratedBlobsBytes - existing.length * 2);
    }
    const nextBytes = content.length * 2;
    if (nextBytes > MAX_HYDRATED_BLOB_BYTES) return;
    this.hydratedBlobs.set(cacheKey, content);
    this.hydratedBlobsBytes += nextBytes;
    while (this.hydratedBlobs.size > MAX_HYDRATED_BLOB_ENTRIES || this.hydratedBlobsBytes > MAX_HYDRATED_BLOB_BYTES) {
      const oldest = this.hydratedBlobs.entries().next().value as [string, string] | undefined;
      if (!oldest) break;
      const [oldestKey, oldestContent] = oldest;
      this.hydratedBlobs.delete(oldestKey);
      this.hydratedBlobsBytes = Math.max(0, this.hydratedBlobsBytes - oldestContent.length * 2);
    }
  }

  private clearHydratedBlobs(): void {
    this.hydratedBlobs.clear();
    this.hydratedBlobsBytes = 0;
  }

  evictHydratedBlobsForThread = (threadId: string): number => {
    const target = typeof threadId === "string" ? threadId.trim() : "";
    if (!target) return 0;
    const prefix = `${target}\0`;
    let removed = 0;
    for (const [key, content] of [...this.hydratedBlobs.entries()]) {
      if (!key.startsWith(prefix)) continue;
      this.hydratedBlobs.delete(key);
      this.hydratedBlobsBytes = Math.max(0, this.hydratedBlobsBytes - content.length * 2);
      removed += 1;
    }
    return removed;
  };

  private getThreadHydratedBlobMap(threadId: string): Map<string, string> {
    const prefix = `${threadId}\0`;
    const map = new Map<string, string>();
    const touched: Array<[string, string]> = [];
    for (const [key, content] of this.hydratedBlobs) {
      if (key.startsWith(prefix)) {
        map.set(key.slice(prefix.length), content);
        touched.push([key, content]);
      }
    }
    for (const [key, content] of touched) {
      this.hydratedBlobs.delete(key);
      this.hydratedBlobs.set(key, content);
    }
    return map;
  }

  private scheduleDeferredFileChangeHydration(threadId: string, turns: readonly ThreadTurnRecord[]): void {
    const resolved = this.getThreadHydratedBlobMap(threadId);
    const pendingIds = collectDeferredFileChangeBlobIds(turns, resolved);
    if (pendingIds.length === 0) return;
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const batchResolved = new Map<string, string>();
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < pendingIds.length) {
        if (this.isStaleRead(threadId, epoch, authEpoch) || !this.deps.liveStore.getState().byThreadId[threadId]) return;
        const blobId = pendingIds[cursor++]!;
        const cacheKey = `${threadId}\0${blobId}`;
        const cached = this.getHydratedBlob(cacheKey);
        if (cached !== undefined) {
          batchResolved.set(blobId, cached);
          continue;
        }
        const [outcome] = await Promise.allSettled([this.deps.callJson<{ readonly content?: string }>("/api/read/hydrateOutput", { threadId, blobId })]);
        if (this.isStaleRead(threadId, epoch, authEpoch) || !this.deps.liveStore.getState().byThreadId[threadId]) return;
        if (outcome.status === "fulfilled" && typeof outcome.value?.content === "string") {
          this.setHydratedBlob(cacheKey, outcome.value.content);
          batchResolved.set(blobId, outcome.value.content);
        }
      }
    };
    const workers = Array.from({ length: Math.min(DEFERRED_FILE_CHANGE_HYDRATE_CONCURRENCY, pendingIds.length) }, () => worker());
    void Promise.allSettled(workers).then(() => {
      if (batchResolved.size === 0 || this.isStaleRead(threadId, epoch, authEpoch)) return;
      const slice = this.deps.liveStore.getState().byThreadId[threadId];
      if (!slice) return;
      const { mutatedTurns } = applyHydratedBlobsToTurns(slice.turns, batchResolved);
      if (mutatedTurns.length > 0) {
        this.deps.liveStore.getState().ingestTurnsPatch(threadId, { mode: "upsert", turns: mutatedTurns, updatedAt: this.deps.now() });
      }
    });
  }

  private mergeHistoryPageTurnsWithLive(
    params: {
      readonly turnsData: readonly ThreadTurnRecord[];
      readonly splitLookupTurns?: readonly ThreadTurnRecord[];
    } & HistoryPageLiveMergeContext,
  ): ThreadTurnRecord[] {
    const {
      turnsData,
      splitLookupTurns,
      prevTurnsById,
      currentSlice,
      respThread,
      afterStartProbe,
      liveThreadSettledIdle,
      confirmedEditHandoffActive,
      confirmedEditTurn,
    } = params;
    const splitCandidates = splitLookupTurns ?? turnsData;
    return turnsData.map(turn => {
      if (confirmedEditHandoffActive && confirmedEditTurn && turn.id === confirmedEditTurn.id) {
        return turn;
      }
      const prevTurn = prevTurnsById.get(turn.id);
      const claudeComplete = mergeClaudeCompleteHistoryTurn(prevTurn, turn, afterStartProbe, liveThreadSettledIdle);
      if (claudeComplete) {
        return reconcileTurnPlanWithLive(prevTurn, claudeComplete, turn, afterStartProbe);
      }
      const splitChildTurns = splitCandidates.filter(candidate => candidate.id !== turn.id && candidate.id.startsWith(`${turn.id}-steer-turn-`));
      // 阶段 3.1 返工（antigravity-8e00857f 实证）：已迁入拆分子轮的条目与 plan 不得再塞回原父轮。
      const effectivePrevTurn = stripMigratedSplitTurnPrevItems(prevTurn, splitChildTurns);
      const elevatedItems = new Set<string>();
      if (afterStartProbe && effectivePrevTurn) {
        for (const it of effectivePrevTurn.items) {
          if (it?.id && afterStartProbe.isItemTouchedAfter(`${turn.id}:${it.id}`)) elevatedItems.add(`${turn.id}:${it.id}`);
        }
      }
      let nextTurn = mergeHistoryItemsWithLive(effectivePrevTurn, turn, elevatedItems.size > 0 ? elevatedItems : undefined, {
        threadViewKind:
          (typeof currentSlice?.thread?.viewKind === "string" ? currentSlice.thread.viewKind : null) ??
          (typeof respThread?.viewKind === "string" ? respThread.viewKind : null),
        passiveActiveTurnId:
          (typeof currentSlice?.thread?.passiveActiveTurnId === "string" && currentSlice.thread.passiveActiveTurnId
            ? currentSlice.thread.passiveActiveTurnId
            : null) ?? (typeof respThread?.passiveActiveTurnId === "string" && respThread.passiveActiveTurnId ? respThread.passiveActiveTurnId : null),
        touchedItemKeys: currentSlice?.touchedItems,
        turnTouched: Boolean(currentSlice?.touchedTurns?.has(turn.id)),
      });
      const planMigratedToSplitTurn = splitChildTurns.some(
        candidate => Array.isArray((candidate as PlanAnnotatedTurn).plan) && ((candidate as PlanAnnotatedTurn).plan?.length ?? 0) > 0,
      );
      nextTurn = reconcileTurnPlanWithLive(effectivePrevTurn, nextTurn, turn, afterStartProbe, planMigratedToSplitTurn);
      if (afterStartProbe?.isFieldTouchedAfter(`${turn.id}:diff`) && prevTurn?.diff !== undefined) {
        nextTurn = { ...nextTurn, diff: prevTurn.diff };
      }
      const prevSettledNonRunning =
        Boolean(prevTurn && prevTurn.status !== "inProgress") &&
        (hasClaudeAuthoritativeWaveSeal(prevTurn) || (liveThreadSettledIdle && prevTurn?.status === "unknown"));
      if (prevTurn && prevSettledNonRunning && (afterStartProbe?.isTurnTouchedAfter(turn.id) || liveThreadSettledIdle) && nextTurn.status === "inProgress") {
        nextTurn = { ...nextTurn, status: prevTurn.status };
      }
      // 阶段 3.1 返工（01a2bed5 实证）：在途 /api/read/history 晚于退回排队区的 thread/queue/changed 到达时，禁止复活已退回排队区的 pendingSteering 项。
      return filterReturnedPendingSteeringItems(nextTurn, currentSlice?.queue?.messages);
    });
  }

  // 返工复验 Helium R-1 / MUST-R2-2 / Carbon #4 / Neon P1-R3 / P1-R4：
  // 先对 reconciledExtraTurns 执行完整 mergeHistoryPageTurnsWithLive（合并出补回拆分子轮的 plan 与迁入工具项），
  // 再基于 reconciledTurns 中已完成对账的父轮原地剥离已迁走工具项与 plan（严禁用旧父轮覆写，避免抹除刚合入的在途确认消息与原生富字段回填）。
  private mergeReconciledExtraAndSplitParents(
    params: {
      readonly reconciledTurns: readonly ThreadTurnRecord[];
      readonly preReconcileTurnIds: ReadonlySet<string>;
      readonly turnsData: readonly ThreadTurnRecord[];
    } & HistoryPageLiveMergeContext,
  ): ReadonlyMap<string, ThreadTurnRecord> | null {
    const { reconciledTurns, preReconcileTurnIds, turnsData, ...mergeCtx } = params;
    const reconciledExtraTurns = reconciledTurns.filter(turn => !preReconcileTurnIds.has(turn.id));
    if (reconciledExtraTurns.length === 0) return null;
    const mergedById = new Map<string, ThreadTurnRecord>();
    for (const mergedExtra of this.mergeHistoryPageTurnsWithLive({
      turnsData: reconciledExtraTurns,
      splitLookupTurns: reconciledTurns,
      ...mergeCtx,
    })) {
      mergedById.set(mergedExtra.id, mergedExtra);
    }
    const extraSplitParentIds = new Set<string>();
    for (const extra of reconciledExtraTurns) {
      const markerIdx = extra.id.indexOf("-steer-turn-");
      if (markerIdx > 0) extraSplitParentIds.add(extra.id.slice(0, markerIdx));
    }
    if (extraSplitParentIds.size === 0) return mergedById;
    const mergedLookupTurns = reconciledTurns.map(t => mergedById.get(t.id) ?? t);
    const serverTurnsById = new Map(turnsData.map(t => [t.id, t] as const));
    for (const reconciledParent of reconciledTurns) {
      if (!extraSplitParentIds.has(reconciledParent.id) || mergedById.has(reconciledParent.id)) continue;
      const splitChildren = mergedLookupTurns.filter(c => c.id !== reconciledParent.id && c.id.startsWith(`${reconciledParent.id}-steer-turn-`));
      if (splitChildren.length === 0) continue;
      const stripped = stripMigratedSplitTurnPrevItems(reconciledParent, splitChildren) ?? reconciledParent;
      const serverHasExplicitPlan = Array.isArray((serverTurnsById.get(reconciledParent.id) as PlanAnnotatedTurn | undefined)?.plan);
      const planMigrated = splitChildren.some(c => Array.isArray((c as PlanAnnotatedTurn).plan) && ((c as PlanAnnotatedTurn).plan?.length ?? 0) > 0);
      if (!serverHasExplicitPlan && planMigrated && Array.isArray((stripped as PlanAnnotatedTurn).plan)) {
        const cleaned: Record<string, unknown> = { ...stripped };
        delete cleaned.plan;
        delete cleaned.remotePlanRevision;
        mergedById.set(reconciledParent.id, cleaned as unknown as ThreadTurnRecord);
      } else if (stripped !== reconciledParent) {
        mergedById.set(reconciledParent.id, stripped);
      }
    }
    return mergedById;
  }

  private flushPendingDeltasBeforeHistoryCommit(threadId: string): void {
    this.onBeforeHistoryCommitFn?.(threadId);
    flushBeforeHistoryCommitForStore(this.deps.liveStore, threadId);
  }

  private commitLiveTailHistory(
    threadId: string,
    resp: HistoryReadResponse,
    switchToLiveTail: boolean,
    reconcileBaseline?: {
      readonly sliceAtStart: ThreadLiveSlice | undefined;
      readonly wasDetached: boolean;
      readonly detachedEpoch: number | null;
      readonly detachedRev: number;
      readonly editCutRevAtStart?: number;
    },
  ): void {
    // 阶段 1 返工 F1-4：历史写进正文之前，先放出事件桥 100ms 合并窗里攒着的增量，防止无 textOffset 的命令输出与思考重复一段。
    this.flushPendingDeltasBeforeHistoryCommit(threadId);
    // 对齐真实 Harness 后端（session_store::query_history_page ORDER BY turn_seq DESC）与基线 history.js:223：
    // /api/read/history 返回倒序分页数组（最新轮次在前），客户端须 reverse 还原为时间正序。
    const rawTurnsData = Array.isArray(resp.data) ? [...resp.data].reverse() : [];
    // 按 6072e9be6 恢复（LP-0293）：旧位置 assets/harness/features/messages/message-edit.js:493-496 & 17-history-edit-handoff.case.mjs:1855-1869；
    // 过滤编辑确认之前发起的迟到历史读取带回的已回退旧轮次，阻止旧分支复活。
    const editCutRevAtStart = reconcileBaseline?.editCutRevAtStart;
    const turnsData = rawTurnsData.filter(turn => !isTurnEvictedByEdit(threadId, turn));
    const threadEvicted = getEvictedEditTurnsMap(threadId);
    const ownerKey = this.getOwnerKey(threadId);
    const live = this.deps.liveStore.getState();
    const currentSlice = live.byThreadId[threadId];
    const existingTurns = currentSlice?.turns ?? [];
    const activePending = this.deps.receiptStore.getState().getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId }));
    const hasEditPending = activePending?.action === "editMessage" && activePending.threadId === threadId;
    const activeEdit = this.getActiveMessageEditFn?.();
    const activeEditForThread = activeEdit?.threadId === threadId ? activeEdit : null;
    const localEditInFlight = hasEditPending || Boolean(activeEditForThread?.submitting);
    const activeEditClientId = localEditInFlight
      ? activePending?.clientMessageId || activePending?.editPayload?.clientUserMessageId || activeEditForThread?.clientUserMessageId || null
      : null;
    const activeEditTurnId = localEditInFlight ? activePending?.editPayload?.turnId || activeEditForThread?.turnId || null : null;
    const confirmedEditTurn =
      localEditInFlight && typeof activeEditClientId === "string" && activeEditClientId
        ? (turnsData.find(turn => Boolean(acceptedSendItem(turn?.items || [], activeEditClientId))) ?? null)
        : null;
    // 用户要求（2026-12-03）：历史消息编辑进行中发生最新页读取时，按两种状态分流：
    // 1) 若本页已带回匹配 clientUserMessageId 的新消息：先退出编辑态、裁掉旧分支并标幂等，再由本页正常落位并唤醒回执；
    // 2) 若尚未包含新消息：早退保持编辑前历史与行内编辑框原位不动，防止提前把编辑框蒸发出空白。（LP-0007 按 6072e9be6 恢复）
    // 按 6072e9be6 恢复（LP-0591）：Claude / Antigravity /api/read/history 返回权威 turnIds，Codex 可能返回非数组 "asc"，统一归一化为 string[]。
    const rawRespOrder: readonly string[] | undefined = Array.isArray(resp.order) ? resp.order : Array.isArray(resp.turnIds) ? resp.turnIds : undefined;
    const respOrder: readonly string[] | undefined = rawRespOrder ? rawRespOrder.filter(id => !isTurnIdEvictedByEdit(threadId, id)) : undefined;
    if (localEditInFlight && !confirmedEditTurn && existingTurns.length > 0) {
      if (activeEditTurnId) {
        const missingFromOrder = Array.isArray(respOrder) && !respOrder.includes(activeEditTurnId);
        const missingFromCompleteData = !Array.isArray(respOrder) && resp.nextCursor == null && !turnsData.some(turn => turn.id === activeEditTurnId);
        if (missingFromOrder || missingFromCompleteData) {
          noteLocalEditReverted(threadId, activeEditClientId);
        }
      }
      return;
    }
    const confirmedEditHandoffActive = Boolean(localEditInFlight && confirmedEditTurn && activeEditClientId);
    let baseExistingTurns: readonly ThreadTurnRecord[] = existingTurns;
    if (confirmedEditHandoffActive && confirmedEditTurn && activeEditClientId) {
      // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/messages/message-edit.js:279-378
      // 分页读取命中已确认新轮时按权威 keepIds（authoritativeTurnIds ∪ pageTurnIds ∪ {confirmedTurnId}）原位裁剪旧分支，
      // 必须同步清掉 React 行内编辑态（单源真源）并清理挂起回执与轮询，避免末尾缺失检测误报「正在编辑的历史消息已不在当前记录中」。
      const settledReceiptId = hasEditPending ? (activePending?.receiptId ?? null) : null;
      this.onCancelMessageEditFn?.(threadId);
      markMessageEditApplied(threadId, activeEditClientId);
      settleLocalEditRevertAfterApply(threadId, activeEditClientId);
      if (hasEditPending) {
        this.deps.receiptStore.getState().clearPending(ownerKey, activeEditClientId);
        this.onEditMessageSettledFn?.({ threadId, receiptId: settledReceiptId, clientMessageId: activeEditClientId });
      }
      const keepIds = new Set<string>([...(Array.isArray(respOrder) ? respOrder : []), ...turnsData.map(turn => turn.id), confirmedEditTurn.id]);
      const cutIndex = activeEditTurnId ? existingTurns.findIndex(turn => turn.id === activeEditTurnId) : -1;
      const evictedTurns =
        cutIndex >= 0 ? existingTurns.slice(cutIndex).filter(turn => !keepIds.has(turn.id)) : existingTurns.filter(turn => !keepIds.has(turn.id));
      recordEvictedEditTurns(threadId, [...evictedTurns, activeEditTurnId], confirmedEditTurn.id);
      const { turnIds: evictedTurnIds, messageIdentities } = collectEvictedBranchIdentities(evictedTurns, [activeEditTurnId]);
      this.deps.receiptStore.getState().removeConfirmedMessagesForBranch(ownerKey, {
        threadId,
        evictedTurnIds,
        messageIdentities,
        clearAllForThread: cutIndex === 0 && !currentSlice?.hasOlder,
      });
      const pruned =
        cutIndex >= 0
          ? [...existingTurns.slice(0, cutIndex), ...existingTurns.slice(cutIndex).filter(turn => keepIds.has(turn.id))]
          : activeEditTurnId
            ? existingTurns.filter(turn => keepIds.has(turn.id))
            : existingTurns;
      baseExistingTurns = pruned.filter(turn => !(confirmedEditTurn.id === activeEditTurnId && turn.id === activeEditTurnId));
      const nowMs = this.deps.now();
      live.ingestThreadMeta(threadId, {
        messageEditReady: false,
        editableMessage: null,
        ...(confirmedEditTurn.status === "inProgress"
          ? { status: { type: "active" }, lastTurnOutcome: null, passiveActiveTurnId: null, passiveStartedAtMs: null }
          : {}),
        updatedAt: nowMs,
      });
      this.onFollowMessagesChangeFn?.(threadId, true);
      if (hasEditPending) {
        this.onWakeEditReceiptFn?.(threadId, activeEditClientId);
      }
    }
    // 遵守产品规范（docs/product-standards/sessions/conversation.md#会话任务清单恢复）：缺少 plan 字段不代表清空，明确返回数组才覆写；
    // 若服务端历史页缺省 plan 但本地实时态已有同轮次 plan，则保留已有 plan。
    // 同时按 LP-0301 经 mergeItemProjection 合并同 ID 条目（保护 AGY 子代理 agentThreadId 与已核对终态），
    // 并按 LP-0307 对挂起期间真实新增 touch（afterStartProbe / sinceDetachedProbe）执行零假阳性合流。
    // 用户要求（UI-046 / 阶段 3.8-4）：先合并服务端分页与本地完整前缀，再基于真实服务端分页保留上方连续旧轮，
    // 最后统一走 reconcileOwnerTurns 防消失守卫，避免残缺页先对账误尾插覆盖前缀或污染 pageTurnIds 吞掉顶部旧轮。
    const afterStartProbe = reconcileBaseline
      ? createSliceTouchProbe(currentSlice, reconcileBaseline.sliceAtStart?.touchEpoch ?? null, reconcileBaseline.sliceAtStart?.touchRevision ?? 0)
      : null;
    const sinceDetachedProbe = reconcileBaseline?.wasDetached
      ? createSliceTouchProbe(currentSlice, reconcileBaseline.detachedEpoch, reconcileBaseline.detachedRev)
      : null;
    const prevTurnsById = new Map(baseExistingTurns.map(t => [t.id, t]));
    const serverTurnIds = new Set(turnsData.map(t => t.id));
    const respThread = (resp as unknown as { readonly thread?: Record<string, unknown> }).thread;
    const liveStatusNow = normalizeThreadStatusType((currentSlice?.status ?? null) as Parameters<typeof normalizeThreadStatusType>[0]);
    const liveThreadSettledIdle =
      Boolean(liveStatusNow) &&
      !["active", "inProgress", "running"].includes(liveStatusNow) &&
      !(typeof currentSlice?.thread?.passiveActiveTurnId === "string" && currentSlice.thread.passiveActiveTurnId);
    // 按 6072e9be6 恢复（LP-0098）：若本次 HTTP 读取期间实时 claude/history/updated 已推进更新的原生顺序，
    // 迟到的 HTTP order 不得覆盖较新的原生顺序或将新轮次挤出尾部。
    const hasNewerLiveClaudeOrder = Boolean(afterStartProbe?.isFieldTouchedAfter("$session:claudeOrder"));
    // LP-0307：仅对通过 afterStartProbe / sinceDetachedProbe 且满足 4 条断层护栏的未落盘尾轮追加，同谱系替换零假阳性。
    // R2 Carbon #4：先筛选 appendedLiveTailTurns 并随 turnsData 一并传入 splitLookupTurns，防止实时流刚拆出的 -steer-turn-* 子轮对迟到父轮漏剥 plan/工具项。
    const appendedLiveTailTurns: ThreadTurnRecord[] = [];
    if (!confirmedEditHandoffActive && reconcileBaseline && baseExistingTurns.length > 0 && afterStartProbe) {
      let lastSharedIdx = -1;
      for (let i = 0; i < baseExistingTurns.length; i += 1) {
        if (serverTurnIds.has(baseExistingTurns[i]!.id)) lastSharedIdx = i;
      }
      const maxWindowTurnSeq = computeMaxWindowTurnSeq(turnsData);
      const authoritativeTurnIds = !hasNewerLiveClaudeOrder && Array.isArray(respOrder) ? new Set(respOrder) : null;
      const serverThreadStatus = normalizeThreadStatusType(
        (respThread?.status ?? currentSlice?.status ?? null) as Parameters<typeof normalizeThreadStatusType>[0],
      );
      const serverSettledIdle =
        Boolean(serverThreadStatus) &&
        !["active", "inProgress", "running"].includes(serverThreadStatus) &&
        !(typeof respThread?.passiveActiveTurnId === "string" && respThread.passiveActiveTurnId) &&
        !(typeof currentSlice?.thread?.passiveActiveTurnId === "string" && currentSlice.thread.passiveActiveTurnId);
      for (let idx = 0; idx < baseExistingTurns.length; idx += 1) {
        const liveTurn = baseExistingTurns[idx]!;
        if (!liveTurn?.id || serverTurnIds.has(liveTurn.id)) continue;
        if (isVirtualSentTurn(liveTurn) || isTurnEvictedByEdit(threadId, liveTurn)) continue;
        const touchedAfterStart = afterStartProbe.isTurnTouchedAfter(liveTurn.id);
        const touchedSinceDetached = sinceDetachedProbe?.isTurnTouchedAfter(liveTurn.id) ?? false;
        // 阶段 0.6-7（AGY P11）：服务端已明确收敛为空闲终态且历史页已返回轮次时，未在本次读取期间被新事件触达的陈旧孤儿 inProgress 轮次不得重新追回，
        // 防止拆轮更换轮次 ID 后残留未结束轮次复活停止按钮。
        const isActiveTurn = liveTurn.status === "inProgress" && !(serverSettledIdle && turnsData.length > 0 && !touchedAfterStart);
        const eligible =
          (isActiveTurn || touchedAfterStart || (reconcileBaseline.wasDetached && touchedSinceDetached)) &&
          canIncludeUnpersistedTailTurn({
            turnId: liveTurn.id,
            turn: liveTurn,
            idx,
            lastSharedIdx,
            authoritativeTurnIds,
            maxWindowTurnSeq,
            liveStoreSyncState: currentSlice?.syncState ?? null,
            touchedAfterStart,
            touchedSinceDetached,
            wasDetached: reconcileBaseline.wasDetached,
          });
        if (eligible) appendedLiveTailTurns.push(liveTurn);
      }
    }
    const liveMergeCtx: HistoryPageLiveMergeContext = {
      prevTurnsById,
      currentSlice,
      respThread,
      afterStartProbe,
      liveThreadSettledIdle,
      confirmedEditHandoffActive,
      confirmedEditTurn,
    };
    const mergedWithPlanAndItems = this.mergeHistoryPageTurnsWithLive({
      turnsData,
      splitLookupTurns: appendedLiveTailTurns.length > 0 ? [...turnsData, ...appendedLiveTailTurns] : turnsData,
      ...liveMergeCtx,
    });
    const liveAuthoritativeOrder =
      hasNewerLiveClaudeOrder && Array.isArray(currentSlice?.order) && currentSlice.order.length > 0
        ? currentSlice.order.filter(id => !isTurnIdEvictedByEdit(threadId, id))
        : undefined;
    const effectiveOrder = hasNewerLiveClaudeOrder
      ? (liveAuthoritativeOrder ?? existingTurns.filter(t => !isVirtualSentTurn(t) && !isTurnEvictedByEdit(threadId, t)).map(t => t.id))
      : respOrder;
    const authoritativeOrder = hasNewerLiveClaudeOrder ? liveAuthoritativeOrder : Array.isArray(respOrder) ? respOrder : undefined;
    const { preservedEarlierTurns, olderCursor } = resolvePreservedEarlierLiveTurns({
      switchToLiveTail,
      windowMode: currentSlice?.windowMode,
      hasExistingSlice: Boolean(currentSlice),
      currentOlderCursor: currentSlice?.olderCursor,
      baseExistingTurns,
      mergedPageTurns: mergedWithPlanAndItems,
      appendedLiveTailTurns,
      effectiveOrder,
      authoritativeOrder,
      respNextCursor: resp.nextCursor,
      respTotalTurns: resp.totalTurns,
      threadEvicted: getEvictedEditTurnsMap(threadId) ?? threadEvicted,
      editCutRevAtStart,
    });
    // 遵守 AGENTS.md：历史快照写入前强制经由已确认消息防消失守卫对账，防止空快照或迟到快照抹除未落盘的新确认消息。
    const preReconcileTurns = [...preservedEarlierTurns, ...mergedWithPlanAndItems, ...appendedLiveTailTurns];
    const preReconcileTurnIds = new Set(preReconcileTurns.map(turn => turn.id));
    const reconciled = this.deps.receiptStore.getState().reconcileOwnerTurns(ownerKey, preReconcileTurns, {
      threadId,
      knownTurnIds: authoritativeOrder ?? respOrder ?? currentSlice?.order ?? null,
      hasOlder: Boolean(olderCursor),
    });
    const mergedExtraTurnsById = this.mergeReconciledExtraAndSplitParents({
      reconciledTurns: reconciled.turns,
      preReconcileTurnIds,
      turnsData,
      ...liveMergeCtx,
    });
    let reconciledTurnsChanged = false;
    const mappedReconciledTurns = reconciled.turns.map(turn => {
      const nextTurn = filterReturnedPendingSteeringItems(mergedExtraTurnsById?.get(turn.id) ?? turn, currentSlice?.queue?.messages);
      if (nextTurn !== turn) reconciledTurnsChanged = true;
      return nextTurn;
    });
    const reconciledTurns = reconciledTurnsChanged ? mappedReconciledTurns : reconciled.turns;
    const { turns: mergedTurns } = applyHydratedBlobsToTurns(reconciledTurns, this.getThreadHydratedBlobMap(threadId));
    // 按 6072e9be6 恢复（LP-0351）：旧位置 assets/harness/features/conversation/history-view.js:1311-1316,1356-1361
    // 识别真实 claude- UUID 会话与 backend === "claude"，Antigravity / Codex 始终清空残留 sessionPlan。
    const isClaudeThread =
      this.paneIdentity.backend === "claude" ||
      live.byThreadId[threadId]?.thread?.backend === "claude" ||
      Boolean(claudeThreadId(threadId)) ||
      threadId.startsWith("claude-") ||
      threadId.startsWith("claude:");
    const keepLiveSessionPlan = Boolean(afterStartProbe?.isFieldTouchedAfter("$session:plan") && currentSlice?.sessionPlan !== undefined);
    const sessionPlanPatch = isClaudeThread
      ? keepLiveSessionPlan
        ? { sessionPlan: currentSlice?.sessionPlan }
        : Array.isArray(resp.sessionPlan)
          ? { sessionPlan: resp.sessionPlan }
          : {}
      : { sessionPlan: null };
    const shared = { olderCursor, hasOlder: Boolean(olderCursor), hasNewer: false, totalTurns: resp.totalTurns, updatedAt: this.deps.now() };
    if (switchToLiveTail) live.setWindowMode(threadId, { windowMode: "live_tail", ...shared });
    live.ingestTurnsPatch(threadId, {
      mode: "replace",
      turns: mergedTurns,
      order: effectiveOrder,
      enforceContiguousTail: true,
      syncState: "live",
      transcriptChecking: false,
      historyError: "",
      historyErrorCode: "",
      ...sessionPlanPatch,
      ...shared,
    });
    // 新会话历史落入实时池后立即按会话缓存数上限驱逐最旧空闲会话，联动释放投影缓存与 hydratedBlobs（OPT-052）。
    live.evictStaleThreads(this.liveThreadLimitFn(), [threadId]);
    this.finalizeLiveTailGapResync(threadId);
    this.advanceMediaReadVersion(threadId);
    this.scheduleDeferredFileChangeHydration(threadId, mergedTurns);
    // 按 6072e9be6 恢复（LP-0286）：旧位置 assets/harness/features/conversation/history.js:491-493 & history-view.js:1015-1035
    // 历史裁剪/替换后，若空闲行内编辑目标轮次或消息已不在当前记录中，立即触发自动退出并保留未提交修改（提交在途或刚完成本轮确认交接绝不误退）。
    const latestActiveEdit = confirmedEditHandoffActive ? null : this.getActiveMessageEditFn?.();
    if (latestActiveEdit && latestActiveEdit.threadId === threadId && !latestActiveEdit.submitting) {
      const pendingAfter = this.deps.receiptStore.getState().getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId }));
      const inFlight = Boolean(pendingAfter && pendingAfter.action === "editMessage" && pendingAfter.threadId === threadId);
      const stillPresent = mergedTurns.some(
        turn => turn.id === latestActiveEdit.turnId && (turn.items ?? []).some(item => item.id === latestActiveEdit.messageId),
      );
      if (!inFlight && !stillPresent) {
        // 按 6072e9be6 恢复（LP-0564）：旧位置 assets/harness/features/conversation/history-view.js:1032 精确原因文案。
        void this.onAbortIdleMessageEditFn?.(threadId, { reason: "正在编辑的历史消息已不在当前记录中" });
      }
    }
  }

  /**
   * 阶段 1-A & 返工 F3：历史快照落地后回放暂存增量；
   * 若仍存在缺口，安排下一宏任务触发受 1.5 秒冷却保护的补读。
   * 流式出字打底已统一按组件“挂载时有没有字”在显示层裁决，不再依赖历史写完标记。
   */
  private finalizeLiveTailGapResync(threadId: string): void {
    if (this.onHistoryCommittedFn?.(threadId) === true) {
      this.pendingDeltaGapResyncThreads.add(threadId);
      this.setTimerFn(() => {
        const detachedOrHidden =
          this.deps.liveStore.getState().byThreadId[threadId]?.windowMode === "detached" || (typeof document !== "undefined" && document.hidden === true);
        if (!this.disposed && !detachedOrHidden && this.paneIdentity.threadId === threadId && this.pendingDeltaGapResyncThreads.has(threadId)) {
          void this.requestGapResync(threadId);
        }
      }, 0);
    } else {
      this.pendingDeltaGapResyncThreads.delete(threadId);
    }
  }

  private setCompactionRecord(
    threadId: string,
    patch: Partial<CompactionRecord> & { readonly state: CompactionRecord["state"] },
    opts: { readonly required?: boolean } = {},
  ): CompactionRecord {
    const previous = this.compactions.get(threadId);
    const cur = this.getCompactionRecord(threadId);
    const idle = patch.state === "idle";
    const updatedAt = this.deps.now();
    const next: CompactionRecord = {
      threadId,
      state: patch.state,
      receiptId: idle ? null : (patch.receiptId ?? cur.receiptId),
      deviceId: idle ? null : patch.deviceId !== undefined ? patch.deviceId : (cur.deviceId ?? null),
      turnId: patch.turnId !== undefined ? patch.turnId : cur.turnId,
      itemId: patch.itemId !== undefined ? patch.itemId : cur.itemId,
      liveItemId: idle ? null : patch.liveItemId !== undefined ? patch.liveItemId : (cur.liveItemId ?? null),
      independentLifecycle: idle ? false : patch.independentLifecycle !== undefined ? patch.independentLifecycle : cur.independentLifecycle === true,
      baselineTurnId: idle ? null : patch.baselineTurnId !== undefined ? patch.baselineTurnId : (cur.baselineTurnId ?? null),
      baselineItemId: idle ? null : patch.baselineItemId !== undefined ? patch.baselineItemId : (cur.baselineItemId ?? null),
      acknowledged: idle ? false : (patch.acknowledged ?? cur.acknowledged),
      nativeConfirmed: idle ? false : (patch.nativeConfirmed ?? cur.nativeConfirmed),
      updatedAt,
    };
    this.compactions.set(threadId, next);
    if (idle) {
      // 按 6072e9be6 恢复（LP-0253）：旧位置 assets/harness/features/conversation/compaction.js:280-286；
      // 压缩进入 idle 终态（含明确失败/完成/手动解锁）时立即清理在途 3s 补读定时器，不留延时刷新。
      const pendingTimer = this.pendingCompactionStartTimers.get(threadId);
      if (pendingTimer !== undefined) {
        this.clearTimerFn(pendingTimer);
        this.pendingCompactionStartTimers.delete(threadId);
      }
    }
    try {
      const activeList = [...this.compactions.values()].filter(e => e.state !== "idle");
      if (activeList.length > 0) this.storage?.setItem(COMPACTION_STORAGE_KEY, JSON.stringify(activeList));
      else this.storage?.removeItem?.(COMPACTION_STORAGE_KEY);
    } catch (error) {
      if (opts.required) {
        // 按 6072e9be6 恢复（LP-0101）：旧位置 assets/harness/features/conversation/compaction.js:138-142
        // 回执未能持久保存时请求不会提交，内存占位也必须回退，不能把输入区永久锁在“压缩中”。
        if (previous) this.compactions.set(threadId, previous);
        else this.compactions.delete(threadId);
        throw error;
      }
    }
    this.deps.liveStore.getState().ingestStatus(threadId, { compaction: toStoreCompaction(next, updatedAt), updatedAt });
    return next;
  }

  private syncSidebarThreadReadLocally(threadId: string): boolean {
    // 按 6072e9be6 恢复（LP-0035 / LP-0177 / LP-0638）：旧位置 assets/harness/features/sidebar/list-state.js:659-687（markSidebarThreadReadLocally）
    // 已读回执成功后立即清除侧栏全部重复行（recent / pinned / projects）的 hasUnreadTurn 与旧 priority.attentionState="unread"；
    // 用户要求读完侧边后消除所属主会话的蓝点；同一父会话还有其它未读侧边时继续保留。（LP-0177 按 6072e9be6 恢复）
    const sidebar = this.deps.sessionStore.getState().sidebar as
      | (SidebarState & { readonly unreadSideThreads?: readonly { readonly id?: string; readonly parentThreadId?: string }[] })
      | null;
    if (!sidebar) return false;
    let changed = false;
    const rawUnreadSides = Array.isArray(sidebar.unreadSideThreads) ? sidebar.unreadSideThreads : null;
    const parents = new Set<string>();
    let nextUnreadSides = rawUnreadSides;
    if (rawUnreadSides) {
      for (const side of rawUnreadSides) {
        if (side?.id === threadId && typeof side.parentThreadId === "string" && side.parentThreadId) {
          parents.add(side.parentThreadId);
        }
      }
      const filtered = rawUnreadSides.filter(side => side?.id !== threadId);
      if (filtered.length !== rawUnreadSides.length) {
        changed = true;
        nextUnreadSides = filtered;
      }
    }
    const mapList = (list?: readonly SidebarThreadSummary[]) => {
      if (!Array.isArray(list)) return list;
      let dirty = false;
      const next = list.map(item => {
        if (!item) return item;
        let updated: SidebarThreadSummary = item;
        const extended = item as SidebarThreadSummary & {
          readonly priority?: Readonly<Record<string, unknown>> | null;
          readonly sideThreadAttention?: Readonly<Record<string, unknown>> | null;
        };
        if (parents.has(item.id) && extended.sideThreadAttention && typeof extended.sideThreadAttention === "object") {
          const nextParentUnread = Boolean(nextUnreadSides?.some(side => side?.parentThreadId === item.id));
          if (extended.sideThreadAttention.unread !== nextParentUnread) {
            dirty = true;
            updated = {
              ...updated,
              sideThreadAttention: { ...extended.sideThreadAttention, unread: nextParentUnread },
            } as SidebarThreadSummary;
          }
        }
        if (item.id === threadId) {
          const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : null;
          const needClearPriority = prevPriority?.attentionState === "unread";
          const needClearUnread = item.hasUnreadTurn === true || item.unread === true;
          if (needClearPriority || needClearUnread) {
            dirty = true;
            updated = {
              ...updated,
              hasUnreadTurn: false,
              unread: false,
              ...(needClearPriority ? { priority: { ...prevPriority, attentionState: prevPriority?.active === true ? "active" : "idle" } } : {}),
            } as SidebarThreadSummary;
          }
        }
        return updated;
      });
      if (dirty) changed = true;
      return dirty ? next : list;
    };
    const threads = mapList(sidebar.threads);
    const pinned = mapList(sidebar.pinned);
    const projects: readonly SidebarProjectGroup[] | undefined = Array.isArray(sidebar.projects)
      ? sidebar.projects.map(project => ({ ...project, threads: mapList(project.threads) }))
      : sidebar.projects;
    if (changed) {
      const nextSidebar = {
        ...sidebar,
        threads,
        pinned,
        projects,
        ...(nextUnreadSides ? { unreadSideThreads: nextUnreadSides } : {}),
      } as SidebarState;
      this.deps.sessionStore.getState().syncFromCoreState({ sidebar: nextSidebar });
    }
    // 用户要求（2026-12-23）：主会话已读回执成功后立即核对本地空闲/无异常/无待处理条件并解锁“移出分组”，
    // 不必等待排序保护期或 5 秒已读抑制到期补拉。
    const sbState = this.sidebarStore.getState();
    if (
      sbState.sidebarStatusAuthoritative &&
      sbState.recentPriorityIds.includes(threadId) &&
      isLocalPriorityClearableInSidebar(threadId, {
        statusAuthoritative: sbState.sidebarStatusAuthoritative,
        sideThreadsComplete: sbState.sideThreadsComplete,
        recent: threads,
        pinnedThreads: pinned,
        projects,
      })
    ) {
      sbState.markPriorityThreadClearable(threadId);
    }
    return changed;
  }

  private syncSidebarActiveQueue(threadId: string, snapshot: QueueSnapshotFields): void {
    // 按 6072e9be6 恢复（LP-0080）：旧位置 assets/harness/features/sidebar/list-state.js:591-612（applySidebarThreadQueue）
    if (!Array.isArray(snapshot.queuedMessages)) return;
    const { hasActiveQueue, parentThreadId, parentHasActiveQueue } = this.sidebarStore.getState().syncSideActiveQueue(threadId, snapshot);
    this.patchSidebarItems(item => {
      if (!item) return item;
      if (item.id === threadId) {
        const prev = (item as SidebarThreadSummary & { readonly hasActiveQueue?: boolean }).hasActiveQueue === true;
        return prev === hasActiveQueue ? item : ({ ...item, hasActiveQueue } as SidebarThreadSummary);
      }
      if (parentThreadId && item.id === parentThreadId) {
        const extended = item as SidebarThreadSummary & { readonly sideThreadAttention?: Readonly<Record<string, unknown>> | null };
        const prev = extended.sideThreadAttention?.activeQueue === true;
        if (prev === parentHasActiveQueue) return item;
        return {
          ...item,
          sideThreadAttention: { ...(extended.sideThreadAttention ?? {}), activeQueue: parentHasActiveQueue },
        } as SidebarThreadSummary;
      }
      return item;
    });
  }

  private patchSidebarItems(mapper: (item: SidebarThreadSummary) => SidebarThreadSummary): void {
    const sidebar = this.deps.sessionStore.getState().sidebar;
    if (!sidebar) return;
    let changed = false;
    const mapList = (list?: readonly SidebarThreadSummary[]) => {
      if (!Array.isArray(list)) return list;
      let dirty = false;
      const next = list.map(item => {
        const updated = mapper(item);
        if (updated === item) return item;
        dirty = true;
        return updated;
      });
      if (dirty) changed = true;
      return dirty ? next : list;
    };
    const threads = mapList(sidebar.threads);
    const pinned = mapList(sidebar.pinned);
    const projects: readonly SidebarProjectGroup[] | undefined = Array.isArray(sidebar.projects)
      ? sidebar.projects.map(project => ({ ...project, threads: mapList(project.threads) }))
      : sidebar.projects;
    if (changed) {
      this.deps.sessionStore.getState().syncFromCoreState({ sidebar: { ...sidebar, threads, pinned, projects } satisfies SidebarState });
    }
  }

  private syncSidebarExternalWriter(threadId: string, externalWriter: boolean): void {
    // 按 6072e9be6 恢复（LP-0233）：旧位置 assets/harness/features/sidebar/list-state.js（applySidebarThreadOwnership）
    // 仅在详情明确返回 boolean（true 确认占用 / false 确认释放）时同步侧栏全部重复行，null 未知绝不覆盖。
    this.patchSidebarItems(item => {
      if (item?.id !== threadId || item.externalWriter === externalWriter) return item;
      return { ...item, externalWriter };
    });
  }

  private applyThreadMetadata(
    threadId: string,
    thread: ThreadReadPayload,
    opts: { readonly reconcileOptions?: Readonly<Record<string, unknown>>; readonly requestsReadGeneration?: number } = {},
  ): void {
    const { compaction: rawComp, ...restThread } = thread;
    const updatedAt = this.deps.now();
    // 按 6072e9be6 恢复（LP-0573）：若本地存在未结压缩锁定记录（unknown/pending/running），
    // 服务端快照返回 idle 不得静默抹除本地恢复横幅，须保留至回执核对或人工确认解锁。
    const localComp = this.compactions.get(threadId);
    const localLocked = Boolean(localComp && localComp.state !== "idle");
    const rawCompState =
      rawComp && typeof rawComp === "object" && typeof (rawComp as { readonly state?: unknown }).state === "string"
        ? (rawComp as { readonly state: string }).state
        : "idle";
    const effectiveComp = localLocked && rawCompState === "idle" ? localComp : rawComp;
    const compPatch = effectiveComp ? { compaction: toStoreCompaction(effectiveComp, updatedAt) } : {};
    const live = this.deps.liveStore.getState();
    live.ingestThreadMeta(threadId, {
      ...restThread,
      ...compPatch,
      syncState: "live",
      updatedAt,
      ...(opts.reconcileOptions ? { reconcileOptions: opts.reconcileOptions } : {}),
    });
    const hasExplicitExternalWriter = typeof thread.externalWriter === "boolean";
    const latestMeta = live.byThreadId[threadId]?.thread;
    const reconciledStatus = opts.reconcileOptions && latestMeta?.status !== undefined ? latestMeta.status : (thread.status ?? null);
    live.ingestStatus(threadId, {
      status: reconciledStatus,
      ...(hasExplicitExternalWriter ? { externalWriter: thread.externalWriter } : {}),
      ...compPatch,
      syncState: "live",
      updatedAt,
    });
    if (hasExplicitExternalWriter) {
      this.syncSidebarExternalWriter(threadId, thread.externalWriter as boolean);
    }
    // 按 6072e9be6 恢复（LP-0094 / LP-0573）：服务端回读确认压缩状态（尤其 running 停止后复位 idle）时同步本地 compactions 记录；
    // 但本地处于未结 unknown 锁定时，服务端 idle 快照不得静默清除本地恢复横幅，须留待回执核对或人工确认解锁。
    if (rawComp && typeof rawComp.state === "string" && ["idle", "pending", "running", "unknown"].includes(rawComp.state)) {
      if (!(rawComp.state === "idle" && localComp?.state === "unknown")) {
        this.setCompactionRecord(threadId, {
          state: rawComp.state as CompactionRecord["state"],
          turnId: rawComp.turnId ?? null,
          itemId: rawComp.itemId ?? null,
          ...(rawComp.state === "running" ? { nativeConfirmed: true } : {}),
        });
      }
    }
    syncQueueSnapshot(this.deps.liveStore, threadId, thread, { authoritative: true, updatedAt });
    this.syncSidebarActiveQueue(threadId, thread);
    // 用户要求审批和问答均及时提醒：独立服务的带版本/明确已知快照包含全部请求，
    // 必须连同异步问答保存并核对，不能在阻塞请求筛选时丢掉；旧的未声明完整快照仍只替换阻塞部分。（LP-0238 / LP-0234 按 6072e9be6 恢复）
    if (!Array.isArray(thread.requests) || thread.requestsKnown === false) return;
    const store = this.deps.receiptStore.getState();
    const { requestsEpoch = null, requestsRevision = null } = thread;
    const includesAsync = requestsSnapshotIsVersioned(thread) || thread.requestsKnown === true;
    const meta = {
      partition: includesAsync ? ("all" as const) : ("blocking" as const),
      threadId,
      requestsEpoch,
      requestsRevision,
      requestsKnown: thread.requestsKnown,
      readGeneration: opts.requestsReadGeneration,
      authEpoch: store.authEpoch,
    };
    store.ingestProtocolRequests(this.getOwnerKey(threadId), thread.requests, meta);
  }

  selectAndLoadThread = async (
    threadId: string,
    opts: {
      readonly backend?: ConversationBackend;
      readonly instanceId?: string;
      readonly signal?: AbortSignal;
      readonly replaceHistory?: boolean;
      readonly onSettled?: () => void;
    } = {},
  ) => {
    const id = threadId.trim();
    if (!id) return { ok: false, stale: true };
    const token = Symbol("selectAndLoadThread");
    this.activeSelections.set(token, id);
    try {
      return await this.runSelectAndLoadThread(id, opts);
    } finally {
      this.activeSelections.delete(token);
    }
  };

  private runSelectAndLoadThread = async (
    id: string,
    opts: {
      readonly backend?: ConversationBackend;
      readonly instanceId?: string;
      readonly signal?: AbortSignal;
      readonly replaceHistory?: boolean;
      readonly onSettled?: () => void;
    } = {},
  ) => {
    const prevId = this.paneIdentity.threadId;
    if (this.paneKind === "main" && prevId && prevId !== id) {
      // 按 6072e9be6 恢复（LP-0582 / LP-0557）：切离原会话前写入终态轮次展示缓存，并以「会话绑定代次变更」中止旧会话在途读请求。
      // 阶段 1-1：切走会话时立即清理原会话与目标会话的流式缓释游标，切回时直接显示当前已有全文。
      clearProtocolStreamPacerForThread(prevId);
      clearProtocolStreamPacerForThread(id);
      this.rememberTranscriptSnapshot(prevId, { deferPersist: true });
      this.abortDisplayReads("会话绑定代次变更");
    }
    this.paneIdentity = rebindConversationPane(this.paneIdentity, id, { backend: opts.backend, instanceId: opts.instanceId });
    this.syncSessionLease(id);
    if (this.paneKind === "main") {
      if (prevId !== id) {
        this.selectionVersion += 1;
        // 按 6072e9be6 恢复（LP-0013 / LP-0141 C2-0736）：切换会话时复位关联会话返回挂起锁，并在切向非当前关联会话时清理旧 relatedSessionView，
        // 离开侧边创建父会话时仅清理本页本记录写入的 history.state[sideCreationHistoryKey]。
        if (sideCreationView && id !== sideCreationView.record?.parentThreadId) {
          clearOwnedSideCreationHistory(sideCreationView);
        }
        setRelatedBackPending(false);
        if (relatedSessionView?.threadId && relatedSessionView.threadId !== id) {
          setRelatedSessionView(null);
        }
        // 按 6072e9be6 恢复（LP-0292）：旧位置 assets/harness/features/conversation/transcript.js:57 & selection.js
        // 切会话时清空旧被动唤醒待已读与打开版本状态。
        resetNotifiedPassiveState();
        // 按 6072e9be6 恢复（LP-0325 / AGY-010）：切离会话时解除原会话手动未读保护，并将原会话已命中原生的确认记录标记 settled，防止再切回分页窗口时旧提问重排到顶部或末尾。
        if (prevId) {
          this.sidebarStore.getState().clearManualUnreadHold(prevId, this.unreadHoldScope());
          this.deps.receiptStore.getState().settleConfirmedMessages(this.getOwnerKey(prevId), prevId);
        }
        // 切换主会话时清空上一会话的审批/问答缓存及 requestsEpoch 门控，防止跨后端切换（如 Claude -> Codex -> Claude）永久退役实例 epoch。
        const ownerKey = this.getOwnerKey(id);
        this.deps.receiptStore.getState().resetOwnerRequests(ownerKey);
        // 切换主会话时仅清理未绑定具体目标键的遗留面板级 stopping，保留原会话按 targetKey 分桶的在途停止态（待其 finally 自行释放）。
        const curOwner = this.deps.receiptStore.getState().owners[ownerKey];
        if (curOwner?.activities.stopping === true && !curOwner.activityTargetKey) {
          this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: false });
        }
      }
      // 按 6072e9be6 恢复（LP-0292）：旧位置 assets/harness/features/conversation/selection.js & 15-streaming-scheduler-worker.case.mjs:2993-3065
      // 冷切读取前登记正整数 pendingOpenReadVersion，供读取提交后按原契约补交 opened: true 已读。
      const existingSlice = this.deps.liveStore.getState().byThreadId[id];
      if (!existingSlice || existingSlice.turns.length === 0) {
        setPendingOpenReadVersion(this.paneIdentity.bindingEpoch);
      }
      this.deps.sessionStore.getState().syncFromCoreState({ selectedThreadId: id });
      // 按 6072e9be6 恢复（LP-0019）：主会话切换写入新 selectedThreadId 后立即校验通知归属，收起归属旧会话的失效提示。
      syncNoticeOwner();
      // 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:40）：主面板选中或切换会话时立即同步地址栏为 #thread=<id>。
      syncThreadHash(id, { replace: opts.replaceHistory === true });
    }
    this.deps.liveStore.getState().touchThread(id);
    // 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/features/conversation/selection.js & 08-reconnect-side-drafts.case.mjs:5992-6021；
    // 没有内存展示记录且尚未拿到实时会话时，异步预恢复 readCache("thread", id) 至展示缓存（绝不写入 liveStore.thread 伪装实时会话）。
    if (this.paneKind === "main" && !this.deps.liveStore.getState().byThreadId[id]?.thread && !threadDisplays.has(threadDisplayKey(id)) && this.readCache) {
      const preRestoreScope = this.scope();
      const preRestoreBindingEpoch = this.paneIdentity.bindingEpoch;
      const preRestoreAuthEpoch = this.deps.receiptStore.getState().authEpoch;
      void Promise.resolve(this.readCache.get(preRestoreScope, "thread", id))
        .then(saved => {
          if (this.isStaleRead(id, preRestoreBindingEpoch, preRestoreAuthEpoch, opts.signal)) return;
          if (this.deps.liveStore.getState().byThreadId[id]?.thread) return;
          if (saved && typeof saved === "object" && (saved as { readonly id?: unknown }).id === id) {
            rememberThreadDisplay(saved, { persist: false });
            notifyThreadDisplayCacheRevision();
          }
        })
        .catch(() => {});
    }
    const existingSlice = this.deps.liveStore.getState().byThreadId[id];
    const hasLiveTurns = Boolean(existingSlice && existingSlice.turns.length > 0);
    // 按 6072e9be6 恢复（LP-0300）：旧位置 assets/harness/features/conversation/selection.js:435-490 & session-reader.js:2156-2166
    // 1) 命中 live 状态池：走 skipInitialHistoryIfFresh 指纹比对，一致时零占位免发 /api/read/history，失配时先置 transcriptChecking=true 补拉；
    // 2) 命中 stale 状态池：保留原画面，先置 transcriptChecking=true 并发补拉；
    // 3) 冷切未命中状态池：仅明确离线或断连退避时回退 IndexedDB 快照；首次冷启动 SSE CONNECTING 正常握手视作在线态，绝不闪旧快照。
    if (hasLiveTurns) {
      if (existingSlice!.syncState === "live") {
        return this.reloadThread(id, { signal: opts.signal, skipInitialHistoryIfFresh: true, onSettled: opts.onSettled });
      }
      this.deps.liveStore.getState().setTranscriptChecking(id, true);
      return this.reloadThread(id, { signal: opts.signal, onSettled: opts.onSettled });
    }
    const streamInfo = this.getStreamStateFn?.() ?? null;
    // 用户明确要求：首次阅读会话（含重启/刷新后首次打开）在线时直接从「加载中」过渡到服务端最新内容，
    // 不先闪现 IndexedDB 里的旧轮次；仅首次冷启动 SSE 正常握手（非错误重连退避）视作在线态，明确离线或断连退避时回退持久化快照。（LP-0576 / LP-0354 按 6072e9be6 恢复）
    const inErrorBackoff =
      streamInfo?.inErrorBackoff === true ||
      streamInfo?.streamRetry != null ||
      (typeof streamInfo?.streamBackoff === "number" && streamInfo.streamBackoff > 1000);
    const streamConnecting = streamInfo?.readyState === 0 && !inErrorBackoff;
    const connected = typeof streamInfo?.connected === "boolean" ? streamInfo.connected : this.deps.sessionStore.getState().transportConnected !== false;
    const offlineFallback = (typeof navigator !== "undefined" && navigator.onLine === false) || (!connected && !streamConnecting);
    if (offlineFallback && this.readCache) {
      const bindingEpoch = this.paneIdentity.bindingEpoch;
      const authEpoch = this.deps.receiptStore.getState().authEpoch;
      const currentScope = this.scope();
      const [snapshot, view] = (await Promise.all([this.readCache.get(currentScope, "transcript", id), this.readCache.get(currentScope, "view", "last")])) as [
        {
          readonly turns?: readonly ThreadTurnRecord[];
          readonly claudeOrder?: readonly string[] | null;
          readonly order?: readonly string[] | null;
          readonly transcriptEvents?: readonly Readonly<Record<string, unknown>>[];
          readonly sessionPlan?: readonly unknown[] | null;
          readonly olderCursor?: string | null;
          readonly followMessages?: boolean;
          readonly scrollTop?: number;
          readonly anchor?: unknown;
        } | null,
        { readonly threadId?: string; readonly followMessages?: boolean; readonly scrollTop?: number; readonly anchor?: unknown } | null,
      ];
      if (this.isStaleRead(id, bindingEpoch, authEpoch, opts.signal)) return { ok: false, stale: true };
      if (snapshot && Array.isArray(snapshot.turns) && snapshot.turns.length > 0) {
        const mergedView =
          view?.threadId === id
            ? {
                followMessages: typeof view.followMessages === "boolean" ? view.followMessages : snapshot.followMessages,
                scrollTop: typeof view.scrollTop === "number" ? view.scrollTop : snapshot.scrollTop,
                anchor: view.anchor !== undefined ? view.anchor : snapshot.anchor,
              }
            : {
                followMessages: snapshot.followMessages,
                scrollTop: snapshot.scrollTop,
                anchor: snapshot.anchor,
              };
        const isClaude = opts.backend === "claude" || Boolean(claudeThreadId(id)) || id.startsWith("claude-") || id.startsWith("claude:");
        const filteredPlan = isClaude ? (snapshot.sessionPlan ?? null) : null;
        const deviceId = this.deps.sessionStore.getState().deviceId || coreSession?.device?.id || currentScope;
        if (deviceId) {
          transcriptCache.put(deviceId, id, { ...snapshot, ...mergedView, sessionPlan: filteredPlan }, null);
        }
        const cachedTurns = snapshot.turns.filter(turn => !isTurnEvictedByEdit(id, turn));
        const rawCachedOrder = Array.isArray(snapshot.order) ? snapshot.order : Array.isArray(snapshot.claudeOrder) ? snapshot.claudeOrder : undefined;
        const cachedOrder = rawCachedOrder ? rawCachedOrder.filter(tid => !isTurnIdEvictedByEdit(id, tid)) : undefined;
        if (cachedTurns.length > 0) {
          this.deps.receiptStore.getState().acknowledgeNativeTurns(this.getOwnerKey(id), cachedTurns, {
            threadId: id,
            knownTurnIds: cachedOrder ?? null,
            hasOlder: Boolean(snapshot.olderCursor),
          });
        }
        this.flushPendingDeltasBeforeHistoryCommit(id);
        this.deps.liveStore.getState().ingestTurnsPatch(id, {
          mode: "replace",
          turns: cachedTurns,
          ...(cachedOrder ? { order: cachedOrder } : {}),
          ...(Array.isArray(snapshot.transcriptEvents) ? { transcriptEvents: snapshot.transcriptEvents } : {}),
          sessionPlan: filteredPlan,
          savedView: mergedView,
          olderCursor: snapshot.olderCursor ?? null,
          hasOlder: Boolean(snapshot.olderCursor),
          syncState: "stale",
          transcriptChecking: false,
          updatedAt: this.deps.now(),
        });
        opts.onSettled?.();
        return { ok: true, fromCache: true };
      }
    }
    return this.reloadThread(id, { signal: opts.signal, onSettled: opts.onSettled });
  };

  // 按 6072e9be6 恢复（LP-0091 / AGY-003）：旧位置 assets/harness/features/conversation/history.js:1349-1350,1373-1380 & session-reader.js:2418-2428
  // 主面板与非主面板统一对明确终态/空闲状态触发轻量重读（点击停止确认中断后及时同步服务端 messageEditReady 与 editableMessage 恢复最后一条消息编辑），
  // 并通过 skipInitialHistoryIfFresh 核对 historyFingerprint，一致时免发 /api/read/history。
  handlePaneEvent = (event: RuntimeServerEvent | null | undefined): Promise<unknown> | null => {
    if (!event || typeof event.method !== "string") return null;
    const threadId = this.paneIdentity.threadId;
    if (!threadId || this.lifecycleState.availability === "missing") return null;
    const params = (event.params && typeof event.params === "object" ? event.params : {}) as Record<string, unknown>;
    const errRecord = params.error && typeof params.error === "object" ? (params.error as Record<string, unknown>) : null;
    const evtThreadId =
      (typeof params.threadId === "string" && params.threadId) ||
      (typeof params.conversationId === "string" && params.conversationId) ||
      (params.thread && typeof params.thread === "object" && typeof (params.thread as Record<string, unknown>).id === "string"
        ? ((params.thread as Record<string, unknown>).id as string)
        : "") ||
      (typeof errRecord?.threadId === "string" && errRecord.threadId) ||
      (typeof errRecord?.conversationId === "string" && errRecord.conversationId) ||
      "";
    if (!evtThreadId || evtThreadId !== threadId) return null;
    const isDetachedOrHidden =
      this.deps.liveStore.getState().byThreadId[threadId]?.windowMode === "detached" || (typeof document !== "undefined" && document.hidden === true);
    if (isDetachedOrHidden) {
      if (event.method === "remote/deltaGapResync") {
        // R6：上翻历史或切到后台时先挂起缺口补读标记，切回最新尾部或前台后自动补齐，避免丢字停滞。
        this.pendingDeltaGapResyncThreads.add(threadId);
      }
      return null;
    }

    if (event.method === "remote/deltaGapResync" || this.pendingDeltaGapResyncThreads.has(threadId)) {
      const pending = this.requestGapResync(threadId);
      if (event.method === "remote/deltaGapResync" || pending) return pending;
    }
    if (event.method === "turn/completed") {
      return this.reloadThread(threadId, { skipInitialHistoryIfFresh: true });
    }
    if (event.method === "error") {
      const errObj = (params.error && typeof params.error === "object" ? params.error : params) as Record<string, unknown>;
      const willRetry = params.willRetry === true || params.will_retry === true || errObj.willRetry === true || errObj.will_retry === true;
      if (!willRetry) return this.reloadThread(threadId, { skipInitialHistoryIfFresh: true });
      return null;
    }
    if (event.method === "thread/status/changed") {
      const rawStatus =
        params.status && typeof params.status === "object" && "status" in (params.status as Record<string, unknown>)
          ? (params.status as Record<string, unknown>).status
          : params.status;
      const statusType = normalizeThreadStatusType(rawStatus as Parameters<typeof normalizeThreadStatusType>[0]);
      if (TERMINAL_LIGHT_RELOAD_STATUSES.has(statusType)) {
        return this.reloadThread(threadId, { skipInitialHistoryIfFresh: true });
      }
    }
    return null;
  };

  /**
   * 正文增量接不上时补读历史。同一会话同时只有一次读历史：已有一次在途就不打断、不另发，等它写进正文后再看还缺不缺；
   * 因缺字发起的读取，两次之间至少隔 1.5 秒。
   */
  private requestGapResync(threadId: string): Promise<unknown> | null {
    this.pendingDeltaGapResyncThreads.add(threadId);
    if (this.activeReadThreads.get("thread") === threadId || this.activeReadThreads.get("history-latest") === threadId || this.gapResyncTimers.has(threadId)) {
      return null;
    }
    const wait = (this.gapResyncAt.get(threadId) ?? -Infinity) + 1500 - this.deps.now();
    if (wait > 0) {
      this.gapResyncTimers.set(
        threadId,
        this.setTimerFn(() => {
          this.gapResyncTimers.delete(threadId);
          const detachedOrHidden =
            this.deps.liveStore.getState().byThreadId[threadId]?.windowMode === "detached" || (typeof document !== "undefined" && document.hidden === true);
          if (!this.disposed && !detachedOrHidden && this.paneIdentity.threadId === threadId && this.pendingDeltaGapResyncThreads.has(threadId)) {
            void this.requestGapResync(threadId);
          }
        }, wait),
      );
      return null;
    }
    this.gapResyncAt.set(threadId, this.deps.now());
    return this.reloadThread(threadId).catch(() => null);
  }

  reloadThread = async (
    rawThreadId?: string | null,
    opts: {
      readonly skipHistory?: boolean;
      readonly skipInitialHistoryIfFresh?: boolean;
      readonly allowMissingCheck?: boolean;
      readonly signal?: AbortSignal;
      readonly recoveryCurrent?: () => boolean;
      readonly onSettled?: () => void;
    } = {},
  ) => {
    const threadId = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    if (!threadId) return { ok: false, stale: true };
    if (threadId === this.paneIdentity.threadId) {
      this.syncSessionLease(threadId);
    }
    this.pendingRenderDirtyThreads.delete(threadId);
    const pendingRevertTimer = this.pendingRevertReloadTimers.get(threadId);
    if (pendingRevertTimer !== undefined) {
      this.clearTimerFn(pendingRevertTimer);
      this.pendingRevertReloadTimers.delete(threadId);
    }
    const sliceAtEntry = this.deps.liveStore.getState().byThreadId[threadId];
    const entryStatusRev = sliceAtEntry?.statusRev ?? 0;
    const fetchHistory = opts.skipHistory !== true && sliceAtEntry?.windowMode !== "detached";
    const hadPendingDeltaGapResync = fetchHistory && this.pendingDeltaGapResyncThreads.delete(threadId);
    const entryRealTurns = sliceAtEntry ? sliceAtEntry.turns.filter(t => !isVirtualSentTurn(t)) : [];
    const entryLatestTurnId = entryRealTurns.at(-1)?.id ?? null;
    // 阶段 0.6-7（P11）：若本地存在非末轮的未结束轮次，不能走 skipInitialHistoryIfFresh 跳过历史补拉，必须同步全部未结束轮次状态。
    const hasNonLatestUnfinishedTurn = entryRealTurns.some(
      t => t.id !== entryLatestTurnId && ["active", "inProgress", "running"].includes(normalizeThreadStatusType(t.status)),
    );
    const useLiveFreshSkip =
      opts.skipInitialHistoryIfFresh === true &&
      fetchHistory &&
      !hadPendingDeltaGapResync &&
      !hasNonLatestUnfinishedTurn &&
      Boolean(sliceAtEntry && sliceAtEntry.turns.length > 0 && sliceAtEntry.syncState === "live");
    if (opts.recoveryCurrent && this.activeReads.has("thread")) return { ok: false, stale: true };
    const bindingEpochAtStart = this.paneIdentity.bindingEpoch;
    let gapResyncHistoryCommitted = false;
    return this.withExclusiveRead("thread", threadId, opts.signal, async ({ signal, isStale }) => {
      try {
        const before = this.deps.liveStore.getState().byThreadId[threadId];
        let historyReadSliceAtStart = before;
        let editCutRevAtStart = getEditCutRevision();
        const usageAtStart = before?.thread?.tokenUsage;
        const usageVerAtStart = before?.tokenUsageVersion ?? 0;
        const statusRevAtStart = Math.min(entryStatusRev, before?.statusRev ?? 0);
        const readMarkVerAtStart = before?.readMarkVersion ?? 0;
        // 按 6072e9be6 恢复（LP-0354）：旧位置 assets/harness/features/conversation/session-reader.js:2139-2155
        // 请求前锁定尾端基准轮次 ID 与已知轮次数，以便区分上翻前置旧轮次与真正尾端新增轮次，防止指纹假失配。
        const liveBaselineIds = before
          ? before.turns.map(t => t?.id).filter((tid): tid is string => typeof tid === "string" && !tid.startsWith("remote-confirmed-turn:"))
          : [];
        const liveBaselineSet = new Set(liveBaselineIds);
        const lastLiveIdAtStart = liveBaselineIds.at(-1) ?? null;
        const knownTurnCountAtStart =
          typeof before?.totalTurns === "number" && Number.isInteger(before.totalTurns) && before.totalTurns >= 0
            ? Math.max(before.totalTurns, liveBaselineIds.length)
            : liveBaselineIds.length;
        const requestsReadGeneration = this.deps.receiptStore.getState().getThreadRequestGeneration(threadId);
        type SettledRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };
        const settleRead = <T>(promise: Promise<T>): Promise<SettledRead<T>> =>
          promise.then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          );
        let historySyncingError: unknown = null;
        const fetchHistorySafe = () =>
          this.deps.callJson<HistoryReadResponse>("/api/read/history", this.latestHistoryBody(threadId), { signal }).catch(err => {
            if (isSessionStoreSyncingError(err)) {
              historySyncingError = err;
              return null;
            }
            throw err;
          });
        // 按 6072e9be6 恢复（LP-0085）：旧位置 assets/harness/features/conversation/session-reader.js:1965-1975
        // 缺失重查期间先等待 /api/read/thread 确认会话有效再启动历史读取，防止并行 /api/read/history 抢先 200 写回 turns 或在 500 时破坏缺失占位。
        // 并行读取时解耦 /api/read/thread 与 /api/read/history 的失败处理（对齐基线 session-reader.js:1965-2045）：
        // 避免 /api/read/thread 单边失败连坐清空已成功历史或误写 liveStore.historyError，也避免 /api/read/history 失败丢弃已返回的会话元数据。
        const serialThreadFirst = opts.allowMissingCheck === true || this.lifecycleState.availability === "missing";
        const runParallelHistory = fetchHistory && !useLiveFreshSkip && !serialThreadFirst;
        const threadReq = settleRead(this.deps.callJson<{ readonly thread?: ThreadReadPayload }>("/api/read/thread", { threadId }, { signal }));
        const histReq: Promise<SettledRead<HistoryReadResponse | null>> = runParallelHistory
          ? settleRead(fetchHistorySafe())
          : Promise.resolve({ ok: true as const, value: null });
        const threadOutcome = await threadReq;
        if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || (opts.recoveryCurrent && !opts.recoveryCurrent())) {
          return { ok: false, stale: true };
        }
        if (!threadOutcome.ok) {
          const handled = await this.handleThreadReadError(threadOutcome.error, threadId);
          if (handled) return handled;
          if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || (opts.recoveryCurrent && !opts.recoveryCurrent())) {
            return { ok: false, stale: true };
          }
          const threadMarkedMissing =
            this.lifecycleState.availability === "missing" || (this.paneIdentity.paneKind === "main" && isMissingThreadError(threadOutcome.error, threadId));
          if (threadMarkedMissing) {
            // 会话已被标记缺失或触发主面板清理：严禁继续等待并提交并行 /api/read/history 覆盖缺失占位。
            this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
            throw threadOutcome.error;
          }
          if (runParallelHistory) {
            const histOutcome = await histReq;
            if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || (opts.recoveryCurrent && !opts.recoveryCurrent())) {
              return { ok: false, stale: true };
            }
            if (historySyncingError) {
              this.recordHistoryReadFailure(threadId, historySyncingError);
            } else if (!histOutcome.ok) {
              const histHandled = await this.handleThreadReadError(histOutcome.error, threadId);
              if (histHandled) return histHandled;
              if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || (opts.recoveryCurrent && !opts.recoveryCurrent())) {
                return { ok: false, stale: true };
              }
              if (
                this.lifecycleState.availability === "missing" ||
                (this.paneIdentity.paneKind === "main" && isMissingThreadError(histOutcome.error, threadId))
              ) {
                this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
              } else {
                this.recordHistoryReadFailure(threadId, histOutcome.error);
              }
            } else if (!opts.recoveryCurrent && histOutcome.value && Array.isArray(histOutcome.value.data)) {
              this.commitLiveTailHistory(threadId, histOutcome.value, false, {
                sliceAtStart: historyReadSliceAtStart,
                wasDetached: historyReadSliceAtStart?.windowMode === "detached",
                detachedEpoch: historyReadSliceAtStart?.detachedTouchEpoch ?? historyReadSliceAtStart?.touchEpoch ?? null,
                detachedRev: historyReadSliceAtStart?.detachedTouchRevision ?? historyReadSliceAtStart?.touchRevision ?? 0,
                editCutRevAtStart,
              });
              gapResyncHistoryCommitted = true;
            } else {
              const curSlice = this.deps.liveStore.getState().byThreadId[threadId];
              if (!opts.recoveryCurrent && (curSlice?.turns?.length ?? 0) === 0) {
                this.recordHistoryReadFailure(threadId, threadOutcome.error);
              } else {
                this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
              }
            }
          } else {
            const curSlice = this.deps.liveStore.getState().byThreadId[threadId];
            if (fetchHistory && (curSlice?.turns?.length ?? 0) === 0) {
              this.recordHistoryReadFailure(threadId, threadOutcome.error);
            } else {
              this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
            }
          }
          throw threadOutcome.error;
        }
        const latest = threadOutcome.value?.thread;
        if (!latest || latest.id !== threadId) throw new Error("会话返回内容与当前会话不一致");
        if (this.lifecycleState.availability === "missing") {
          this.dispatchLifecycle({ type: "THREAD_LOADED", thread: latest }, { threadId });
        }
        let historyOutcome: SettledRead<HistoryReadResponse | null> = runParallelHistory ? await histReq : { ok: true, value: null };
        if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || (opts.recoveryCurrent && !opts.recoveryCurrent())) {
          return { ok: false, stale: true };
        }
        if (serialThreadFirst && fetchHistory && !useLiveFreshSkip) {
          historyReadSliceAtStart = this.deps.liveStore.getState().byThreadId[threadId];
          editCutRevAtStart = getEditCutRevision();
          historyOutcome = await settleRead(fetchHistorySafe());
          if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || (opts.recoveryCurrent && !opts.recoveryCurrent())) {
            return { ok: false, stale: true };
          }
        }

        // 按 6072e9be6 恢复（LP-0091 / LP-0300）：skipInitialHistoryIfFresh 先核对 historyFingerprint，一致则跳过 /api/read/history；
        // 失配时在发起补拉前先置 transcriptChecking=true 并中止在途上翻旧页请求，防跨页历史断层与游标冻结。
        let skippedHistory = false;
        if (useLiveFreshSkip && fetchHistory) {
          const currentLive = this.deps.liveStore.getState().byThreadId[threadId];
          const currentRealIds = currentLive
            ? currentLive.turns.map(t => t?.id).filter((tid): tid is string => typeof tid === "string" && !tid.startsWith("remote-confirmed-turn:"))
            : [];
          const lastLiveIndex = lastLiveIdAtStart ? currentRealIds.indexOf(lastLiveIdAtStart) : -1;
          const addedTurns =
            lastLiveIndex >= 0 ? currentRealIds.slice(lastLiveIndex + 1).length : currentRealIds.filter(tid => !liveBaselineSet.has(tid)).length;
          const effectiveKnownTurnCount = knownTurnCountAtStart + addedTurns;
          const matched = liveThreadMatchesFingerprint(toLiveFingerprintView(currentLive, { knownTurnCount: effectiveKnownTurnCount }), latest);
          if (matched === true && currentLive?.syncState === "live") {
            skippedHistory = true;
            this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
          } else {
            this.deps.liveStore.getState().setTranscriptChecking(threadId, true);
            this.activeReads.get("history-older")?.abort(new DOMException("指纹失配补拉中止旧页请求", "AbortError"));
            historyReadSliceAtStart = this.deps.liveStore.getState().byThreadId[threadId];
            editCutRevAtStart = getEditCutRevision();
            historyOutcome = await settleRead(fetchHistorySafe());
            if (isStale() || (opts.recoveryCurrent && !opts.recoveryCurrent())) return { ok: false, stale: true };
          }
        }
        const historyResp = historyOutcome.ok ? historyOutcome.value : null;

        // 补偿读取只提交完整且未被新事件超越的快照；历史失败、已切换窗口或新一轮输出均保留现场。
        // 按 6072e9be6 恢复（LP-0561）：遇到 503 sessionStoreSyncing 时不得在此早退吞掉同步错误，交由下方写入 historyError 与 historyErrorCode 供顶部重试条展示。
        if (opts.recoveryCurrent) {
          if (!historyOutcome.ok) {
            const histHandled = await this.handleThreadReadError(historyOutcome.error, threadId);
            if (histHandled) return histHandled;
            if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId) || !opts.recoveryCurrent()) {
              return { ok: false, stale: true };
            }
            if (
              this.lifecycleState.availability === "missing" ||
              (this.paneIdentity.paneKind === "main" && isMissingThreadError(historyOutcome.error, threadId))
            ) {
              this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
            } else {
              this.recordHistoryReadFailure(threadId, historyOutcome.error);
            }
            throw historyOutcome.error;
          }
          if (
            fetchHistory &&
            !skippedHistory &&
            !historySyncingError &&
            (!Array.isArray(historyResp?.data) || (historyResp.threadId != null && historyResp.threadId !== threadId))
          ) {
            return { ok: false, stale: true };
          }
          if (before?.revisions !== this.deps.liveStore.getState().byThreadId[threadId]?.revisions) return { ok: false, superseded: true };
        }
        if (!historyOutcome.ok) {
          const histHandled = await this.handleThreadReadError(historyOutcome.error, threadId);
          if (histHandled) return histHandled;
          if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId)) {
            return { ok: false, stale: true };
          }
          // /api/read/history 404 已触发缺失收敛或主面板清理：严禁继续用 thread 元数据覆写已缺失/已清理会话。
          if (
            this.lifecycleState.availability === "missing" ||
            (this.paneIdentity.paneKind === "main" && isMissingThreadError(historyOutcome.error, threadId))
          ) {
            this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
            throw historyOutcome.error;
          }
        }
        // 压缩完成或新的用量通知可能先于旧快照返回；仅保留期间变化的用量，其余元数据正常合并。
        const currentSliceNow = this.deps.liveStore.getState().byThreadId[threadId];
        const usageNow = currentSliceNow?.thread?.tokenUsage;
        const usageChanged = usageNow !== usageAtStart || (currentSliceNow !== undefined && currentSliceNow.tokenUsageVersion !== usageVerAtStart);
        // 按 6072e9be6 恢复（LP-0292）：旧位置 assets/harness/features/conversation/session-reader.js:2041-2056
        // 若读取在途期间发生实时状态/被动唤醒事件（statusRev 推进）或本地已读提交（readMarkVersion 推进 / markRead 在途），
        // 向 reconcileThreadReadSnapshot 传入 runtimeChanged 与 readMarkChanged，防止旧快照复活编辑入口或把已读会话回退为未读蓝点。
        const runtimeChanged = currentSliceNow !== undefined && currentSliceNow.statusRev !== statusRevAtStart;
        const readMarkChanged =
          (currentSliceNow !== undefined && currentSliceNow.readMarkVersion !== readMarkVerAtStart) || this.inFlightMarkReads.has(threadId);
        const reconcileOptions =
          runtimeChanged || readMarkChanged
            ? {
                ...(runtimeChanged
                  ? {
                      runtimeChanged: true,
                      notifiedStatus: currentSliceNow.status,
                      notifiedPassiveTurnId: currentSliceNow.thread?.passiveActiveTurnId,
                      notifiedPassiveStartedAtMs: currentSliceNow.thread?.passiveStartedAtMs ?? null,
                    }
                  : {}),
                ...(readMarkChanged ? { readMarkChanged: true } : {}),
              }
            : undefined;
        const serverTurnIds = new Set(
          Array.isArray(latest.turns) ? latest.turns.map(t => (t && typeof t === "object" ? (t as { readonly id?: unknown }).id : null)).filter(Boolean) : [],
        );
        const preserveLiveUnread =
          currentSliceNow?.thread?.hasUnreadTurn === true &&
          latest.hasUnreadTurn === false &&
          currentSliceNow.turns.some(t => t?.id && !serverTurnIds.has(t.id) && (t.status === "completed" || t.status === "failed"));
        const effectiveLatest =
          !usageChanged && !preserveLiveUnread
            ? latest
            : {
                ...latest,
                ...(usageChanged ? { tokenUsage: usageNow } : {}),
                ...(preserveLiveUnread ? { hasUnreadTurn: true } : {}),
              };
        this.applyThreadMetadata(threadId, effectiveLatest, {
          reconcileOptions,
          requestsReadGeneration,
        });
        // 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/features/session/thread-display.js:41-129 & 08-reconnect-side-drafts.case.mjs:5390-5430；
        // 会话详情落位后同步更新内存与持久化展示缓存（自动剥离 requests/readOnly/status，临时侧边仅内存不落盘）。
        const savedDisplay = rememberThreadDisplay(effectiveLatest);
        if (
          savedDisplay &&
          this.readCache &&
          this.readCache !== getActiveReadCache() &&
          typeof this.readCache.put === "function" &&
          persistentThreadDisplayAllowed(threadId, savedDisplay)
        ) {
          const persistScope = this.scope();
          if (persistScope) {
            void Promise.resolve(this.readCache.put(persistScope, "thread", threadId, savedDisplay)).catch(() => {});
          }
        }
        notifyThreadDisplayCacheRevision();
        if (this.paneIdentity.paneKind === "main") {
          // 按 6072e9be6 恢复（LP-0013）：主面板拉取会话元数据后同步关联会话布局与地址栏状态。
          applyRelatedThreadMetadata(latest);
        }
        if (!historyOutcome.ok) {
          this.recordHistoryReadFailure(threadId, historyOutcome.error);
          throw historyOutcome.error;
        }
        if (historySyncingError) {
          // 按 6072e9be6 恢复（LP-0091）：/api/read/history 返回 503 sessionStoreSyncing 时保留服务端中文消息与 errorCode 供重试恢复。
          const syncMessage = sessionStoreSyncingMessage(historySyncingError);
          this.deps.liveStore.getState().ingestTurnsPatch(threadId, {
            mode: "upsert",
            turns: [],
            historyError: syncMessage,
            historyErrorCode: SESSION_STORE_SYNCING_ERROR_CODE,
            transcriptChecking: false,
            updatedAt: this.deps.now(),
          });
          opts.onSettled?.();
          return {
            ok: false,
            reason: "session_store_syncing" as const,
            errorCode: SESSION_STORE_SYNCING_ERROR_CODE,
            message: syncMessage,
            retryable: true,
          };
        }
        if (historyResp && Array.isArray(historyResp.data)) {
          // 按 6072e9be6 恢复（LP-0098）：reloadThread 提交最新历史页时透传发起前 sliceAtStart 基线，
          // 确保读取在途期间收到的任务计划清空、Claude 正式回复、压缩小事件与原生顺序更新不被迟到 HTTP 快照覆盖或复活旧预览。
          this.commitLiveTailHistory(threadId, historyResp, false, {
            sliceAtStart: historyReadSliceAtStart,
            wasDetached: historyReadSliceAtStart?.windowMode === "detached",
            detachedEpoch: historyReadSliceAtStart?.detachedTouchEpoch ?? historyReadSliceAtStart?.touchEpoch ?? null,
            detachedRev: historyReadSliceAtStart?.detachedTouchRevision ?? historyReadSliceAtStart?.touchRevision ?? 0,
            editCutRevAtStart,
          });
          gapResyncHistoryCommitted = true;
        } else {
          this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
        }
        // 阶段 2-3：在历史与会话元数据同步落位后的同一批处理内立即解除 loadingThreadId 与主次揭示门控，把历史返回时的连续 2 次整页重算合并为 1 次。
        opts.onSettled?.();
        const sliceAfter = this.deps.liveStore.getState().byThreadId[threadId];
        // 按 6072e9be6 恢复（LP-0292）：旧位置 assets/harness/features/conversation/history.js:969-976
        // 消费冷切读取登记的 pendingOpenReadVersion 并按原契约补交 opened: true 已读；同时处理待消费的 pendingPassiveReadThreadId。
        if (!opts.recoveryCurrent && this.paneIdentity.paneKind === "main" && pendingOpenReadVersion === bindingEpochAtStart) {
          setPendingOpenReadVersion(null);
          if (pendingPassiveReadThreadId === threadId) setPendingPassiveReadThreadId(null);
          if (latest.hasUnreadTurn === true && !isThreadSliceActive(sliceAfter)) {
            void this.reportThreadRead(threadId, { opened: true });
          }
        } else if (
          !opts.recoveryCurrent &&
          this.paneIdentity.paneKind === "main" &&
          pendingPassiveReadThreadId === threadId &&
          (typeof document === "undefined" || document.hidden !== true)
        ) {
          setPendingPassiveReadThreadId(null);
          if (!isThreadSliceActive(sliceAfter)) void this.reportThreadRead(threadId);
        } else if (
          !opts.recoveryCurrent &&
          latest.hasUnreadTurn === true &&
          !(Array.isArray(latest.requests) && latest.requests.length > 0) &&
          !isThreadSliceActive(sliceAfter) &&
          (typeof document === "undefined" || document.hidden !== true) &&
          (this.isPaneVisibleFn ? this.isPaneVisibleFn() : true) &&
          this.isFollowingMessagesFor(sliceAfter) !== false &&
          sliceAfter?.transcriptChecking !== true &&
          !sliceAfter?.historyError
        ) {
          void this.reportThreadRead(threadId);
        }
        return { ok: true, ...(skippedHistory ? { skippedHistory: true } : {}) };
      } catch (error) {
        if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId)) return { ok: false, stale: true };
        if (error instanceof Error && error.message === "会话返回内容与当前会话不一致") {
          const curSlice = this.deps.liveStore.getState().byThreadId[threadId];
          if (fetchHistory && (curSlice?.turns?.length ?? 0) === 0) {
            this.recordHistoryReadFailure(threadId, error);
          } else {
            this.deps.liveStore.getState().setTranscriptChecking(threadId, false);
          }
        }
        throw error;
      } finally {
        // 阶段 1 返工建议 1：因缺字发起的读历史若失败或未提交历史，放回缺字标记，确保冷却后可再次重试补齐。
        if (
          hadPendingDeltaGapResync &&
          !gapResyncHistoryCommitted &&
          !this.disposed &&
          !this.sidebarStore.getState().isThreadDeleted(threadId) &&
          this.paneIdentity.threadId === threadId &&
          this.lifecycleState.availability !== "missing"
        ) {
          this.pendingDeltaGapResyncThreads.add(threadId);
        }
      }
    });
  };

  private recordHistoryReadFailure(threadId: string, error: unknown): void {
    // 按 6072e9be6 恢复（LP-0566）：普通 500/网络失败同样写入 liveStore.historyError 并清除 transcriptChecking，
    // 避免冷启动 swallow() 等调用方吞错后退回「此会话暂无消息。」且缺失重试入口。
    const syncing = isSessionStoreSyncingError(error);
    const errMessage = syncing ? sessionStoreSyncingMessage(error) : error instanceof Error && error.message ? error.message : "加载会话失败";
    const errCode = syncing ? SESSION_STORE_SYNCING_ERROR_CODE : "";
    this.deps.liveStore.getState().ingestTurnsPatch(threadId, {
      mode: "upsert",
      turns: [],
      historyError: errMessage,
      historyErrorCode: errCode,
      transcriptChecking: false,
      updatedAt: this.deps.now(),
    });
  }

  // 按 6072e9be6 恢复（LP-0088）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:484-580 & session-reader.js:1884-2026
  // 统一处理 /api/read/thread 与 /api/read/history 失败：
  // 1. 持久侧边 503 thread not loaded 仅标 notLoaded（不误判过期、不清空正文）；
  // 2. PC 侧边面板临时侧边 404/410 经 isMissingThreadErrorForSession 进 SIDE_EXPIRED（置 sideThreadExpired/readOnly、释放租约、保留正文）；
  // 3. 主面板（含手机整页侧边）走 clearMissingThreadSelection 并同步过期态。
  private handleThreadReadError = async (
    error: unknown,
    threadId: string,
  ): Promise<{ readonly ok: false; readonly expired?: true; readonly notLoaded?: true } | null> => {
    const readScope = privateInputScope(coreSession) ?? this.scope();
    if (error && typeof error === "object") {
      const rec = error as Record<string, unknown>;
      if (typeof rec.readThreadId !== "string") rec.readThreadId = threadId;
      if (typeof rec.readThreadScope !== "string" && readScope) rec.readThreadScope = readScope;
      if (rec.code === undefined && typeof rec.status === "number") rec.code = rec.status;
    }
    const errRec = error && typeof error === "object" ? (error as { readonly code?: unknown; readonly status?: unknown; readonly message?: unknown }) : null;
    const code = Number(errRec?.code ?? errRec?.status);
    const message = typeof errRec?.message === "string" ? errRec.message : "";
    const slice = this.deps.liveStore.getState().byThreadId[threadId];
    const currentThread = slice?.thread ?? null;
    const relatedView = relatedViewForThread(threadId);
    const isSideThread = this.paneIdentity.paneKind === "side" || currentThread?.viewKind === "side" || relatedView?.kind === "side";
    const isPersistentSide = isSideThread && (currentThread?.ephemeral === false || relatedView?.ephemeral === false);
    const matchesNotLoadedId = code === 503 && [...message.matchAll(/thread not loaded:\s*["']?([A-Za-z0-9_-]+)/gi)].some(match => match[1] === threadId);

    if (isPersistentSide && matchesNotLoadedId) {
      this.dispatchLifecycle({ type: "SIDE_IDLE_RELEASED", mode: "side", threadEphemeral: false }, { threadId, ephemeral: false });
      return { ok: false, notLoaded: true };
    }

    if (this.paneIdentity.paneKind === "side") {
      if (isMissingThreadErrorForSession(error, threadId, "side", currentThread, readScope)) {
        const knownEphemeral = typeof currentThread?.ephemeral === "boolean" ? currentThread.ephemeral : this.lifecycleState.ephemeral;
        const ephemeral = isEphemeralSideSession(knownEphemeral, currentThread?.ephemeral, relatedView?.ephemeral);
        const turnsCount = slice?.turns?.length ?? 0;
        // 未加载过正文的 404 unknown thread / no rollout 走 missing 占位（支持点击“重新检查”）；
        // 其余临时侧边缺失证据（410 / side_thread_expired / 503 / 中文404 / 已有正文）统一进 SIDE_EXPIRED 保留正文与草稿。（LP-0085 按 6072e9be6 恢复：旧位置 assets/harness/features/conversation/session-reader.js:1148-1168）
        const isUnknownNeverLoaded =
          code === 404 && turnsCount === 0 && /(?:unknown thread:|no rollout found for thread id |session not found|trajectory not found)/i.test(message);
        if (ephemeral && !isUnknownNeverLoaded) {
          this.dispatchLifecycle(
            {
              type: "SIDE_EXPIRED",
              mode: "side",
              threadEphemeral: currentThread?.ephemeral ?? true,
              hasTurns: turnsCount > 0,
              message,
            },
            { threadId, ephemeral: true },
          );
          return { ok: false, expired: true };
        }
        this.dispatchLifecycle({ type: "THREAD_MISSING", message }, { threadId, ephemeral });
      }
      return null;
    }

    if (this.paneIdentity.paneKind === "main" && isMissingThreadError(error, threadId)) {
      // 按 6072e9be6 恢复（LP-0013 / LP-0088）：缺失会话按持久侧边/临时侧边/只读子智能体/普通主会话四分支分流收敛。
      await clearMissingThreadSelection(threadId);
    }
    return null;
  };

  // 按 6072e9be6 恢复（LP-0088）：提供独立历史续读入口，允许已过期临时侧边在不请求 /api/read/thread 的前提下续读已落盘新历史，
  // 并在持久侧边遇 503 thread not loaded 时按可恢复 notLoaded 处理而不误判过期。
  loadHistory = async (rawThreadId?: string | null, opts: { readonly signal?: AbortSignal } = {}) => {
    const threadId = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    if (!threadId) return { ok: false, stale: true };
    if (threadId === this.paneIdentity.threadId) {
      this.syncSessionLease(threadId);
    }
    this.pendingRenderDirtyThreads.delete(threadId);
    const pendingRevertTimer = this.pendingRevertReloadTimers.get(threadId);
    if (pendingRevertTimer !== undefined) {
      this.clearTimerFn(pendingRevertTimer);
      this.pendingRevertReloadTimers.delete(threadId);
    }
    return this.withExclusiveRead("history-latest", threadId, opts.signal, async ({ signal, isStale }) => {
      try {
        const sliceAtStart = this.deps.liveStore.getState().byThreadId[threadId];
        const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", this.latestHistoryBody(threadId), { signal });
        if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId)) return { ok: false, stale: true };
        if (resp && Array.isArray(resp.data)) {
          this.commitLiveTailHistory(threadId, resp, false, {
            sliceAtStart,
            wasDetached: sliceAtStart?.windowMode === "detached",
            detachedEpoch: sliceAtStart?.detachedTouchEpoch ?? sliceAtStart?.touchEpoch ?? null,
            detachedRev: sliceAtStart?.detachedTouchRevision ?? sliceAtStart?.touchRevision ?? 0,
          });
        }
        return { ok: true };
      } catch (error) {
        if (isStale() || this.sidebarStore.getState().isThreadDeleted(threadId)) return { ok: false, stale: true };
        if (isSessionStoreSyncingError(error)) {
          const syncMessage = sessionStoreSyncingMessage(error);
          this.deps.liveStore.getState().ingestTurnsPatch(threadId, {
            mode: "upsert",
            turns: [],
            historyError: syncMessage,
            historyErrorCode: SESSION_STORE_SYNCING_ERROR_CODE,
            updatedAt: this.deps.now(),
          });
          return { ok: false, reason: "session_store_syncing" as const, errorCode: SESSION_STORE_SYNCING_ERROR_CODE, message: syncMessage, retryable: true };
        }
        const handled = await this.handleThreadReadError(error, threadId);
        if (handled) return handled;
        throw error;
      }
    });
  };

  loadOlderHistory = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}) => {
    const id = threadId.trim();
    const currentSlice = this.deps.liveStore.getState().byThreadId[id];
    // 按 6072e9be6 恢复（LP-0300）：transcriptChecking 校验补拉期间锁定历史分页，防止跨页断层与过期游标覆盖。
    if (!id || currentSlice?.transcriptChecking === true) return { ok: false, loadedCount: 0, hasOlder: Boolean(currentSlice?.olderCursor) };
    const cursor = currentSlice?.olderCursor;
    if (!cursor) return { ok: false, loadedCount: 0, hasOlder: false };
    const windowModeAtStart = currentSlice?.windowMode ?? "live_tail";
    const editCutRevAtStart = getEditCutRevision();
    return this.withExclusiveRead("history-older", id, opts.signal, async ({ signal, isStale }) => {
      const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", { threadId: id, cursor }, { signal });
      this.flushPendingDeltasBeforeHistoryCommit(id);
      const live = this.deps.liveStore.getState();
      const sliceNow = live.byThreadId[id];
      if (isStale() || !sliceNow || sliceNow.windowMode !== windowModeAtStart || sliceNow.transcriptChecking === true) {
        return { ok: false, loadedCount: 0, hasOlder: Boolean(sliceNow?.olderCursor ?? cursor) };
      }
      void editCutRevAtStart;
      const rawOlderTurns = Array.isArray(resp?.data) ? [...resp.data].reverse() : [];
      const olderTurns = rawOlderTurns.filter(turn => !isTurnEvictedByEdit(id, turn));
      const olderCursor = resp?.nextCursor ?? null;
      const { turns: hydratedOlder } = applyHydratedBlobsToTurns(olderTurns, this.getThreadHydratedBlobMap(id));
      if (hydratedOlder.length > 0) {
        this.deps.receiptStore.getState().acknowledgeNativeTurns(this.getOwnerKey(id), hydratedOlder, {
          threadId: id,
          knownTurnIds: sliceNow.order,
          hasOlder: Boolean(olderCursor),
        });
      }
      const turns = mergeUniqueTurns(hydratedOlder, sliceNow.turns);
      const patch = { mode: "replace" as const, turns, olderCursor, hasOlder: Boolean(olderCursor), totalTurns: resp?.totalTurns, updatedAt: this.deps.now() };
      live.ingestTurnsPatch(id, patch);
      this.advanceMediaReadVersion(id);
      this.scheduleDeferredFileChangeHydration(id, hydratedOlder);
      return { ok: true, loadedCount: olderTurns.length, hasOlder: Boolean(olderCursor) };
    });
  };

  loadOlderTurnItems = async (threadId: string, turnId: string, itemCursor: string, meta: Record<string, unknown> = {}) => {
    const id = threadId.trim();
    if (!id || !turnId || !itemCursor) return { ok: false };
    if (this.deps.liveStore.getState().byThreadId[id]?.transcriptChecking === true) return { ok: false };
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", { threadId: id, turnId, itemCursor, ...meta });
    if (this.isStaleRead(id, epoch, authEpoch)) return { ok: false };
    if (resp?.scope !== "items" || resp.turnId !== turnId || !Array.isArray(resp.data)) throw new Error("会话消息分页归属无效");
    this.flushPendingDeltasBeforeHistoryCommit(id);
    const live = this.deps.liveStore.getState();
    const slice = live.byThreadId[id];
    const existing = slice?.turns.find(t => t.id === turnId);
    // 阶段 3.1 返工（R2）：codex/reads.rs 在 scope="items" 时返回的 resp.data 是 ThreadTurnItem[] 而非 Turn[]，
    // 按 protocol/conversation/history.ts 对齐：保留未覆盖前置 remoteHistoryContext、剥离已覆盖项上下文标记、
    // 本页条目插至断层锚点前并同步更新分页游标与 transcriptEvents。
    const rawPageItems = resp.data as unknown as readonly ThreadTurnItem[];
    const existingItems = existing?.items ?? [];
    const existingContextItems: ThreadTurnItem[] = [];
    const existingContextById = new Map<string, ThreadTurnItem>();
    const existingRegularItems: ThreadTurnItem[] = [];
    for (const item of existingItems) {
      if ((item as Record<string, unknown>)?.remoteHistoryContext === true) {
        existingContextItems.push(item);
        if (item.id) existingContextById.set(item.id, item);
      } else {
        existingRegularItems.push(item);
      }
    }
    const pageContextItems: ThreadTurnItem[] = [];
    const pageRegularItems: ThreadTurnItem[] = [];
    const coveredContextIds = new Set<string>();
    const pageRegularIds = new Set<string>();
    for (const rawItem of rawPageItems) {
      if (!rawItem || typeof rawItem !== "object") continue;
      if ((rawItem as Record<string, unknown>).remoteHistoryContext === true) {
        pageContextItems.push(rawItem);
        continue;
      }
      const prevCtx = rawItem.id ? existingContextById.get(rawItem.id) : undefined;
      let normalized: ThreadTurnItem = rawItem;
      if (prevCtx) {
        coveredContextIds.add(rawItem.id);
        const merged = mergeItemProjection(prevCtx, rawItem) as Record<string, unknown>;
        delete merged.remoteHistoryContext;
        normalized = merged as unknown as ThreadTurnItem;
      }
      if (normalized.id) pageRegularIds.add(normalized.id);
      pageRegularItems.push(normalized);
    }
    const preservedContext: ThreadTurnItem[] = [];
    const preservedContextIds = new Set<string>();
    for (const ctxItem of [...existingContextItems, ...pageContextItems]) {
      if (ctxItem.id && (coveredContextIds.has(ctxItem.id) || pageRegularIds.has(ctxItem.id) || preservedContextIds.has(ctxItem.id))) {
        continue;
      }
      if (ctxItem.id) preservedContextIds.add(ctxItem.id);
      preservedContext.push(ctxItem);
    }
    const existingById = new Map<string, ThreadTurnItem>();
    for (const item of existingRegularItems) {
      if (item.id) existingById.set(item.id, item);
    }
    const mergedPageRegular = pageRegularItems.map(item =>
      item.id && existingById.has(item.id) ? (mergeItemProjection(existingById.get(item.id), item) as ThreadTurnItem) : item,
    );
    const anchorId =
      (existing && typeof (existing as Record<string, unknown>).itemsCursorAnchor === "string"
        ? ((existing as Record<string, unknown>).itemsCursorAnchor as string)
        : null) ||
      existingRegularItems.find(
        item => (item as Record<string, unknown>).remoteCompactionInput !== true && (item as Record<string, unknown>).remoteHistoryContext !== true,
      )?.id ||
      null;
    const remainingRegular = existingRegularItems.filter(item => !item.id || (!pageRegularIds.has(item.id) && !preservedContextIds.has(item.id)));
    const anchorIndex = anchorId ? remainingRegular.findIndex(item => item.id === anchorId) : -1;
    const insertion = anchorIndex >= 0 ? anchorIndex : 0;
    const items = [...preservedContext, ...remainingRegular.slice(0, insertion), ...mergedPageRegular, ...remainingRegular.slice(insertion)];
    const itemsComplete = Boolean(resp.itemsComplete);
    const firstPageAnchor =
      mergedPageRegular.find(item => (item as Record<string, unknown>).remoteCompactionInput !== true)?.id ??
      (existing && typeof (existing as Record<string, unknown>).itemsCursorAnchor === "string"
        ? ((existing as Record<string, unknown>).itemsCursorAnchor as string)
        : null);
    const updatedTurn: ThreadTurnRecord = {
      ...(existing ?? ({ id: turnId, items: [] } as ThreadTurnRecord)),
      id: turnId,
      items,
      itemsComplete,
      itemsNextCursor: itemsComplete ? null : (resp.itemsNextCursor ?? null),
      itemsPageComplete: resp.itemsPageComplete ?? true,
      itemsView: itemsComplete ? "full" : "summary",
      itemsCursorAnchor: firstPageAnchor,
    } as ThreadTurnRecord;
    const { turns: mergedTurnList } = applyHydratedBlobsToTurns([updatedTurn], this.getThreadHydratedBlobMap(id));
    let mergedTranscriptEvents: readonly Readonly<Record<string, unknown>>[] | undefined;
    if (Array.isArray(resp.transcriptEvents) && resp.transcriptEvents.length > 0) {
      const currentEvents = slice?.transcriptEvents ?? [];
      const seen = new Set(currentEvents.map(ev => JSON.stringify(ev)));
      const combined = [...currentEvents];
      for (const ev of resp.transcriptEvents) {
        const sig = JSON.stringify(ev);
        if (!seen.has(sig)) {
          seen.add(sig);
          combined.push(ev);
        }
      }
      mergedTranscriptEvents = combined;
    }
    live.ingestTurnsPatch(id, {
      mode: "upsert",
      turns: mergedTurnList,
      ...(mergedTranscriptEvents ? { transcriptEvents: mergedTranscriptEvents } : {}),
      updatedAt: this.deps.now(),
    });
    this.scheduleDeferredFileChangeHydration(id, mergedTurnList);
    return { ok: true };
  };

  readTurnIndex = async (threadId: string, signal?: AbortSignal): Promise<TurnIndexResponse> => {
    const id = threadId.trim();
    if (!id) throw createLocalApiError("会话 ID 无效", 400);
    return this.deps.callJson<TurnIndexResponse>("/api/read/turnIndex", { threadId: id }, { signal });
  };

  jumpToTurn = async (
    threadId: string,
    params: { readonly turnId?: string; readonly turnSeq?: number; readonly before?: number; readonly after?: number; readonly signal?: AbortSignal },
  ) => {
    const id = threadId.trim();
    if (!id || (params.turnId === undefined && params.turnSeq === undefined)) throw createLocalApiError("turnsAround 必须提供 turnSeq 或 turnId", 400);
    const turnId = typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : undefined;
    const turnSeq = nonNegativeInt(params.turnSeq);
    if (!turnId && turnSeq === null) throw createLocalApiError("turnsAround 必须提供 turnSeq 或 turnId", 400);
    if (params.signal?.aborted) {
      return { ok: false, reason: "aborted" as const, mode: "live_tail" as const, anchorTurnId: null, turnsCount: 0 };
    }

    // 按 6072e9be6 恢复（LP-0579）：旧位置 assets/harness/features/conversation/session-reader.js:2626-2648
    // 1. 本地命中快路径（优先精确 turnId，其次显式携带 turnSeq 的本地轮次），命中后中止旧跳转请求且不发网络请求。
    const liveAtStart = this.deps.liveStore.getState();
    const existingTurns = liveAtStart.byThreadId[id]?.turns ?? [];
    let localTurn = turnId ? (existingTurns.find(entry => entry.id === turnId) ?? null) : null;
    if (!localTurn && turnSeq !== null) {
      localTurn = existingTurns.find(entry => Number.isInteger(entry.turnSeq) && entry.turnSeq === turnSeq) ?? null;
    }
    if (localTurn) {
      this.activeReads.get("jump")?.abort(new DOMException("本地跳定位取代旧请求", "AbortError"));
      return {
        ok: true,
        mode: "local" as const,
        turnId: localTurn.id,
        anchorTurnId: localTurn.id,
        ...(Number.isInteger(localTurn.turnSeq) ? { turnSeq: localTurn.turnSeq as number } : {}),
        turnsCount: existingTurns.length,
      };
    }

    const before = nonNegativeInt(params.before);
    const after = nonNegativeInt(params.after);
    const body = compactFields({ threadId: id, turnId, turnSeq, before, after });
    // 发起远端 turnsAround 切窗前同步中止在途的顶部旧页补载，防止迟到旧页覆盖新切入的 DETACHED 窗口。
    this.activeReads.get("history-older")?.abort(new DOMException("远端跳定位取代顶部历史分页", "AbortError"));
    return this.withExclusiveRead("jump", id, params.signal, async ({ signal, isStale }) => {
      const sliceAtJumpStart = this.deps.liveStore.getState().byThreadId[id];
      const wasDetachedBeforeJump = sliceAtJumpStart?.windowMode === "detached";
      const detachedEpochBeforeJump = sliceAtJumpStart?.detachedTouchEpoch ?? sliceAtJumpStart?.touchEpoch ?? null;
      const detachedRevBeforeJump = sliceAtJumpStart?.detachedTouchRevision ?? sliceAtJumpStart?.touchRevision ?? 0;
      let resp: TurnsAroundResponse;
      try {
        resp = await this.deps.callJson<TurnsAroundResponse>("/api/read/turnsAround", body, { signal });
      } catch (error) {
        if (params.signal?.aborted || signal.aborted) {
          return { ok: false, reason: "aborted" as const, mode: "live_tail" as const, anchorTurnId: null, turnsCount: 0 };
        }
        if (isStale()) return { ok: false, reason: "aborted_or_stale" as const, mode: "live_tail" as const, anchorTurnId: null, turnsCount: 0 };
        // 按 6072e9be6 恢复（LP-0091）：旧位置 assets/harness/features/conversation/session-reader.js:2809-2818
        if (isSessionStoreSyncingError(error)) {
          return {
            ok: false,
            reason: "session_store_syncing" as const,
            errorCode: SESSION_STORE_SYNCING_ERROR_CODE,
            message: sessionStoreSyncingMessage(error),
            retryable: true,
            mode: "live_tail" as const,
            anchorTurnId: null,
            turnsCount: 0,
            error,
          };
        }
        throw error;
      }
      if (isStale()) return { ok: false, reason: "aborted_or_stale" as const, mode: "live_tail" as const, anchorTurnId: null, turnsCount: 0 };
      const u = unpackTurnsAround(resp);
      const currentMode = this.deps.liveStore.getState().byThreadId[id]?.windowMode ?? "live_tail";
      // 按 6072e9be6 恢复（LP-0579）：旧位置 assets/harness/features/conversation/session-reader.js:2692-2706
      // 严禁对空窗或未命中目标轮次的响应覆写当前现场。
      if (!u.turns.length) {
        return { ok: false, reason: "not_found_or_unavailable" as const, mode: currentMode, anchorTurnId: null, turnsCount: 0 };
      }
      const matchedById = turnId ? (u.turns.find(t => t.id === turnId) ?? null) : null;
      const matchedBySeq =
        turnSeq !== null && u.anchorTurnSeq === turnSeq ? (u.turns.find(t => Number.isInteger(t.turnSeq) && t.turnSeq === turnSeq) ?? null) : null;
      const matchedTurn = matchedById ?? matchedBySeq;
      if (!matchedTurn) {
        return { ok: false, reason: "not_found_or_unavailable" as const, mode: currentMode, anchorTurnId: null, turnsCount: 0 };
      }
      const resolvedTurnId = matchedTurn.id;
      const resolvedTurnSeq = Number.isInteger(matchedTurn.turnSeq) ? (matchedTurn.turnSeq as number) : u.anchorTurnSeq;

      // 按 6072e9be6 恢复（LP-0579）：旧位置 assets/harness/features/conversation/session-reader.js:2708-2785
      // 显式计算并同步 olderCursor 与边界元数据；Codex 不透明游标后端在 hasOlder=true 且缺 olderCursor 时必须退入 DETACHED 防污染。
      const explicitOlderCursor = typeof resp?.olderCursor === "string" && resp.olderCursor ? resp.olderCursor : null;
      const firstTurn = u.turns[0];
      const firstTurnSeq =
        firstTurn && typeof firstTurn.turnSeq === "number" && Number.isInteger(firstTurn.turnSeq) && firstTurn.turnSeq > 0 ? firstTurn.turnSeq : null;
      const isIndexedCursorBackend = Boolean(
        claudeThreadId(id) ||
          antigravityThreadId(id) ||
          id.startsWith("claude-") ||
          id.startsWith("antigravity-") ||
          this.paneIdentity.backend === "claude" ||
          this.paneIdentity.backend === "antigravity",
      );
      const alignedOlderCursor = !u.hasOlder ? null : explicitOlderCursor || (isIndexedCursorBackend && firstTurnSeq !== null ? String(firstTurnSeq) : null);
      const canEnterLiveTail = u.hasNewer === false && (!u.hasOlder || alignedOlderCursor !== null);
      const nextMode: "detached" | "live_tail" = canEnterLiveTail ? "live_tail" : "detached";
      const nextOlderCursor = canEnterLiveTail ? alignedOlderCursor : u.hasOlder ? explicitOlderCursor : null;

      this.flushPendingDeltasBeforeHistoryCommit(id);
      const live = this.deps.liveStore.getState();
      const sliceAfterJump = live.byThreadId[id];
      const meta = {
        olderCursor: nextOlderCursor,
        hasOlder: u.hasOlder,
        hasNewer: canEnterLiveTail ? false : u.hasNewer,
        totalTurns: u.totalTurns,
        updatedAt: this.deps.now(),
      };
      live.setWindowMode(id, { windowMode: nextMode, anchorTurnId: resolvedTurnId, anchorTurnSeq: resolvedTurnSeq, ...meta });
      // 用户要求（UI-046 / 阶段 3.8-4）：jumpToTurn 切回 live_tail 时补传会话分页上下文，避免三端历史已接替引导沉底。
      const rawTurns =
        nextMode === "live_tail"
          ? this.deps.receiptStore.getState().reconcileOwnerTurns(this.getOwnerKey(id), u.turns, {
              threadId: id,
              knownTurnIds: sliceAfterJump?.order ?? null,
              hasOlder: u.hasOlder === true,
            }).turns
          : u.turns;
      let mergedLiveTailTurns = rawTurns;
      // 按 6072e9be6 恢复（LP-0307）：jumpToTurn(hasNewer=false) 切回 live_tail 时仅对通过同谱系水位探针与断层护栏的未落盘尾轮追加。
      if (nextMode === "live_tail" && sliceAfterJump && sliceAfterJump.turns.length > 0) {
        const afterStartProbe = createSliceTouchProbe(sliceAfterJump, sliceAtJumpStart?.touchEpoch ?? null, sliceAtJumpStart?.touchRevision ?? 0);
        const sinceDetachedProbe = wasDetachedBeforeJump ? createSliceTouchProbe(sliceAfterJump, detachedEpochBeforeJump, detachedRevBeforeJump) : null;
        const windowIds = new Set(rawTurns.map(t => t.id));
        let lastSharedIdx = -1;
        for (let i = 0; i < sliceAfterJump.turns.length; i += 1) {
          if (windowIds.has(sliceAfterJump.turns[i]!.id)) lastSharedIdx = i;
        }
        const maxWindowTurnSeq = computeMaxWindowTurnSeq(rawTurns);
        const tailExtras: ThreadTurnRecord[] = [];
        for (let idx = 0; idx < sliceAfterJump.turns.length; idx += 1) {
          const liveTurn = sliceAfterJump.turns[idx]!;
          if (!liveTurn?.id || windowIds.has(liveTurn.id)) continue;
          const touchedAfterStart = afterStartProbe.isTurnTouchedAfter(liveTurn.id);
          const touchedSinceDetached = sinceDetachedProbe?.isTurnTouchedAfter(liveTurn.id) ?? false;
          if (
            (liveTurn.status === "inProgress" || touchedAfterStart || (wasDetachedBeforeJump && touchedSinceDetached)) &&
            canIncludeUnpersistedTailTurn({
              turnId: liveTurn.id,
              turn: liveTurn,
              idx,
              lastSharedIdx,
              authoritativeTurnIds: null,
              maxWindowTurnSeq,
              liveStoreSyncState: sliceAfterJump.syncState,
              touchedAfterStart,
              touchedSinceDetached,
              wasDetached: wasDetachedBeforeJump,
            })
          ) {
            tailExtras.push(liveTurn);
          }
        }
        if (tailExtras.length > 0) mergedLiveTailTurns = [...rawTurns, ...tailExtras];
      }
      const { turns } = applyHydratedBlobsToTurns(mergedLiveTailTurns, this.getThreadHydratedBlobMap(id));
      live.ingestTurnsPatch(id, { mode: "replace", turns, ...meta });
      this.scheduleDeferredFileChangeHydration(id, turns);
      return {
        ok: true,
        mode: nextMode,
        turnId: resolvedTurnId,
        turnSeq: resolvedTurnSeq,
        anchorTurnId: resolvedTurnId,
        hasOlder: u.hasOlder,
        hasNewer: meta.hasNewer,
        totalTurns: u.totalTurns,
        turnsCount: turns.length,
      };
    });
  };

  returnToLiveTail = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}): Promise<{ readonly ok: boolean }> => {
    const id = threadId.trim();
    if (!id) return { ok: false };
    return this.withExclusiveRead("return-tail", id, opts.signal, async ({ signal, isStale }) => {
      // 按 6072e9be6 恢复（LP-0307）：挂起前记录同谱系 touchEpoch/touchRevision 与 DETACHED 锚定水位，防止兄弟面板常规对象替换引发假阳性覆写。
      const sliceAtStart = this.deps.liveStore.getState().byThreadId[id];
      const wasDetached = sliceAtStart?.windowMode === "detached";
      const detachedEpoch = sliceAtStart?.detachedTouchEpoch ?? sliceAtStart?.touchEpoch ?? null;
      const detachedRev = sliceAtStart?.detachedTouchRevision ?? sliceAtStart?.touchRevision ?? 0;
      const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", this.latestHistoryBody(id), { signal });
      if (isStale() || !Array.isArray(resp?.data)) return { ok: false };
      // 仅在服务端有效尾页返回后原子切回 live_tail，防止失败时丢失当前 DETACHED 历史阅读窗口
      this.commitLiveTailHistory(id, resp, true, { sliceAtStart, wasDetached, detachedEpoch, detachedRev });
      if (this.deps.liveStore.getState().byThreadId[id]?.thread?.hasUnreadTurn === true) void this.reportThreadRead(id);
      return { ok: true };
    });
  };

  // 按 6072e9be6 恢复（LP-0636）：旧位置 assets/harness/features/conversation/conversation-pane.js:1386-1400；
  // 供虚拟滚动卸载重挂的工具卡按当前 bindingEpoch 与 authEpoch 查询在途补水 Promise，自动恢复禁用态并防止重复请求。
  getPendingHydration = (threadId: string | null | undefined, blobIds: string | readonly string[]): Promise<HydrateToolOutputResult> | null => {
    if (this.disposed) return null;
    const id = typeof threadId === "string" && threadId.trim() ? threadId.trim() : this.paneIdentity.threadId;
    if (!id) return null;
    const expectedEpoch = this.paneIdentity.bindingEpoch;
    const expectedAuthEpoch = this.deps.receiptStore.getState().authEpoch;
    const list = Array.isArray(blobIds) ? blobIds : typeof blobIds === "string" && blobIds ? [blobIds] : [];
    for (const rawId of list) {
      const blobId = typeof rawId === "string" ? rawId.trim() : "";
      if (!blobId) continue;
      const entry = this.inFlightHydrates.get(`${id}\0${blobId}`);
      if (entry && entry.bindingEpoch === expectedEpoch && entry.authEpoch === expectedAuthEpoch) {
        return entry.promise;
      }
    }
    return null;
  };

  // 按 6072e9be6 恢复（LP-0553 / LP-0636）：旧位置 assets/harness/features/conversation/conversation-pane.js:1402-1528；
  // 支持单/多 blob 批量补水（normalizeHydrateRequests）、任务级 + 单 blob 级并发去重、isSidePanel 透传、过期/切会话静默 stale，
  // 以及 DETACHED 冻结版本面 vs LIVE_TAIL 推进 touchTurns/touchItems 隔离。
  hydrateToolOutput = async (threadId: string, input: HydrateToolOutputInput): Promise<HydrateToolOutputResult> => {
    if (this.disposed) return { hydrated: false, stale: true };
    const id = threadId.trim();
    const sliceAtStart = id ? this.deps.liveStore.getState().byThreadId[id] : undefined;
    const normalizedEntries = normalizeHydrateRequests(input);
    const uniqueBlobIds = collectHydrateBlobIdsForInput(sliceAtStart?.turns, input, normalizedEntries);
    if (!id || uniqueBlobIds.length === 0) throw createLocalApiError("缺少可加载的输出标识", 400);
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const taskKeys = uniqueBlobIds.map(blobId => `${id}\0${blobId}`);
    // 虚拟滚动卸载重挂载或并发重复点击同一 (threadId, blobId) 时直接复用在途补水任务，杜绝重复 /api/read/hydrateOutput 请求。（LP-0553 按 6072e9be6 恢复）
    const firstExisting = this.inFlightHydrates.get(taskKeys[0]!);
    if (
      firstExisting &&
      firstExisting.bindingEpoch === epoch &&
      firstExisting.authEpoch === authEpoch &&
      taskKeys.every(key => this.inFlightHydrates.get(key) === firstExisting)
    ) {
      return firstExisting.promise;
    }
    const isSidePanel = this.paneKind !== "main";
    const task = (async (): Promise<HydrateToolOutputResult> => {
      const contentByBlobId = new Map<string, string>();
      try {
        await Promise.all(
          uniqueBlobIds.map(async blobId => {
            const blobKey = `${id}\0${blobId}`;
            let reqPromise = this.inFlightBlobPromises.get(blobKey);
            if (!reqPromise) {
              reqPromise = (async () => {
                const resp = await this.deps
                  .callJson<{ readonly content?: string }>("/api/read/hydrateOutput", { threadId: id, blobId }, { isSidePanel })
                  .catch(error => {
                    // 按 6072e9be6 恢复（LP-0091）：旧位置 assets/harness/features/messages/tool-output.js & conversation-pane.test.mjs:2685
                    // 503 sessionStoreSyncing 透传服务端中文消息与错误码，同时由 finally 释放单飞锁以允许立即重试。
                    if (isSessionStoreSyncingError(error)) {
                      const syncErr = Object.assign(new Error(sessionStoreSyncingMessage(error)), {
                        status: 503,
                        errorCode: SESSION_STORE_SYNCING_ERROR_CODE,
                        code: SESSION_STORE_SYNCING_ERROR_CODE,
                        retryable: true,
                      });
                      throw syncErr;
                    }
                    throw error;
                  });
                if (typeof resp?.content !== "string") throw new Error("服务端未返回有效的完整输出内容");
                return resp.content;
              })();
              this.inFlightBlobPromises.set(blobKey, reqPromise);
              reqPromise
                .finally(() => {
                  if (this.inFlightBlobPromises.get(blobKey) === reqPromise) {
                    this.inFlightBlobPromises.delete(blobKey);
                  }
                })
                .catch(() => {});
            }
            const content = await reqPromise;
            contentByBlobId.set(blobId, content);
          }),
        );
      } catch (error) {
        if (this.isStaleRead(id, epoch, authEpoch)) return { hydrated: false, stale: true };
        throw error;
      }
      if (this.isStaleRead(id, epoch, authEpoch)) return { hydrated: false, stale: true };
      const slice = this.deps.liveStore.getState().byThreadId[id];
      if (!slice) return { hydrated: false, stale: true };
      for (const [blobId, content] of contentByBlobId.entries()) {
        this.setHydratedBlob(`${id}\0${blobId}`, content);
      }
      const primaryContent = contentByBlobId.get(uniqueBlobIds[0]!) ?? "";
      const isDetached = slice.windowMode === "detached";
      const orderedTurns = input.turnId ? [...slice.turns.filter(t => t.id === input.turnId), ...slice.turns.filter(t => t.id !== input.turnId)] : slice.turns;
      for (const turn of orderedTurns) {
        const applied = applyHydratedBlobsMap(turn, input, normalizedEntries, contentByBlobId);
        if (!applied) continue;
        // ARCH-004 Phase 4：DETACHED 期间仅就地补水当前分离窗口视图，保持版本面冻结且不推进 touchRevision/touchedTurns，
        // 防止并发 returnToLiveTail 误过滤蒸发正常轮次；LIVE_TAIL 则正常推进版本面。（LP-0553 按 6072e9be6 恢复）
        this.deps.liveStore.getState().ingestTurnsPatch(id, {
          mode: "upsert",
          turns: [applied.turn],
          ...(isDetached ? {} : { touchTurns: [applied.turn.id], touchItems: applied.touchedItemKeys }),
          updatedAt: this.deps.now(),
        });
        return { hydrated: true, content: primaryContent, turnId: applied.turn.id, itemId: input.itemId, hydratedBlobIds: uniqueBlobIds };
      }
      return { hydrated: false, content: primaryContent, hydratedBlobIds: uniqueBlobIds };
    })();
    const record: InFlightHydrateRecord = {
      promise: task,
      bindingEpoch: epoch,
      authEpoch,
      threadId: id,
      itemId: input.itemId,
      blobIds: uniqueBlobIds,
      isCurrent: () => !this.disposed && !this.isStaleRead(id, epoch, authEpoch),
    };
    for (const key of taskKeys) this.inFlightHydrates.set(key, record);
    activeHydrationTaskRegistry.add(record);
    try {
      return await task;
    } finally {
      activeHydrationTaskRegistry.delete(record);
      for (const key of taskKeys) {
        if (this.inFlightHydrates.get(key) === record) this.inFlightHydrates.delete(key);
      }
    }
  };

  private isFollowingMessagesFor(slice: ThreadLiveSlice | undefined, override?: boolean): boolean {
    if (typeof override === "boolean") return override;
    if (typeof slice?.savedView?.followMessages === "boolean") return slice.savedView.followMessages;
    return this.getFollowMessagesFn ? this.getFollowMessagesFn() : this.followMessagesState;
  }

  private hasUnreadState(threadId: string): boolean {
    // 取 liveStore 与侧栏未读状态的并集，防止 liveStore 滞后的 false 短路屏蔽侧栏仍存在的未读蓝点。
    if (this.deps.liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn === true) return true;
    const sidebar = this.deps.sessionStore.getState().sidebar as (SidebarState & { readonly unreadSideThreads?: readonly { readonly id?: string }[] }) | null;
    if (!sidebar) return false;
    if (Array.isArray(sidebar.unreadSideThreads) && sidebar.unreadSideThreads.some(item => item?.id === threadId)) return true;
    const matchUnread = (item: { readonly id?: string; readonly hasUnreadTurn?: boolean | null; readonly unread?: boolean } | null | undefined) =>
      item?.id === threadId && (item.hasUnreadTurn === true || item.unread === true);
    if ((sidebar.threads ?? []).some(matchUnread) || (sidebar.pinned ?? []).some(matchUnread)) return true;
    return (sidebar.projects ?? []).some(project => (project.threads ?? []).some(matchUnread));
  }

  // 按 6072e9be6 恢复（LP-0325 / LP-0026 / LP-0028 / LP-0638）：旧位置 assets/harness/features/messages/user-content.js:339-415 & features/session/capabilities.js:395-413
  // 用户要求显式进入会话后立即提交已读；opened 只由正文初始化完成的导航路径传入，绕过 followMessages，避免恢复旧阅读位置时点击会话仍残留蓝点。（LP-0638 按 6072e9be6 恢复）
  // 用户要求（OPT-017）：对当前打开会话手动标未读后留在当前页并保持蓝点，拦截 loadSidebar/reload/切回前台/回底等被动自动已读反冲；显式解除也必须等到前置校验与 markRead 成功后生效。（LP-0325 / LP-0638 按 6072e9be6 恢复）
  // 用户要求过期/闲置退订临时侧边阅读后可确认已读；三个操作入口共用此判断，设备只读授权和子代理仍禁止提交。（LP-0026 按 6072e9be6 恢复）
  // 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端统一保留 5 秒防重复刷新；5 秒到期时若该优先事项会话的已读刷新曾被抑制且仍未拿到服务端 recentPriorityClearableIds，自动后台补拉一次侧栏。（LP-0638 按 6072e9be6 恢复）
  reportThreadRead = async (threadId: string, opts: ReportReadOptions = {}): Promise<{ readonly reported: boolean; readonly suppressed: boolean }> => {
    const id = threadId.trim();
    if (!id) return { reported: false, suppressed: true };
    const slice = this.deps.liveStore.getState().byThreadId[id];
    const thread = slice?.thread;
    const mode = slice?.windowMode ?? "live_tail";
    // 按 6072e9be6 恢复（LP-0112 / LP-0638）：旧位置 assets/harness/features/messages/user-content.js:349-351 & windowed-transcript.test.mjs:2427
    // DETACHED 历史阅读窗口无条件拦截所有已读上报（含 opened: true 与 force: true），防止浏览旧历史误消最新未读红点。
    if (mode === "detached") {
      return { reported: false, suppressed: true };
    }
    const effectiveBackendOnline = opts.backendOnline ?? (this.isBackendOnlineFn ? this.isBackendOnlineFn(id) : undefined);
    if (effectiveBackendOnline === false) {
      return { reported: false, suppressed: true };
    }
    const deviceReadOnly = this.deps.sessionStore.getState().readOnly === true;
    const isSubagent = this.paneKind === "subagent" || thread?.viewKind === "subagent";
    const allowExpiredOrIdleSideMarkRead =
      !deviceReadOnly &&
      !isSubagent &&
      thread?.viewKind === "side" &&
      (thread.sideThreadExpired === true || (thread.ephemeral !== false && thread.sideIdleReleased === true));
    // 外部占用导致 readOnly=true 的当前主会话允许 markRead（manual-unread.test.mjs P0-1），设备只读授权与子代理仍禁止。
    const allowExternalOccupiedMarkRead = !deviceReadOnly && !isSubagent && thread?.externalWriter === true;
    const isReadOnly =
      allowExpiredOrIdleSideMarkRead || allowExternalOccupiedMarkRead
        ? false
        : deviceReadOnly || isSubagent || this.deps.transport.isReadOnly?.(id) === true || this.paneIdentity.capabilities.readOnly;
    const pageHidden = opts.pageHidden ?? (typeof document !== "undefined" && document.hidden === true);
    const readScope = this.unreadHoldScope();
    const isSidePane = this.paneKind === "side";
    // 按 6072e9be6 恢复（LP-0039 C2-0722）：旧位置 assets/harness/features/messages/user-content.js:355 & 08-reconnect-side-drafts.case.mjs:4585-4661
    // 隐藏面板（含主面板与侧边标签）即使携带 opened: true 也不标记已读，显示后沿用原确认流程提交已读并同步。
    const paneVisible = opts.paneVisible ?? (this.isPaneVisibleFn ? this.isPaneVisibleFn() : true);
    if (paneVisible === false) {
      return { reported: false, suppressed: true };
    }
    const sidebarState = this.sidebarStore.getState();
    const deletionDeviceId = this.deps.sessionStore.getState().deviceId || readScope || undefined;
    if (sidebarState.isThreadDeleted(id, deletionDeviceId) || sidebarState.isThreadDeletionLocked(id, deletionDeviceId)) {
      return { reported: false, suppressed: true };
    }
    const explicitClearHold = opts.clearManualUnreadHold === true;
    const explicitOpen = opts.opened === true || opts.force === true;
    const isHeldNow = () => !isSidePane && this.sidebarStore.getState().isManualUnreadHeld(id, readScope);
    const manuallyMarkedUnread = Boolean(opts.manuallyMarkedUnread) || (!explicitClearHold && isHeldNow());
    // 无论 opened 或 force（含 history.ts 映射），DETACHED、只读、页面隐藏与未显式解除的手动未读保护一律拦截。
    if (shouldSuppressReadReport({ windowMode: mode, isDetached: false, isReadOnly, pageHidden, manuallyMarkedUnread })) {
      return { reported: false, suppressed: true };
    }
    // 按 6072e9be6 恢复（LP-0038 C2-0632 / LP-0638）：旧位置 assets/harness/features/messages/user-content.js:370,374
    // 非显式打开时，若历史仍在校验/报错或阅读位置不在底部（followMessages=false），抑制被动已读；
    // 显式打开主会话（opened: true）绕过 followMessages 与 historyInitialized 立即提交已读。
    const effectiveFollowMessages = this.isFollowingMessagesFor(slice, opts.followMessages);
    if (!explicitOpen) {
      if (effectiveFollowMessages === false || slice?.transcriptChecking === true || Boolean(slice?.historyError)) {
        return { reported: false, suppressed: true };
      }
    }
    // 按 v0.1.3 基线还原（UIP-0304 / session-reader.ts:2228-2239）：仅在会话存在未读且非执行中时提交 /api/action/markRead，并以 inFlightMarkReads 并发去重，杜绝高频请求风暴。
    if (!opts.force && (!this.hasUnreadState(id) || isThreadSliceActive(slice))) {
      return { reported: false, suppressed: true };
    }
    const existing = this.inFlightMarkReads.get(id);
    if (existing) return existing;
    const isSideThread = isSidePane || thread?.viewKind === "side";
    const turnsCountAtStart = slice?.turns.length ?? 0;
    const lastTurnIdAtStart = turnsCountAtStart > 0 ? (slice?.turns[turnsCountAtStart - 1]?.id ?? null) : null;
    const deferredReloadCallback = opts.onDeferredSidebarReload ?? this.onDeferredSidebarReloadFn ?? null;
    let deferredReloadFired = false;
    const triggerDeferredReloadOnce = deferredReloadCallback
      ? () => {
          if (deferredReloadFired) return;
          deferredReloadFired = true;
          deferredReloadCallback();
        }
      : undefined;
    const isCurrentScope = () => !this.disposed && this.unreadHoldScope() === readScope;
    let task!: Promise<{ readonly reported: boolean; readonly suppressed: boolean }>;
    task = (async (): Promise<{ readonly reported: boolean; readonly suppressed: boolean }> => {
      const storeToken = this.sidebarStore.getState().beginReadRefreshSuppression(id, {
        isCurrentScope,
        onDeferredReload: triggerDeferredReloadOnce,
      });
      let appliedResult: { readonly reported: boolean; readonly suppressed: boolean } = { reported: false, suppressed: true };
      try {
        await runWithSidebarReadSuppression(id, {
          isCurrentScope,
          onDeferredReload: triggerDeferredReloadOnce ?? null,
          run: () => this.deps.callJson("/api/action/markRead", { threadId: id }, { idempotencyKey: createIdempotencyKey(this.deps.transport) }),
          onApplied: (protoToken: unknown) => {
            this.activeReadSuppressionTokens.set(id, { storeToken, protoToken });
            if (explicitClearHold) {
              this.sidebarStore.getState().clearManualUnreadHold(id, readScope);
            } else if (isHeldNow()) {
              // 在途自动已读返回期间用户已手动标未读：放弃迟到的已读收尾，防止反冲抹掉刚标好的未读蓝点。
              appliedResult = { reported: false, suppressed: true };
              return;
            }
            const currentSliceNow = this.deps.liveStore.getState().byThreadId[id];
            const currentThreadMeta = currentSliceNow?.thread;
            const currentTurnsCount = currentSliceNow?.turns.length ?? 0;
            const currentLastTurnId = currentTurnsCount > 0 ? (currentSliceNow?.turns[currentTurnsCount - 1]?.id ?? null) : null;
            // 对齐基线 expectedMessageVersion：在途期间若到达新轮次且标为未读，放弃迟到的旧已读收尾防止抹掉新蓝点，并撤回本次抑制避免吞掉新轮次刷新。
            if (
              !explicitClearHold &&
              !explicitOpen &&
              currentThreadMeta?.hasUnreadTurn === true &&
              (currentTurnsCount > turnsCountAtStart || (currentLastTurnId !== null && currentLastTurnId !== lastTurnIdAtStart))
            ) {
              this.sidebarStore.getState().cancelReadRefreshSuppression(id, storeToken);
              cancelSidebarReadSuppression(id, protoToken);
              this.activeReadSuppressionTokens.delete(id);
              appliedResult = { reported: false, suppressed: true };
              return;
            }
            const currentPriority =
              currentThreadMeta?.priority && typeof currentThreadMeta.priority === "object"
                ? (currentThreadMeta.priority as Readonly<Record<string, unknown>>)
                : null;
            const needClearMetaPriority = currentPriority?.attentionState === "unread";
            this.deps.liveStore.getState().ingestThreadMeta(id, {
              hasUnreadTurn: false,
              bumpReadMarkVersion: true,
              ...(needClearMetaPriority ? { priority: { ...currentPriority, attentionState: currentPriority?.active === true ? "active" : "idle" } } : {}),
              updatedAt: this.deps.now(),
            });
            // 按 6072e9be6 恢复（LP-0035 / LP-0028 / LP-0638）：已读回执成功后立即清除侧栏全部重复行的蓝点与侧边标签未读态，
            // 并在优先事项主会话本地实际清除未读时登记 5 秒到期延迟补拉以同步服务端 recentPriorityClearableIds。
            const sidebarUnreadChanged = this.syncSidebarThreadReadLocally(id);
            if (!isSideThread && sidebarUnreadChanged) {
              this.sidebarStore.getState().markDeferredPriorityReadRefresh(id, storeToken);
              markSidebarPriorityDeferredReadRefresh(id, protoToken);
            }
            if (opts.onMarkedRead) {
              opts.onMarkedRead(id);
            } else {
              this.onThreadReadFn?.(id);
            }
            appliedResult = { reported: true, suppressed: false };
          },
        });
        return appliedResult;
      } catch {
        this.sidebarStore.getState().cancelReadRefreshSuppression(id, storeToken);
        this.activeReadSuppressionTokens.delete(id);
        return { reported: false, suppressed: false };
      } finally {
        if (this.inFlightMarkReads.get(id) === task) this.inFlightMarkReads.delete(id);
      }
    })();
    this.inFlightMarkReads.set(id, task);
    return task;
  };

  markThreadUnread = async (threadId: string): Promise<boolean> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不可标为未读");
    await this.deps.callJson("/api/action/markUnread", { threadId: id }, { idempotencyKey: createIdempotencyKey(this.deps.transport) });
    this.deps.liveStore.getState().ingestThreadMeta(id, { hasUnreadTurn: true, bumpReadMarkVersion: true, updatedAt: this.deps.now() });
    return true;
  };

  // 按 6072e9be6 恢复（LP-0001）：旧位置 assets/harness/features/messages/message-edit.js:1088-1129
  openAgyOnboardingTerminal = async (threadId: string): Promise<{ readonly message: string }> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不可打开引导终端");
    if (this.deps.transport.isElvesClient?.() !== true) {
      throw createLocalApiError("仅本机桌面端支持直接打开引导终端，请在宿主机终端手动运行命令完成引导。", 403);
    }
    const result = await this.deps.callJson<{ readonly ok?: boolean; readonly message?: string }>("/api/workspace/open-agy-onboarding", { threadId: id });
    return {
      message: (typeof result?.message === "string" && result.message.trim()) || "已在终端启动 Antigravity CLI，请完成首次引导并关闭终端后点击发送重试。",
    };
  };

  private cancelPendingTranscriptPersist(threadId: string): void {
    for (const [key, entry] of [...this.pendingTranscriptPersists.entries()]) {
      if (entry.threadId !== threadId) continue;
      entry.cancel(true);
      this.pendingTranscriptPersists.delete(key);
    }
    this.onCancelTranscriptPersistFn?.(threadId);
  }

  // 用户要求（2026-12-03）：Codex、Claude、Antigravity 三个实例编辑历史消息并确认送达后，
  // 必须保持编辑位置之前的全部历史轮次原位可见且不触发整页清空/“正在加载最新消息…”，
  // 同时在同一帧内原位移除原编辑框及其后续旧分支并展示已确认的新消息正文（无空白期、无新旧双渲染）。（LP-0106 / LP-0626 按 6072e9be6 恢复）
  applyAcceptedMessageEdit = (input: AcceptedMessageEditInput): AcceptedMessageEditResult => {
    const id = typeof input.threadId === "string" ? input.threadId.trim() : "";
    if (!id) return { applied: false, rendered: false, needsFullSelect: false };
    const activeEdit = this.getActiveMessageEditFn?.();
    const edit = activeEdit?.threadId === id ? activeEdit : null;
    const editedTurnId = input.turnId ?? edit?.turnId ?? null;
    const editedMessageId = input.messageId ?? edit?.messageId ?? null;
    const effectivePrompt = typeof input.prompt === "string" && input.prompt.trim() ? input.prompt.trim() : (edit?.text?.trim() ?? "");
    const res = input.result ?? null;
    const effectiveClientId = input.clientUserMessageId || edit?.clientUserMessageId || res?.clientUserMessageId || res?.messageId || null;
    const ownerKey = this.getOwnerKey(id);
    const store = this.deps.receiptStore.getState();
    const authEpoch = store.authEpoch;
    const selectedId = this.resolveCurrentPaneThreadId();
    const existingPendingReceiptId = store.getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: id }))?.receiptId ?? null;

    // 已切离该会话：绝不改动前台会话，取消延迟写盘并清理旧缓存，防止切回闪出旧历史。
    if (selectedId !== id) {
      this.onCancelMessageEditFn?.(id);
      this.cancelPendingTranscriptPersist(id);
      const deviceId = this.deps.sessionStore.getState().deviceId || coreSession?.device?.id || this.scope();
      if (deviceId) {
        try {
          transcriptCache.remove(deviceId, id);
        } catch {}
      }
      const currentScope = this.scope();
      if (currentScope && this.readCache?.remove) {
        void Promise.resolve(this.readCache.remove(currentScope, "transcript", id)).catch(() => {});
        void Promise.resolve(this.readCache.remove(currentScope, "thread", id)).catch(() => {});
      }
      if (this.deps.liveStore.getState().byThreadId[id]) {
        this.deps.liveStore.getState().removeThread(id);
      }
      if (effectiveClientId) {
        store.clearPending(ownerKey, effectiveClientId);
        this.onEditMessageSettledFn?.({ threadId: id, receiptId: existingPendingReceiptId, clientMessageId: effectiveClientId });
        markMessageEditApplied(id, effectiveClientId);
      }
      settleLocalEditRevertAfterApply(id, effectiveClientId);
      return { applied: false, rendered: false, needsFullSelect: false };
    }

    // 幂等保护：早到的原生事件或 readHistoryPage 已原位接替后，后续并发路径绝不覆写已确认快照或再次触发清屏。
    if (effectiveClientId && isMessageEditApplied(id, effectiveClientId)) {
      this.onCancelMessageEditFn?.(id);
      store.clearPending(ownerKey, effectiveClientId);
      this.onEditMessageSettledFn?.({ threadId: id, receiptId: existingPendingReceiptId, clientMessageId: effectiveClientId });
      return { applied: true, rendered: false, needsFullSelect: false, alreadyApplied: true };
    }

    const live = this.deps.liveStore.getState();
    const liveSlice = live.byThreadId[id];
    const existingTurns = liveSlice?.turns ?? [];
    // 按 6072e9be6 恢复（LP-0293）：冷启动尚未初始化历史（!existingTurns.length && !historyInitialized）或切点不在窗口内时，
    // 登记幂等后安全退回 needsFullSelect: true，避免后续并发路径二次清屏。
    const historyInitialized = existingTurns.length > 0 || Boolean(readMainSessionState().historyInitialized);
    const cutIndex = historyInitialized && editedTurnId ? existingTurns.findIndex(turn => turn.id === editedTurnId) : -1;
    if (!historyInitialized || cutIndex < 0) {
      this.onCancelMessageEditFn?.(id);
      if (effectiveClientId) {
        store.clearPending(ownerKey, effectiveClientId);
        this.onEditMessageSettledFn?.({ threadId: id, receiptId: existingPendingReceiptId, clientMessageId: effectiveClientId });
        markMessageEditApplied(id, effectiveClientId);
      }
      settleLocalEditRevertAfterApply(id, effectiveClientId);
      return { applied: false, rendered: false, needsFullSelect: true };
    }

    this.onCancelMessageEditFn?.(id);
    const nowMs = this.deps.now();
    if (liveSlice?.windowMode === "detached") {
      live.setWindowMode(id, {
        windowMode: "live_tail",
        anchorTurnId: null,
        anchorTurnSeq: null,
        hasNewer: false,
        olderCursor: liveSlice.olderCursor,
        hasOlder: liveSlice.hasOlder,
        updatedAt: nowMs,
      });
    }
    clearProtocolStreamPacerForThread(id);
    const resultTurnId = typeof res?.turnId === "string" && res.turnId ? res.turnId : null;
    const nextMsgId = (typeof res?.messageId === "string" && res.messageId) || (typeof res?.item?.id === "string" && res.item.id) || null;
    const resultItem = res?.item && res.item.type === "userMessage" ? res.item : null;
    const preserved = existingTurns.slice(0, cutIndex).filter(turn => (!resultTurnId || turn.id !== resultTurnId) && !isVirtualSentTurn(turn));
    const evictedSlice = existingTurns.slice(cutIndex);
    recordEvictedEditTurns(id, evictedSlice, resultTurnId);
    const { turnIds: evictedTurnIds, messageIdentities } = collectEvictedBranchIdentities(evictedSlice, [editedTurnId, editedMessageId]);
    const evictedOrderRemoveSet = new Set(evictedTurnIds.filter(tid => !resultTurnId || tid !== resultTurnId));
    const prunedSliceOrder = liveSlice?.order
      ? [...liveSlice.order.filter(oid => !evictedOrderRemoveSet.has(oid)), ...(resultTurnId && !liveSlice.order.includes(resultTurnId) ? [resultTurnId] : [])]
      : undefined;
    const attachments =
      input.originalAttachments ??
      (edit as { readonly preservedAttachments?: MessageEditOriginalAttachments | null } | null)?.preservedAttachments ??
      extractAttachmentsFromTurnItem(existingTurns[cutIndex], editedMessageId);
    const rawNonTextContent = Array.isArray(attachments?.content)
      ? attachments.content.filter(part => part && typeof part === "object" && (part as Record<string, unknown>).type !== "text")
      : [];
    // 当编辑态显式提交 Codex `skills` 时，用最新技能替换原非文本内容里的旧 `type: "skill"` 项，防止原位确认气泡闪现已删除的技能标签。
    const hasExplicitSkills = Array.isArray(input.skills);
    const nonTextContent = hasExplicitSkills
      ? [
          ...rawNonTextContent.filter(part => (part as Record<string, unknown>).type !== "skill"),
          ...input.skills!.map(skill => ({ type: "skill", name: skill.name, path: skill.path })),
        ]
      : rawNonTextContent;
    const preservedFileAttachments = Array.isArray(attachments?.fileAttachments) && attachments.fileAttachments.length > 0 ? attachments.fileAttachments : null;
    const preservedRemoteImages = Array.isArray(attachments?.remoteImages) && attachments.remoteImages.length > 0 ? attachments.remoteImages : null;
    const preservedRemoteVideos = Array.isArray(attachments?.remoteVideos) && attachments.remoteVideos.length > 0 ? attachments.remoteVideos : null;
    const confirmedContent = [...(effectivePrompt ? [{ type: "text", text: effectivePrompt }] : []), ...nonTextContent];

    store.removeConfirmedMessagesForBranch(ownerKey, {
      threadId: id,
      evictedTurnIds,
      messageIdentities,
      clearAllForThread: cutIndex === 0 && !liveSlice?.hasOlder,
    });
    if (effectiveClientId) {
      store.recordConfirmedMessage(
        ownerKey,
        {
          clientMessageId: effectiveClientId,
          threadId: id,
          turnId: resultTurnId,
          messageId: nextMsgId,
          status: "confirmed",
          text: effectivePrompt,
        },
        authEpoch,
      );
      store.clearPending(ownerKey, effectiveClientId);
    }

    if (resultTurnId) {
      const confirmedUserItem: ThreadTurnItem = resultItem ?? {
        id: nextMsgId || `remote-confirmed-input:${effectiveClientId ?? nowMs}`,
        type: "userMessage",
        text: effectivePrompt,
        ...(confirmedContent.length > 0 ? { content: confirmedContent } : {}),
        ...(preservedFileAttachments ? { fileAttachments: preservedFileAttachments } : {}),
        ...(preservedRemoteImages ? { remoteImages: preservedRemoteImages } : {}),
        ...(preservedRemoteVideos ? { remoteVideos: preservedRemoteVideos } : {}),
        ...(Array.isArray(input.quotes) && input.quotes.length > 0 ? { quotes: input.quotes } : {}),
        ...(hasExplicitSkills && input.skills!.length > 0 ? { skills: input.skills } : {}),
        ...(effectiveClientId ? { clientId: effectiveClientId, clientMessageId: effectiveClientId } : {}),
        remotePendingInput: true,
        remoteConfirmedInput: true,
      };
      const nextTurnStatus = typeof res?.status === "string" && res.status ? res.status : "inProgress";
      const nextTurn: ThreadTurnRecord = {
        id: resultTurnId,
        status: nextTurnStatus,
        items: [confirmedUserItem],
        turnStartedAtMs: nowMs,
      };
      live.ingestTurnsPatch(id, {
        mode: "replace",
        turns: [...preserved, nextTurn],
        ...(prunedSliceOrder ? { order: prunedSliceOrder } : {}),
        updatedAt: nowMs,
      });
      const alreadyTerminal = nextTurnStatus === "completed" || nextTurnStatus === "failed" || nextTurnStatus === "interrupted";
      live.ingestThreadMeta(id, {
        messageEditReady: false,
        editableMessage: null,
        ...(!alreadyTerminal ? { status: { type: "active" }, lastTurnOutcome: null, passiveActiveTurnId: null, passiveStartedAtMs: null } : {}),
        updatedAt: nowMs,
      });
    } else {
      // 无 turnId（如 Claude 热会话 HTTP 200）：保留裁剪后的前序轮次，新气泡交由 confirmedMessages 对账置于末尾，
      // 补回更早历史后新气泡保持在末尾而不倒插到顶部或伪造旧 turnId。
      const reconciled = this.deps.receiptStore.getState().reconcileOwnerTurns(ownerKey, preserved, {
        threadId: id,
        knownTurnIds: prunedSliceOrder ?? null,
        hasOlder: liveSlice?.hasOlder === true,
      });
      live.ingestTurnsPatch(id, { mode: "replace", turns: reconciled.turns, ...(prunedSliceOrder ? { order: prunedSliceOrder } : {}), updatedAt: nowMs });
      live.ingestThreadMeta(id, {
        messageEditReady: false,
        editableMessage: null,
        status: { type: "active" },
        lastTurnOutcome: null,
        passiveActiveTurnId: null,
        passiveStartedAtMs: null,
        updatedAt: nowMs,
      });
    }

    if (effectiveClientId) markMessageEditApplied(id, effectiveClientId);
    settleLocalEditRevertAfterApply(id, effectiveClientId);
    return { applied: true, rendered: true, needsFullSelect: false };
  };

  // 按 6072e9be6 恢复（LP-0266）：旧位置 assets/harness/features/messages/media.js:54-143 & 06-sidebar-prompt-queue-receipts.case.mjs:2812-2845
  // 用户要求重试旧图片时重读所属真实轮次；最多 12 页，避免服务忽略游标或异常分页拖住页面。
  // 这里只更新同消息、同 source 的媒体映射，绝不合并正文、状态、发送回执或主历史游标；
  // 重读在途期间切换会话、重新进入（bindingEpoch 变化）或授权/设备变更、登出后彻底丢弃迟到结果不污染 turns。
  refreshTurnMediaAsset = async (params: RefreshTurnMediaParams): Promise<RefreshedMediaAsset | null> => {
    const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    const turnId = typeof params.turnId === "string" ? params.turnId.trim() : "";
    const itemId = typeof params.itemId === "string" ? params.itemId.trim() : "";
    const source = typeof params.source === "string" ? params.source.trim() : "";
    if (!threadId || !turnId || !itemId || !source) return null;

    const capturedSelectionEpoch = params.expectedSelectionEpoch ?? this.paneIdentity.bindingEpoch;
    const capturedAuthEpoch = params.expectedAuthEpoch ?? this.deps.receiptStore.getState().authEpoch;
    const capturedDeviceId = params.expectedDeviceId !== undefined ? params.expectedDeviceId : (this.deps.sessionStore.getState().deviceId ?? null);
    const isOwnerCurrent = (): boolean => {
      if (this.disposed) return false;
      if (this.deps.receiptStore.getState().authEpoch !== capturedAuthEpoch) return false;
      const curSession = this.deps.sessionStore.getState();
      if (capturedDeviceId !== null && (curSession.deviceId ?? null) !== capturedDeviceId) return false;
      if (this.paneKind === "main" && curSession.selectedThreadId !== threadId) return false;
      if (this.paneIdentity.bindingEpoch !== capturedSelectionEpoch) return false;
      if (params.isOwnerCurrent && !params.isOwnerCurrent()) return false;
      return true;
    };
    if (!isOwnerCurrent()) return null;

    const requestKey = JSON.stringify([capturedAuthEpoch, capturedDeviceId, this.paneIdentity.paneId, capturedSelectionEpoch, threadId, turnId]);
    let request = this.inFlightMediaRefreshes.get(requestKey);
    if (!request) {
      this.mediaReadSequence += 1;
      const created = {
        controller: new AbortController(),
        targets: new Map<string, Set<string>>(),
        mediaReadVersion: this.mediaReadSequence,
        promise: null as Promise<Map<string, ThreadTurnItem> | null> | null,
      };
      request = created;
      this.inFlightMediaRefreshes.set(requestKey, created);
      created.promise = Promise.resolve()
        .then(async () => {
          const snapshots = new Map<string, ThreadTurnItem>();
          const cursors = new Set<string>();
          const itemIds = new Set<string>();
          let cursor: string | null = null;
          for (let page = 0; page < 12 && isOwnerCurrent() && !created.controller.signal.aborted; page += 1) {
            const turn = this.deps.liveStore.getState().byThreadId[threadId]?.turns.find(t => t.id === turnId);
            type MediaItemsHistoryPage = {
              readonly scope?: string;
              readonly threadId?: string;
              readonly turnId?: string;
              readonly data?: readonly ThreadTurnItem[];
              readonly itemsNextCursor?: string | null;
            };
            const result: MediaItemsHistoryPage = await this.deps.callJson<MediaItemsHistoryPage>(
              "/api/read/history",
              {
                threadId,
                turnId,
                itemCursor: cursor,
                turnStatus: turn?.status,
                turnStartedAt: (turn as { readonly startedAt?: unknown } | undefined)?.startedAt,
                turnCompletedAt: (turn as { readonly completedAt?: unknown } | undefined)?.completedAt,
              },
              { signal: created.controller.signal },
            );
            if (!isOwnerCurrent() || created.controller.signal.aborted) return null;
            if (result?.scope !== "items" || result.threadId !== threadId || result.turnId !== turnId || !Array.isArray(result.data)) {
              throw new Error("图片历史返回内容与当前轮次不一致");
            }
            let added = false;
            for (const entry of result.data) {
              if (typeof entry?.id !== "string") continue;
              if (!itemIds.has(entry.id)) {
                itemIds.add(entry.id);
                added = true;
              }
              snapshots.set(entry.id, entry);
            }
            const allMatched = [...created.targets].every(([tid, sources]) =>
              [...sources].every(src => {
                const imgs = (snapshots.get(tid) as { readonly remoteImages?: readonly { readonly source?: string; readonly url?: string }[] } | undefined)
                  ?.remoteImages;
                return Boolean(imgs?.some(asset => asset.source === src || asset.url === src));
              }),
            );
            if (allMatched) break;
            const nextCursor = result.itemsNextCursor;
            if (!added || typeof nextCursor !== "string" || !nextCursor || nextCursor === cursor || cursors.has(nextCursor)) break;
            cursors.add(nextCursor);
            cursor = nextCursor;
          }
          if (!isOwnerCurrent() || created.controller.signal.aborted) return null;
          const liveSlice = this.deps.liveStore.getState().byThreadId[threadId];
          if (!liveSlice) return null;
          const turnIndex = liveSlice.turns.findIndex(t => t.id === turnId);
          if (turnIndex < 0) return null;
          const prevTurn = liveSlice.turns[turnIndex]!;
          let changed = false;
          const nextItems = prevTurn.items.map(existing => {
            const snap = snapshots.get(existing.id);
            if (!snap) return existing;
            const merged = mergeRemoteImageProjection(existing, snap, existing, created.mediaReadVersion) as ThreadTurnItem;
            if (merged !== existing) changed = true;
            return merged;
          });
          if (changed) {
            const nextTurns = liveSlice.turns.map((t, idx) => (idx === turnIndex ? { ...t, items: nextItems } : t));
            this.deps.liveStore.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: nextTurns, updatedAt: this.deps.now() });
          }
          this.advanceMediaReadVersion(threadId, created.mediaReadVersion);
          return snapshots;
        })
        .finally(() => {
          if (this.inFlightMediaRefreshes.get(requestKey) === created) {
            this.inFlightMediaRefreshes.delete(requestKey);
          }
        });
    }
    if (!request.targets.has(itemId)) request.targets.set(itemId, new Set());
    request.targets.get(itemId)!.add(source);
    const snapshots = await request.promise;
    if (!snapshots || !isOwnerCurrent()) return null;
    const snapItem = snapshots.get(itemId) as
      | { readonly remoteImages?: readonly { readonly source?: string; readonly url?: string; readonly mime?: string }[] }
      | undefined;
    const liveItem = this.deps.liveStore
      .getState()
      .byThreadId[threadId]?.turns.find(t => t.id === turnId)
      ?.items.find(it => it.id === itemId) as
      | { readonly remoteImages?: readonly { readonly source?: string; readonly url?: string; readonly mime?: string }[] }
      | undefined;
    const matched =
      liveItem?.remoteImages?.find(asset => asset.source === source || asset.url === source) ??
      snapItem?.remoteImages?.find(asset => asset.source === source || asset.url === source) ??
      null;
    if (!matched?.url) return null;
    return { url: matched.url, ...(matched.mime ? { mime: matched.mime } : {}), mediaReadVersion: request.mediaReadVersion };
  };

  submitMessageEdit = async (input: MessageEditInput): Promise<MessageEditOutcome> => {
    const id = assertThreadWritable(this.deps, input.threadId, "当前会话不允许编辑消息");
    if (!this.paneIdentity.capabilities.canEditMessages) throw createLocalApiError("当前面板不允许编辑消息", 403);
    // 按 6072e9be6 恢复（LP-0630）：旧位置 assets/harness/features/messages/message-edit.js:1229-1239
    // 提交前二次核对选中会话、selectionEpoch、停止态、连接状态与编辑权限，状态变化时拒绝提交。
    const sessionSelectedId = this.deps.sessionStore.getState().selectedThreadId;
    const selectionChanged =
      (this.paneKind === "main" && sessionSelectedId && sessionSelectedId !== id) ||
      (typeof input.expectedSelectionEpoch === "number" && this.paneIdentity.bindingEpoch !== input.expectedSelectionEpoch);
    if (selectionChanged || input.isStopping?.() === true || input.isConnected?.() === false || input.isEditAllowed?.() === false) {
      throw new Error("会话状态已变化，请重新核对后编辑");
    }
    if (isThreadSliceActive(this.deps.liveStore.getState().byThreadId[id]) || this.getCompactionRecord(id).state !== "idle") {
      throw createLocalApiError("会话正在执行或压缩中，无法编辑历史消息", 409);
    }
    const ownerKey = this.getOwnerKey(id);
    const store = this.deps.receiptStore.getState();
    // 按 6072e9be6 恢复（LP-0568）：旧位置 assets/harness/features/conversation/pending.js:103-107
    // 并发预占防重提交（reserveReceipt 语义）：同面板存在未结案待确认回执时拒绝覆盖或重复提交。
    const existingPending = store.getBlockingPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: id }));
    if (existingPending && existingPending.state !== "failed") {
      throw Object.assign(new Error("此会话还有待确认的操作，请勿重复提交。"), { notSubmitted: true });
    }
    const authEpoch = store.authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const clientUserMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
    const currentScope = this.scope();
    const selectionToken = readMainSessionState().selectionToken || null;
    const { turnId, messageId, prompt, quotes, skills, historyHead, model, reasoningEffort } = input;
    // 按 6072e9be6 恢复（LP-0289）：旧位置 assets/harness/features/conversation/pending.js:133-143
    // 历史回退事件会重新加载正文；先保存编辑文字与引用到持久化待确认记录，绝不读取或覆盖普通输入框草稿。
    const editDraft = {
      text: prompt,
      fileMentions: [],
      skills: Array.isArray(skills) ? skills.map(entry => ({ name: entry.name, path: entry.path })) : [],
      inlineQuotes: [],
      quotes: Array.isArray(quotes) ? (quotes.map(entry => ({ ...(entry as Record<string, unknown>) })) as unknown as TopQuoteCard[]) : [],
      attachments: [],
      goalMode: false,
      scheduledAtMs: null,
    };
    const editPayload = {
      threadId: id,
      turnId,
      messageId,
      clientUserMessageId,
      ...(historyHead ? { historyHead } : {}),
    };
    noteLocalMessageEditStarted(id, clientUserMessageId);
    store.setPending(ownerKey, {
      clientMessageId: clientUserMessageId,
      receiptId,
      threadId: id,
      action: "editMessage",
      state: "sending",
      draft: editDraft,
      editPayload,
      selectionToken,
      operationScope: currentScope,
      deviceId: this.deps.sessionStore.getState().deviceId || null,
      scope: currentScope,
      authEpoch,
    });
    // 对齐基线 receipt-context.js / message-edit.js:1224：编辑已发送消息只加 write 忙锁，不得置 sending: true 让底部编辑器发送按钮误转圈；
    // 同时使用目标级令牌避免与并发发送/写操作释放互相清零。
    const releaseActivity = store.beginTargetActivity(ownerKey, buildReceiptTargetKey({ threadId: id }), "write", authEpoch);

    const pickField = (src: unknown, key: string): string | undefined => {
      if (!src || typeof src !== "object") return undefined;
      const rec = src as Record<string, unknown>;
      if (typeof rec[key] === "string" && (rec[key] as string).trim()) return (rec[key] as string).trim();
      const nested = (
        rec.details && typeof rec.details === "object" ? rec.details : rec.result && typeof rec.result === "object" ? rec.result : null
      ) as Record<string, unknown> | null;
      if (nested && typeof nested[key] === "string" && (nested[key] as string).trim()) return (nested[key] as string).trim();
      return undefined;
    };

    const fail = async (status: "pending" | "unknown" | "failed", error?: string, detailSource?: unknown): Promise<MessageEditOutcome> => {
      // 幂等保护：若在 HTTP 回包前（或网络闪断/超时前）实时流/历史页已确认并原位应用本条编辑，
      // 绝不把迟到的网络异常或 8s pending 错判为失败/未知、弹出错误提示或重开无效轮询。
      if (isMessageEditApplied(id, clientUserMessageId)) {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientUserMessageId);
        this.onEditMessageSettledFn?.({ threadId: id, receiptId, clientMessageId: clientUserMessageId });
        return {
          status: "completed",
          receiptId,
          clientUserMessageId,
          turnId,
          messageId: null,
          needsFullSelect: false,
          alreadyApplied: true,
        };
      }
      const errorCode = pickField(detailSource, "errorCode");
      const onboardingCommand = pickField(detailSource, "onboardingCommand");
      const instanceLabel = pickField(detailSource, "instanceLabel");
      if (status === "failed") {
        const revertRecorded = noteLocalMessageEditFailed(id, clientUserMessageId);
        const liveTurns = this.deps.liveStore.getState().byThreadId[id]?.turns;
        const turnMissing = Array.isArray(liveTurns) && liveTurns.length > 0 && !liveTurns.some(turn => turn.id === turnId);
        const revertedBeforeFail = revertRecorded === true || turnMissing || /历史已回退/.test(String(error ?? ""));
        // 按 6072e9be6 恢复（LP-0492 / LP-0001 / LP-0106）：先标记 failed；已观测到回退后失败必须退出幽灵编辑态并触发一次 selectThread 清理旧分支；
        // 未回退的 agyOnboardingRequired 直接清 pending 保留原位编辑框；其余先落盘失败恢复记录再清 pending。
        if (revertedBeforeFail) {
          this.onCancelMessageEditFn?.(id);
        }
        this.deps.receiptStore
          .getState()
          .updatePendingState(ownerKey, clientUserMessageId, { state: "failed", agySending: false, error: error ?? null }, authEpoch);
        if (!revertedBeforeFail && errorCode === "agyOnboardingRequired") {
          this.deps.receiptStore.getState().clearPending(ownerKey, clientUserMessageId);
          return {
            status,
            receiptId,
            clientUserMessageId,
            error,
            errorCode,
            onboardingCommand,
            instanceLabel,
            revertedBeforeFail: false,
          };
        }
        // 按 6072e9be6 恢复（LP-0289）：编辑提交失败后将编辑文字与引用写入失败输入恢复记录，绝不覆盖普通草稿，并立即通知订阅者刷新恢复横幅。
        let recoveryId: string | undefined;
        try {
          if (this.draftAdapter && (editDraft.text.trim().length > 0 || editDraft.quotes.length > 0)) {
            const rec = await this.draftAdapter.saveFailedRecovery({
              id: receiptId,
              key: id,
              scope: currentScope,
              action: "editMessage",
              reason: error,
              draft: editDraft,
            });
            recoveryId = rec.id;
            this.onFailedRecoverySavedFn?.(rec);
          }
          this.deps.receiptStore.getState().clearPending(ownerKey, clientUserMessageId);
        } catch (restoreErr) {
          const msg = restoreErr instanceof Error && restoreErr.message ? restoreErr.message : error;
          if (revertedBeforeFail) (input.onForceSelectThread ?? this.onForceSelectThreadFn)?.(id);
          return {
            status,
            receiptId,
            clientUserMessageId,
            error: msg,
            errorCode,
            onboardingCommand,
            instanceLabel,
            revertedBeforeFail,
          };
        }
        if (revertedBeforeFail) (input.onForceSelectThread ?? this.onForceSelectThreadFn)?.(id);
        return {
          status,
          receiptId,
          clientUserMessageId,
          error,
          errorCode,
          onboardingCommand,
          instanceLabel,
          revertedBeforeFail,
          ...(recoveryId ? { recoveryId } : {}),
        };
      }
      // 对齐 composerController.settleIncompleteSend（LP-0518 / LP-0290 / 8s Fast-Ack 契约）：
      // - 后端返回 state="pending" 属于正常在途等待：保持 receiptStore.state="sending"（不触发 pendingFeedbackReady 误弹回执核对栏），启动 2s 后台轮询；
      // - 真正进入 unknown（断网/5xx/传输超时）时才写入 state="unknown" + 180s 放弃等待门限，并启动 5s 后台轮询，防止 8s 后失败或丢流时永久卡锁。
      if (status === "pending") {
        this.deps.receiptStore.getState().updatePendingState(ownerKey, clientUserMessageId, { state: "sending" }, authEpoch);
        this.onScheduleEditReceiptPollFn?.({
          ownerKey,
          receiptId,
          delayMs: 2000,
          threadId: id,
          clientUserMessageId,
          text: prompt,
        });
      } else {
        this.deps.receiptStore
          .getState()
          .updatePendingState(
            ownerKey,
            clientUserMessageId,
            { state: "unknown", abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS, agySending: false, error: error ?? null },
            authEpoch,
          );
        this.onScheduleEditReceiptPollFn?.({
          ownerKey,
          receiptId,
          delayMs: 5000,
          threadId: id,
          clientUserMessageId,
          text: prompt,
        });
      }
      return { status, receiptId, clientUserMessageId, error, errorCode, onboardingCommand, instanceLabel };
    };

    const body = {
      threadId: id,
      turnId,
      messageId,
      prompt,
      clientUserMessageId,
      ...(Array.isArray(skills) ? { skills } : {}),
      ...compactFields({ quotes, historyHead, model, reasoningEffort }),
    };
    try {
      type EditRes = {
        readonly turnId?: string;
        readonly messageId?: string;
        readonly status?: string;
        readonly item?: ThreadTurnItem;
        readonly errorCode?: string;
        readonly onboardingCommand?: string;
        readonly instanceLabel?: string;
      };
      const env = await this.deps.callJson<ReceiptEnvelope<EditRes>>("/api/action/editMessage", body, { idempotencyKey: receiptId });
      const state = normalizeReceiptEnvelopeState(env);
      if (state !== "completed") return await fail(state, env.result?.message, env.result);
      const res = env.result;
      const nextTurnId = res?.turnId ?? null;
      const nextMsgId = res?.messageId ?? res?.item?.id ?? null;
      const handoff = this.applyAcceptedMessageEdit({
        threadId: id,
        turnId,
        messageId,
        prompt,
        quotes,
        ...(Array.isArray(skills) ? { skills } : {}),
        originalAttachments: input.originalAttachments ?? null,
        clientUserMessageId,
        result: res ?? null,
      });
      // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/conversation/conversation-pane.js:2785-2793
      // 确认成功并建立一次性回声凭证后，reloadThread 偶发报错仅隔离吞并，绝不进入编辑失败分支误删回声凭证。
      if (handoff.needsFullSelect) {
        (input.onForceSelectThread ?? this.onForceSelectThreadFn)?.(id);
      } else if (typeof input.reloadThread === "function") {
        try {
          await input.reloadThread(id);
        } catch {
          // 忽略静默补读偶发网络报错，保留已建立的一次性回声凭证。
        }
      }
      return {
        status: "completed",
        receiptId,
        clientUserMessageId,
        turnId: nextTurnId ?? turnId,
        messageId: nextMsgId,
        needsFullSelect: handoff.needsFullSelect,
        ...(handoff.alreadyApplied ? { alreadyApplied: true } : {}),
      };
    } catch (rawError) {
      const err = toApiError(rawError, "编辑重发失败");
      return await fail(classifyOperationErrorState(err), err.message, rawError);
    } finally {
      releaseActivity();
    }
  };

  forkThreadAtTurn = async (threadId: string, turnId: string | null = null): Promise<ForkThreadOutcome> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不支持分支");
    const slice = this.deps.liveStore.getState().byThreadId[id];
    const ownerKey = this.getOwnerKey(id);
    const receiptStore = this.deps.receiptStore.getState();
    const isAgy = slice?.thread?.backend === "antigravity" || /^(?:antigravity|agy):/.test(id);
    // AGY session/fork 由独立 ACP 从磁盘快照分支：运行中、被动唤醒、压缩中或存在待审批问答时禁止分支
    const waiting = normalizeThreadStatusType(slice?.status ?? slice?.thread?.status) === "waiting";
    const hasPendingReq = receiptStore.getApprovalsForThread(ownerKey, id).length > 0 || receiptStore.getQuestionsForThread(ownerKey, id).length > 0;
    const compactBusy = this.getCompactionRecord(id).state !== "idle";
    const agyBusy = isThreadSliceActive(slice) || waiting || Boolean(slice?.thread?.passiveActiveTurnId) || compactBusy || hasPendingReq;
    if (isAgy && agyBusy) throw createLocalApiError("当前 Antigravity 会话正在执行、压缩或等待确认，暂不可分支", 409);
    const existingPending = receiptStore.getBlockingPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: id }));
    if (existingPending && existingPending.state !== "failed") {
      throw createLocalApiError("此会话还有待确认的操作，请勿重复分支", 409);
    }
    const receiptId = createIdempotencyKey(this.deps.transport);
    const authEpoch = receiptStore.authEpoch;
    // 按 6072e9be6 恢复（LP-0319 C2-0931）：旧位置 11-compaction-fork-scheduled.case.mjs:2036
    // 提交分支前登记持久化 pending 回执，结果未知或跨刷新后仅查原 /api/receipts/<id>，不重复派发 forkThread。
    receiptStore.setPending(ownerKey, {
      clientMessageId: receiptId,
      receiptId,
      threadId: id,
      sourceThreadId: id,
      turnId,
      action: "forkThread",
      state: "sending",
      scope: this.scope(),
      authEpoch,
    });
    try {
      const body = { threadId: id, ...(turnId ? { turnId } : {}) };
      const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/forkThread", body, { idempotencyKey: receiptId });
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "failed") {
        this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
        return { status: "failed", receiptId, error: env.result?.message };
      }
      if (state !== "completed") {
        this.deps.receiptStore.getState().updatePendingState(ownerKey, receiptId, { state: "unknown", error: env.result?.message ?? null }, authEpoch);
        return { status: state, receiptId, error: env.result?.message };
      }
      const res = env.result;
      const targetId = typeof res?.threadId === "string" ? res.threadId.trim() : "";
      const valid =
        res?.ok === true && res.status === "created" && res.sourceThreadId === id && targetId !== "" && targetId !== id && res.conversationId === targetId;
      if (!valid) {
        // 对齐 6072e9be6 fork.js:61 与 pending.ts:732（LP-0558）：统一精确文案「分支回执身份不匹配，请核对原请求，不要重复创建」。
        const mismatchMsg = "分支回执身份不匹配，请核对原请求，不要重复创建";
        this.deps.receiptStore.getState().updatePendingState(ownerKey, receiptId, { state: "unknown", error: mismatchMsg }, authEpoch);
        return { status: "unknown", receiptId, error: mismatchMsg };
      }
      this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
      const warning = [res.warning, res.permissionWarning].filter(v => typeof v === "string" && v).join("；");
      return { status: "created", receiptId, threadId: targetId, ...(warning ? { warning } : {}) };
    } catch (rawError) {
      const err = toApiError(rawError, "创建分支失败");
      const nextStatus = classifyOperationErrorState(err) === "failed" ? "failed" : "unknown";
      if (nextStatus === "failed") {
        this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
      } else {
        this.deps.receiptStore.getState().updatePendingState(ownerKey, receiptId, { state: "unknown", error: err.message }, authEpoch);
      }
      return { status: nextStatus, receiptId, error: err.message };
    }
  };

  // 按 6072e9be6 恢复（LP-0319 C2-0931）：旧位置 11-compaction-fork-scheduled.case.mjs:2036-2081
  // 跨刷新或送达未知后仅只读核对原 /api/receipts/<id>；若期间已切走会话或更换授权，仅清理待确认记录绝不强制跳转或清草稿；串会话结果保留原记录。
  recoverPendingForkReceipts = async (
    opts: { readonly onForkCompleted?: (newThreadId: string, sourceThreadId: string) => Promise<void> | void } = {},
  ): Promise<void> => {
    const store = this.deps.receiptStore.getState();
    const authEpoch = store.authEpoch;
    const scopeAtStart = this.scope();
    const pendingEntries = store.listPendingEntries();
    for (const { ownerKey, entry: pending } of pendingEntries) {
      if (pending.action !== "forkThread" || !pending.receiptId) continue;
      const receiptId = pending.receiptId;
      const sourceThreadId = (pending.sourceThreadId ?? pending.threadId ?? "").trim();
      if (!sourceThreadId) continue;
      try {
        const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>(`/api/receipts/${encodeURIComponent(receiptId)}`, undefined, {
          resourcePriority: "background",
        });
        if (this.disposed || this.deps.receiptStore.getState().authEpoch !== authEpoch || this.scope() !== scopeAtStart) {
          return;
        }
        const state = normalizeReceiptEnvelopeState(env);
        if (state === "failed") {
          this.deps.receiptStore.getState().clearPending(ownerKey, pending.clientMessageId);
          continue;
        }
        if (state !== "completed") continue;
        const res = env.result;
        const targetId = typeof res?.threadId === "string" ? res.threadId.trim() : "";
        const valid =
          res?.ok === true &&
          res.status === "created" &&
          res.sourceThreadId === sourceThreadId &&
          targetId !== "" &&
          targetId !== sourceThreadId &&
          res.conversationId === targetId;
        if (!valid) {
          // 串会话或不完整回执保留原 pending，绝不导航、绝不重新创建
          continue;
        }
        this.deps.receiptStore.getState().clearPending(ownerKey, pending.clientMessageId);
        const currentSelected = this.resolveCurrentPaneThreadId();
        if (currentSelected === sourceThreadId) {
          await opts.onForkCompleted?.(targetId, sourceThreadId);
        }
      } catch {
        // 核对网络失败继续保留原 pending 等待下次重试
      }
    }
  };

  getCompactionRecord = (threadId: string): CompactionRecord => {
    const local = this.compactions.get(threadId);
    if (local) return local;
    const sliceComp = this.deps.liveStore.getState().byThreadId[threadId]?.compaction;
    if (sliceComp && typeof sliceComp === "object") {
      const rawState =
        typeof sliceComp.state === "string" && ["idle", "pending", "running", "unknown"].includes(sliceComp.state)
          ? (sliceComp.state as CompactionRecord["state"])
          : sliceComp.active === true
            ? "running"
            : "idle";
      if (rawState !== "idle") {
        return {
          threadId,
          state: rawState,
          receiptId: typeof sliceComp.receiptId === "string" ? sliceComp.receiptId : null,
          turnId: typeof sliceComp.turnId === "string" ? sliceComp.turnId : null,
          itemId: typeof sliceComp.itemId === "string" ? sliceComp.itemId : null,
          acknowledged: sliceComp.acknowledged === true,
          nativeConfirmed: sliceComp.nativeConfirmed === true,
          updatedAt: typeof sliceComp.updatedAt === "number" ? sliceComp.updatedAt : 0,
        };
      }
    }
    return { threadId, state: "idle", receiptId: null, turnId: null, itemId: null, acknowledged: false, nativeConfirmed: false, updatedAt: 0 };
  };

  /**
   * 停止当前进行中的上下文压缩：置 stopping=true、在途防重仅发 1 次 /api/action/stop，完成后回读恢复发送状态。
   * 按 6072e9be6 恢复（LP-0094）：旧位置 assets/harness/features/conversation/compaction.js:62-71 & session-send-controller.js:2235-2285
   */
  stopCompaction = async (
    threadId: string,
    opts: { readonly reloadThread?: (id: string) => Promise<unknown> } = {},
  ): Promise<{ readonly submitted: boolean; readonly ok: boolean; readonly reason?: string }> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不允许停止压缩");
    const existingInFlight = this.inFlightCompactionStops.get(id);
    if (existingInFlight) return { submitted: false, ok: true, reason: "already_stopping" };
    const ownerKey = this.getOwnerKey(id);
    const stopTargetKey = buildReceiptTargetKey({ threadId: id });
    if (this.deps.receiptStore.getState().getActivityForTarget(ownerKey, stopTargetKey).stopping === true) {
      return { submitted: false, ok: true, reason: "already_stopping" };
    }
    const slice = this.deps.liveStore.getState().byThreadId[id];
    const isClaude = this.paneIdentity.backend === "claude" || slice?.thread?.backend === "claude" || Boolean(claudeThreadId(id)) || id.startsWith("claude-");
    const record = this.getCompactionRecord(id);
    if (!isCompactionStoppable(record, isClaude)) {
      return { submitted: false, ok: false, reason: "not_stoppable" };
    }
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: true }, authEpoch, stopTargetKey);
    let task!: Promise<{ readonly submitted: boolean; readonly ok: boolean; readonly reason?: string }>;
    task = (async () => {
      try {
        await this.deps.callJson("/api/action/stop", { threadId: id }, { idempotencyKey: createIdempotencyKey(this.deps.transport) });
        if (!this.disposed && this.deps.receiptStore.getState().authEpoch === authEpoch) {
          if (typeof opts.reloadThread === "function") await opts.reloadThread(id);
          else await this.reloadThread(id);
        }
        return { submitted: true, ok: true };
      } finally {
        if (this.inFlightCompactionStops.get(id) === task) this.inFlightCompactionStops.delete(id);
        if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
          this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: false }, authEpoch, stopTargetKey);
        }
      }
    })();
    this.inFlightCompactionStops.set(id, task);
    return task;
  };

  private resolveCompactionDeviceId(): string | null {
    const storeDeviceId = this.deps.sessionStore.getState().deviceId;
    if (typeof storeDeviceId === "string" && storeDeviceId) return storeDeviceId;
    const coreDeviceId = (coreSession as { readonly device?: { readonly id?: string } } | null)?.device?.id;
    return typeof coreDeviceId === "string" && coreDeviceId ? coreDeviceId : null;
  }

  private resolveCompactionItemEventsEnabled(override?: boolean): boolean {
    if (typeof override === "boolean") return override;
    const fromCallback = this.getCompactionCapabilitiesFn?.()?.compactionItemEvents;
    if (typeof fromCallback === "boolean") return fromCallback;
    return Boolean((coreSession as { readonly capabilities?: { readonly compactionItemEvents?: boolean } } | null)?.capabilities?.compactionItemEvents);
  }

  private resolveCurrentSelectionVersion(override?: () => number): number {
    if (typeof override === "function") return override();
    if (this.getSelectionVersionFn) return this.getSelectionVersionFn();
    return this.selectionVersion;
  }

  private isCompactionOnline(): boolean {
    const s = this.deps.sessionStore.getState();
    return s.connected !== false && s.transportConnected !== false;
  }

  private async runCompactionFallbackReload(
    threadId: string,
    reloadFn: ((id: string) => Promise<unknown>) | undefined,
    captured: { readonly authEpoch: number; readonly deviceId: string | null; readonly scope: string },
  ): Promise<void> {
    const effectiveReload = reloadFn ?? ((id: string) => this.reloadThread(id));
    if (this.disposed) return;
    if (
      this.deps.receiptStore.getState().authEpoch !== captured.authEpoch ||
      this.scope() !== captured.scope ||
      (captured.deviceId && this.resolveCompactionDeviceId() !== captured.deviceId)
    ) {
      return;
    }
    try {
      await effectiveReload(threadId);
    } catch (reloadError) {
      if (
        this.disposed ||
        (reloadError as { readonly name?: unknown } | null)?.name === "AbortError" ||
        this.deps.receiptStore.getState().authEpoch !== captured.authEpoch ||
        this.scope() !== captured.scope ||
        (captured.deviceId && this.resolveCompactionDeviceId() !== captured.deviceId)
      ) {
        return;
      }
      const reloadMsg = reloadError instanceof Error && reloadError.message ? reloadError.message : "读取失败";
      this.onNoticeFn?.(`重新读取压缩状态失败：${reloadMsg}`, true);
    }
  }

  // 按 6072e9be6 恢复（LP-0071 / LP-0101）：旧位置 assets/harness/features/conversation/compaction.js:241-338
  // 完整恢复压缩小事件 5 种到达顺序（event-first/receipt-first/lost/changed-authorization/queued）与授权隔离。
  private async applyCompactionEnvelope(
    threadId: string,
    receiptId: string,
    env: ReceiptEnvelope<Record<string, unknown>>,
    opts: {
      readonly reloadThread?: (id: string) => Promise<unknown>;
      readonly onQueuedSendResult?: (id: string, result: Readonly<Record<string, unknown>>) => void;
      readonly compactionItemEvents?: boolean;
      readonly selectionVersion?: () => number;
      readonly authEpoch?: number;
      readonly scope?: string;
    } = {},
  ): Promise<CompactionRecord> {
    const rawCur = this.compactions.get(threadId);
    const currentDeviceId = this.resolveCompactionDeviceId();
    if (!rawCur || rawCur.receiptId !== receiptId || rawCur.state === "idle" || (rawCur.deviceId && currentDeviceId && rawCur.deviceId !== currentDeviceId)) {
      return this.getCompactionRecord(threadId);
    }
    const captured = {
      authEpoch: opts.authEpoch ?? this.deps.receiptStore.getState().authEpoch,
      deviceId: rawCur.deviceId ?? currentDeviceId,
      scope: opts.scope ?? this.scope(),
    };
    const state = normalizeReceiptEnvelopeState(env);
    if (state === "failed") {
      // 按 6072e9be6 恢复（LP-0253）：旧位置 assets/harness/features/conversation/compaction.js:280-286；
      // 明确失败立即解除压缩锁定、清定时器、弹出红色错误通知（缺 message 时回退默认文案）并触发一次回读核对。
      const next = this.setCompactionRecord(threadId, { state: "idle", turnId: rawCur.turnId, itemId: rawCur.itemId });
      const errMsg = typeof env.result?.message === "string" && env.result.message.trim() ? env.result.message : "原生压缩请求未完成";
      this.onNoticeFn?.(errMsg, true);
      await this.runCompactionFallbackReload(threadId, opts.reloadThread, captured);
      return next;
    }
    if (state === "completed" && env.result?.deliveryState === "queued") {
      // 用户要求执行中手动压缩与消息共用队列；入队只确认等待，不能提前锁定压缩或向正文插入压缩事件。（LP-0071 按 6072e9be6 恢复）
      if (rawCur.state !== "running" && !rawCur.nativeConfirmed) {
        this.setCompactionRecord(threadId, { state: "idle", turnId: rawCur.baselineTurnId ?? null, itemId: rawCur.baselineItemId ?? null });
      }
      const selectedId = this.resolveCurrentPaneThreadId();
      const smallEvents = this.resolveCompactionItemEventsEnabled(opts.compactionItemEvents);
      if (smallEvents && this.isCompactionOnline() && selectedId === threadId) {
        (opts.onQueuedSendResult ?? this.onCompactionQueuedResultFn)?.(threadId, { ...env.result, queueSyncPending: true });
        return this.getCompactionRecord(threadId);
      }
      await this.runCompactionFallbackReload(threadId, opts.reloadThread, captured);
      return this.getCompactionRecord(threadId);
    }
    if (state !== "completed") {
      // 按 6072e9be6 恢复（LP-0101）：旧位置 assets/harness/features/conversation/compaction.js:489
      // 原生开始事件已先到并确认 running + liveItemId 时，迟到的 unknown 回执绝不撤销真实开始。
      if (rawCur.state === "running" && rawCur.liveItemId && rawCur.liveItemId === rawCur.itemId) return rawCur;
      return this.setCompactionRecord(threadId, { state: state === "pending" ? "pending" : "unknown" });
    }
    const comp = env.result?.compaction as { readonly state?: string; readonly turnId?: string | null; readonly itemId?: string | null } | undefined;
    const preserveRunningOverPending = rawCur.state === "running" && comp?.state === "pending";
    const nextState: CompactionRecord["state"] =
      preserveRunningOverPending || (rawCur.state === "running" && rawCur.liveItemId && rawCur.liveItemId === rawCur.itemId)
        ? "running"
        : comp?.state === "running"
          ? "running"
          : comp?.state === "idle"
            ? "idle"
            : "pending";
    const nextTurnId = preserveRunningOverPending ? rawCur.turnId : (comp?.turnId ?? rawCur.turnId);
    const nextItemId = preserveRunningOverPending ? rawCur.itemId : (comp?.itemId ?? rawCur.itemId);
    const latest = this.setCompactionRecord(threadId, {
      state: nextState,
      acknowledged: true,
      turnId: nextTurnId,
      itemId: nextItemId,
    });
    if (latest.receiptId !== receiptId) return latest;
    const nativeCmd = env.result?.nativeCommand as { readonly id?: string } | undefined;
    const expected = (typeof nativeCmd?.id === "string" && nativeCmd.id) || (typeof comp?.itemId === "string" && comp.itemId) || null;
    const seen = (value: CompactionRecord | undefined): boolean =>
      Boolean(
        value &&
          value.state === "running" &&
          value.liveItemId &&
          value.liveItemId === value.itemId &&
          (!expected || expected === "pending-manual-context-compaction" || expected === value.liveItemId),
      );
    if (seen(latest)) return latest;
    const selectedId = this.resolveCurrentPaneThreadId();
    const smallEvents = this.resolveCompactionItemEventsEnabled(opts.compactionItemEvents);
    if (smallEvents && this.isCompactionOnline() && selectedId === threadId && (latest.state === "pending" || latest.state === "running")) {
      if (this.pendingCompactionStartTimers.has(threadId)) return latest;
      const selectionAtStart = this.resolveCurrentSelectionVersion(opts.selectionVersion);
      // 原生开始事件可能晚于受理。给小事件 3 秒先到，漏事件才补一次只读历史；不延迟渲染、不重发压缩。
      const timer = this.setTimerFn(() => {
        this.pendingCompactionStartTimers.delete(threadId);
        const value = this.compactions.get(threadId);
        if (this.disposed || value?.receiptId !== receiptId) return;
        const deviceNow = this.resolveCompactionDeviceId();
        if (
          this.deps.receiptStore.getState().authEpoch !== captured.authEpoch ||
          this.scope() !== captured.scope ||
          (captured.deviceId && deviceNow !== captured.deviceId)
        ) {
          return;
        }
        if (this.isCompactionOnline() && selectionAtStart === this.resolveCurrentSelectionVersion(opts.selectionVersion) && !seen(value)) {
          void this.runCompactionFallbackReload(threadId, opts.reloadThread, captured);
        }
      }, 3000);
      this.pendingCompactionStartTimers.set(threadId, timer);
      return latest;
    }
    if (latest.acknowledged && latest.state !== "idle") {
      await this.runCompactionFallbackReload(threadId, opts.reloadThread, captured);
    }
    return this.getCompactionRecord(threadId);
  }

  // 按 6072e9be6 恢复（LP-0101）：旧位置 assets/harness/features/conversation/compaction.js:515-570
  receiveCompactionLifecycle = (
    event: { readonly method: string },
    params: {
      readonly threadId?: string;
      readonly turnId?: string | null;
      readonly item?: Readonly<Record<string, unknown>>;
      readonly turn?: Readonly<Record<string, unknown>>;
    },
  ): CompactionRecord | null => {
    const id = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    if (!id) return null;
    const turnId = (typeof params.turnId === "string" && params.turnId) || (typeof params.turn?.id === "string" && params.turn.id) || null;
    const turnItems = Array.isArray(params.turn?.items) ? (params.turn.items as Readonly<Record<string, unknown>>[]) : [];
    const items = params.item?.type === "contextCompaction" ? [params.item] : turnItems.filter(entry => entry && entry.type === "contextCompaction");
    const isTurnCompleted = event.method === "turn/completed";
    let current = this.compactions.get(id);
    let completed = false;
    let failed = false;
    for (const item of items) {
      const rawStatus = item.status;
      const status = typeof rawStatus === "string" ? rawStatus : (rawStatus as { readonly type?: string } | null)?.type;
      const itemCompleted =
        event.method === "item/completed" ||
        item.completed === true ||
        (typeof status === "string" && ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status));
      const itemId = typeof item.id === "string" ? item.id : null;
      const sameSettledItem = current?.state === "idle" && current.itemId === itemId && (!current.turnId || current.turnId === turnId);
      if (!itemCompleted && sameSettledItem) continue;
      if (isTurnCompleted && itemCompleted && sameSettledItem) continue;
      if (!compactionEventMatches(current, item, turnId, itemCompleted)) continue;
      if (itemCompleted) {
        current = this.setCompactionRecord(id, { state: "idle", turnId, itemId });
        completed = true;
        if (status === "failed") failed = true;
      } else if (event.method === "item/started" || item.completed === false) {
        current = this.setCompactionRecord(id, {
          state: "running",
          nativeConfirmed: true,
          turnId,
          itemId,
          liveItemId: itemId,
          independentLifecycle: item.remoteCompactionLifecycle === true,
        });
      }
    }
    // Claude 手动压缩可挂在已经回复完的轮次后；结束正文轮次本身不是独立压缩操作的终态。
    if (!completed && isTurnCompleted && current?.state === "running" && !current.independentLifecycle && current.turnId && current.turnId === turnId) {
      current = this.setCompactionRecord(id, { state: "idle", turnId, itemId: current.itemId });
      completed = true;
      if (params.turn?.status === "failed") failed = true;
    }
    if (completed && failed) {
      this.onNoticeFn?.("上下文压缩失败，请查看原生会话。", true);
    }
    return current ?? null;
  };

  triggerCompaction = async (
    threadId: string,
    choice: {
      readonly model?: string;
      readonly reasoningEffort?: string;
      readonly baselineTurnId?: string | null;
      readonly baselineItemId?: string | null;
      readonly reloadThread?: (id: string) => Promise<unknown>;
      readonly onAccepted?: (env: ReceiptEnvelope<Record<string, unknown>>) => void;
      readonly onQueuedSendResult?: (id: string, result: Readonly<Record<string, unknown>>) => void;
      readonly compactionItemEvents?: boolean;
      readonly selectionVersion?: () => number;
    } = {},
  ): Promise<CompactionRecord> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不允许触发上下文压缩");
    const existing = this.getCompactionRecord(id);
    if (existing.state !== "idle") return existing;
    const epoch = this.deps.receiptStore.getState().authEpoch;
    const scopeAtStart = this.scope();
    const deviceIdAtStart = this.resolveCompactionDeviceId();
    const receiptId = createIdempotencyKey(this.deps.transport);
    try {
      this.setCompactionRecord(
        id,
        {
          state: "pending",
          receiptId,
          deviceId: deviceIdAtStart,
          turnId: null,
          itemId: null,
          baselineTurnId: choice.baselineTurnId ?? existing.turnId ?? null,
          baselineItemId: choice.baselineItemId ?? existing.itemId ?? null,
          acknowledged: false,
        },
        { required: true },
      );
    } catch (storageError) {
      const msg = storageError instanceof Error && storageError.message ? `无法保存压缩回执：${storageError.message}` : "无法保存压缩回执，请检查存储后重试。";
      this.onNoticeFn?.(msg, true);
      return this.getCompactionRecord(id);
    }
    const isSameAuthorization = () =>
      epoch === this.deps.receiptStore.getState().authEpoch &&
      scopeAtStart === this.scope() &&
      (!deviceIdAtStart || this.resolveCompactionDeviceId() === deviceIdAtStart);
    try {
      const body = { threadId: id, ...compactFields({ model: choice.model, reasoningEffort: choice.reasoningEffort }) };
      const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/compact", body, { idempotencyKey: receiptId });
      // 按 6072e9be6 恢复（LP-0071）：授权变化后的迟到压缩回执绝不触发 onAccepted（如清除 selectedModel）、不写回状态、不弹提示。
      if (!isSameAuthorization()) return this.getCompactionRecord(id);
      if (normalizeReceiptEnvelopeState(env) === "completed" && env.result?.ok !== false) {
        choice.onAccepted?.(env);
      }
      return await this.applyCompactionEnvelope(id, receiptId, env, {
        reloadThread: choice.reloadThread,
        onQueuedSendResult: choice.onQueuedSendResult,
        compactionItemEvents: choice.compactionItemEvents,
        selectionVersion: choice.selectionVersion,
        authEpoch: epoch,
        scope: scopeAtStart,
      });
    } catch (rawError) {
      if (!isSameAuthorization()) return this.getCompactionRecord(id);
      const current = this.compactions.get(id);
      if (!current || current.receiptId !== receiptId) return this.getCompactionRecord(id);
      if (classifyOperationErrorState(rawError) === "failed") {
        this.setCompactionRecord(id, { state: "idle", turnId: current.turnId, itemId: current.itemId });
        throw rawError;
      }
      if (current.state === "running" && current.liveItemId && current.liveItemId === current.itemId) return current;
      return this.setCompactionRecord(id, { state: "unknown" });
    }
  };

  // 按 6072e9be6 恢复（LP-0070）：旧位置 assets/harness/features/conversation/compaction.js:392-413；
  // 真实未知或旧设备授权异常点击“重新读取”时重新加载目标会话，跨 await 核对授权域与选中会话后报告压缩状态或错误（不吞错）。
  recoverCompaction = async (threadId: string, opts: { readonly reloadThread?: (id: string) => Promise<unknown> } = {}): Promise<boolean> => {
    const id = threadId.trim();
    const selectedNow = this.resolveCurrentPaneThreadId();
    if (!id || !this.isCompactionOnline() || selectedNow !== id) return false;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const scopeAtStart = this.scope();
    const deviceAtStart = this.resolveCompactionDeviceId();
    const isSameOwner = () =>
      !this.disposed &&
      this.deps.receiptStore.getState().authEpoch === authEpoch &&
      this.scope() === scopeAtStart &&
      (!deviceAtStart || this.resolveCompactionDeviceId() === deviceAtStart) &&
      this.resolveCurrentPaneThreadId() === id;
    try {
      if (typeof opts.reloadThread === "function") await opts.reloadThread(id);
      else await this.reloadThread(id);
      // 切换会话或更换授权后不再弹出原会话的压缩状态提示，防止跨会话串显。（LP-0070 按 6072e9be6 恢复）
      if (!isSameOwner()) return false;
      const locked = this.getCompactionRecord(id).state !== "idle";
      const reason = locked ? String(compactionQueueSendReason(id) || "") : "";
      const message = locked ? reason || COMPACTION_COPY.queueAllowed : COMPACTION_COPY.recoveredIdle;
      // 按 6072e9be6 恢复（LP-0019）：经 host-hooks.notice 绑定会话归属 isSameOwner，切换会话时 syncNoticeOwner 自动收起旧归属通知。
      notice(message, Boolean(reason), isSameOwner);
      return true;
    } catch (error) {
      const errObj = error as { readonly name?: string; readonly message?: string } | null;
      if (errObj?.name === "AbortError" || !isSameOwner()) return false;
      const msg = error instanceof Error && error.message ? error.message : String(errObj?.message || "读取失败");
      notice(`重新读取压缩状态失败：${msg}`, true, isSameOwner);
      return false;
    }
  };

  recoverPendingCompactions = async (): Promise<void> => {
    for (const [id, record] of [...this.compactions]) {
      if (this.compactions.get(id) === record && record.receiptId && !record.acknowledged) await this.checkCompactionReceipt(id);
    }
  };

  checkCompactionReceipt = async (threadId: string): Promise<CompactionRecord> => {
    const id = threadId.trim();
    const cur = this.getCompactionRecord(id);
    if (!id || !cur.receiptId || cur.state === "idle") return cur;
    try {
      const url = `/api/receipts/${encodeURIComponent(cur.receiptId)}`;
      const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>(url, undefined, { resourcePriority: "background" });
      if (this.compactions.get(id) !== cur) return this.getCompactionRecord(id);
      return await this.applyCompactionEnvelope(id, cur.receiptId, env);
    } catch {
      if (this.compactions.get(id) !== cur) return this.getCompactionRecord(id);
      return cur.state === "pending" && !cur.acknowledged ? this.setCompactionRecord(id, { state: "unknown" }) : cur;
    }
  };

  // 按 6072e9be6 恢复（LP-0276 / LP-0573）：旧位置 assets/harness/features/conversation/compaction.js:571-583 & 19-scroll-install-focus-catalog.case.mjs:5484-5560；
  // 收口生产主路径手动解除压缩锁定：前置锁定守卫 -> confirmAction 异步确认 -> 严格引用恒等并发重验 -> 保留 turnId/itemId 置 idle 并通知侧边面板。
  manuallyUnlockCompaction = async (
    threadId: string,
    opts?: {
      readonly onUnlocked?: () => void;
      readonly confirmAction?: (title: string, body: string, confirmLabel?: string, danger?: boolean, kind?: string) => Promise<boolean>;
    },
  ): Promise<boolean> => {
    const id = threadId.trim();
    const current = id ? this.compactions.get(id) : undefined;
    if (!id || !current || current.state === "idle") return false;
    const confirmFn = opts?.confirmAction ?? this.confirmActionFn ?? protocolConfirmAction;
    const confirmed = await confirmFn(
      "解除压缩锁定",
      "请先检查本机原生会话。解除锁定不会重新压缩；仅在已确认压缩已完成或未执行后继续。",
      "已核对，解除锁定",
      true,
    );
    if (!confirmed) return false;
    if (this.compactions.get(id) !== current) return false;
    this.setCompactionRecord(id, { state: "idle", turnId: current.turnId, itemId: current.itemId });
    notifySidePanesCompactionChanged(id);
    this.onCompactionUnlockedFn?.(id);
    opts?.onUnlocked?.();
    return true;
  };

  dispose = (): void => {
    // 控制器正常释放前先将尚未落盘的展示缓存刷出，避免丢盘；授权变更路径已由 resetForAuthChange 先清瞬态，此处不会刷写旧授权数据。
    if (!this.disposed) {
      this.flushPendingTranscriptPersists();
    }
    this.disposed = true;
    activeConversationControllers.delete(this);
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", this.handleWindowPageHide);
    }
    if (this.unsubscribeThreadEviction) {
      this.unsubscribeThreadEviction();
      this.unsubscribeThreadEviction = null;
    }
    this.syncSessionLease(null);
    this.abortDisplayReads("会话控制器已释放");
    this.clearSharedTransientState();
  };
}

export type ConversationController = ConversationControllerRuntime;

const activeConversationControllers = new Set<ConversationControllerRuntime>();

// 按 6072e9be6 恢复（LP-0113）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:354-399 & features/session/lifecycle.js:506；
// 页面进入后台或授权变更时统一中止全部活跃主/侧会话控制器的在途显示读取。
export function abortAllConversationControllerReads(reason = "页面已进入后台"): number {
  let count = 0;
  for (const ctrl of [...activeConversationControllers]) {
    count += ctrl.abortDisplayReads(reason);
  }
  return count;
}

// 按 6072e9be6 恢复（LP-0113）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:431-475；
// 授权失效或主动登出时统一释放全部活跃主/侧会话控制器在 threadLiveStore 与 protocol/session-model 持有的租约。
export function releaseAllConversationControllerLeases(): number {
  let count = 0;
  for (const ctrl of [...activeConversationControllers]) {
    ctrl.releaseSessionLease();
    count += 1;
  }
  return count;
}

export function createConversationController(options: ConversationControllerOptions): ConversationController {
  return new ConversationControllerRuntime(options);
}
