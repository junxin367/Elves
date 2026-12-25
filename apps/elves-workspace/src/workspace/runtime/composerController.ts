// Elves 整壳输入区、可靠发送与草稿持久化控制器（纯 TypeScript，零 React UI 依赖）：
// 1. 严格守住 AGENTS.md 远程会话发送铁律：
//    - 异步准备后二次核对真实执行态，排除自身启动占位与旧队列残留，仅明确执行中才允许入队；
//    - 发送中 / 引导中 / 仅确认入队 / 结果未知绝不提前插入会话正文；
//    - 成功直发后经 recordConfirmedMessage 防消失，失败写入恢复记录支持回填，未知保留原回执只读轮询绝不自动重发；
// 2. 目录、定时、目标、提示词优化与 Claude/AGY 额度委托至 composerCatalogController.ts，对外保持完整兼容方法面。

import {
  ACTION_GUARD_CODES,
  buildComposerGuardSnapshot,
  canQueueMessage,
  canScheduleMessage,
  canSendMessage,
  canStartGoal,
  canStopTurn,
  resolveInstanceEnabledFlag,
} from "../../../../../assets/harness/core/action-guards.js";
import { appearance } from "../../../../../assets/harness/features/appearance/theme.js";
import { formatScheduledTime } from "../../../../../assets/harness/format.js";
import { isGoalSlashPrompt, reconcileInlineQuotesForPlainEdit } from "../../../../../assets/harness/features/quotes/model.js";
import { permissionModeKnown } from "../../../../../assets/harness/permissions.js";
import { recoveryStorageMessage } from "../../../../../assets/harness/recovery-store.js";
import { isCodexPayloadSkill } from "../../../../../assets/harness/skill-path.js";
import { stagedImageUrl } from "../../../../../assets/harness/local-inputs.js";
import { classifyInlineSendFailure, resolveTypedGoalPrefix } from "../../protocol/composer/composer-rules";
import { composerPrompt, serializeComposerPromptParts } from "../../protocol/composer/prompt-serializer";
import { sendSyncSatisfied } from "../../protocol/composer/send-state";
import { beginSendTiming, reportSendSubmitBlocked } from "../../protocol/composer/send-timing";
import { evaluateSendSubmissionPolicy } from "../../protocol/composer/session-send-rules";
import { compactionLocked, compactionQueueSendReason, currentCompaction, resolveCompactionQueueBlockReason } from "../../protocol/conversation/compaction";
import { clearThreadInlineError, setThreadInlineError } from "../../protocol/conversation/history-state";
import { getMainConversationPane, readMainSessionState } from "../../protocol/core/pane-registry";
import { session as protocolSession } from "../../protocol/core/state";
import { recoveryStore as defaultRecoveryStore } from "../../protocol/core/stores";
import { antigravityUnsupportedGoalControl, goalComposerAction, goalRecordThreadId, unfinishedGoal } from "../../protocol/goal/state";
import { noteLocalMessageEditFailed } from "../../protocol/messages/message-edit";
import { queuedEditActions, queuedEditById } from "../../protocol/queue/state";
import { antigravityThreadId, backendConnected, claudeThreadId } from "../../protocol/session/capabilities";
import { sessionInstanceEnabled, sessionInstances } from "../../protocol/session/instances";
import { threadDeleted, threadDeletionLocked } from "../../protocol/sidebar/deletion-state";
import { clearThreadUnreadAfterSend } from "../../protocol/sidebar/list-state";
import { confirmAction } from "../../protocol/ui/host-hooks";
import type { PendingReceiptEntry, ReceiptOwnerKey, SidebarStoreHook, ThreadLiveStoreHook, ThreadTurnItem, useSessionStore } from "../../stores";
import { serializeComposerFilesPayload, serializeComposerImagesPayload } from "../conversation/composerAttachmentsHelpers";
import { bindSubmittedMediaPreviewThread, registerSubmittedMediaPreviews } from "../conversation/sentMediaPreviewCache";
import {
  DEFAULT_ABANDONABLE_AFTER_MS,
  MAIN_RECEIPT_OWNER_KEY,
  isPendingReceiptAbandonable,
  isThreadSliceActive,
  sideReceiptOwnerKey,
  useSidebarStore,
} from "../../stores";
import { buildReceiptTargetKey, isOrdinaryInputPendingRecord } from "../../stores/receiptStore";
import type { PendingReceiptItem } from "../conversation/ComposerBanners";
import { resolveBackendSessionCapability } from "../conversation/composerViewModelHelpers";
import { isReceiptAbandonmentCapabilityEnabled, requestAbandonUnadmittedReceipt, runSubmitActionWithReceiptProbe } from "./composerReceiptTombstone";
import {
  MAX_FILE_MENTIONS,
  MAX_INLINE_QUOTES,
  serializeFileMentionDraftEntry,
  serializeInlineQuoteDraftEntry,
  serializeQuotesPayload,
} from "../conversation/composerFileMentions";
import {
  appendSmallInputRecoveryToStorage,
  readSmallInputRecoveriesFromStorage,
  removeSmallInputRecoveryFromStorage,
  smallInputStorageRecord,
} from "../conversation/composerModel";
import type {
  ConversationBackend,
  DraftPersistenceBacking,
  DraftPersistenceBaseline,
  FailedInputRecoveryRecord,
  FileMentionChip,
  InlineQuoteChip,
  PersistedDraftRecord,
  SendDisposition,
  SkillChip,
  TopQuoteCard,
} from "../conversation/conversationModel";
import {
  NEW_CHAT_DRAFT_KEY,
  adaptDraftForInstanceSwitch,
  adaptDraftForProjectSwitch,
  createDraftPersistenceAdapter,
  hydrateDraftBaselineMeta,
  toPersistedDraftBaselineMeta,
} from "../conversation/conversationModel";
import type { QueueSnapshotFields, ReceiptEnvelope, ResolvedRuntimeDeps, SimpleStorageLike } from "./authController";
import {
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
import {
  cancelPromptOptimizationForScope,
  cancelPromptOptimizationsForThread as cancelRegistryPromptOptimizationsForThread,
  clearPromptOptimizations as clearRegistryPromptOptimizations,
  promptOptimizationScopeKey,
} from "../conversation/promptOptimizationState";
import {
  type ComposerCatalogController,
  type ComposerCatalogControllerOptions,
  type PermissionUpdateResult,
  createComposerCatalogController,
} from "./composerCatalogController";
import { type ActiveSendSyncEntry, ComposerSendSyncTracker, type SubmittedDraftClearListener, buildComposerSubmitLockKey } from "./composerSendSyncTracker";

export {
  type ComposerCatalogController,
  type ComposerCatalogControllerOptions,
  type FileMentionCandidate,
  type LoadModelsParams,
  type LoadQuotaParams,
  type LoadSkillsParams,
  type ModelCatalogSnapshot,
  type PermissionUpdateResult,
  type PromptOptimizationOutcome,
  type QuotaUsageSnapshot,
  type ScheduledMessageItem,
  type SkillCatalogEntry,
  type SkillCatalogSnapshot,
  createComposerCatalogController,
} from "./composerCatalogController";

export type ComposerDraftPayload = Omit<PersistedDraftRecord, "key" | "scope" | "updatedAtMs"> & {
  readonly permissionMode?: string;
  readonly permissionBackend?: ConversationBackend;
  readonly draftFastMode?: boolean;
};

export interface ComposerSubmitDraft extends Partial<ComposerDraftPayload> {
  readonly text: string;
  readonly prompt?: string;
  readonly images?: readonly unknown[];
  readonly files?: readonly unknown[];
  readonly permissionMode?: string;
  readonly explicitPermissionMode?: string | null;
  readonly resolvedRememberedPermissionMode?: string | null;
  readonly fastMode?: boolean;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly sendMode?: "queue" | "steer";
  readonly queueOnly?: boolean;
  readonly composerDraft?: Readonly<Record<string, unknown>>;
}

export interface ClaudeProjectTrustPrompt {
  readonly instanceId: string;
  readonly instanceLabel: string;
  readonly trustPath: string;
}

export interface SubmitMessageInput {
  readonly ownerKey?: ReceiptOwnerKey;
  readonly creating: boolean;
  readonly threadId?: string | null;
  readonly projectId?: string;
  readonly backend: ConversationBackend;
  readonly instanceId?: string;
  readonly draft: ComposerSubmitDraft;
  readonly clientUserMessageId?: string;
  readonly prepareAsync?: () => Promise<boolean>;
  readonly requireClaudeProjectTrust?: boolean;
  readonly confirmClaudeProjectTrust?: (info: ClaudeProjectTrustPrompt) => Promise<boolean>;
  readonly isSidePanel?: boolean;
  readonly readLiveRunningState?: (threadId: string) => boolean | "unknown";
  readonly capabilities?: Readonly<Record<string, boolean | undefined>>;
  readonly viewRoot?: Element | null;
  readonly fastSaving?: boolean;
  readonly permissionsSaving?: boolean;
  readonly instanceEnabled?: boolean;
  readonly checkInstanceEnabled?: (instanceId: string) => unknown;
  readonly editingQueued?: boolean;
  readonly editingMessage?: boolean;
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly attachmentsLoading?: boolean;
  readonly quotaLimited?: boolean;
  readonly stagedImageConversionNote?: string;
  readonly rememberedNewChat?: {
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly permissionMode?: string;
  } | null;
  readonly loadCodexCreationDefaults?: (force?: boolean) => Promise<unknown>;
  readonly loadModelsForCreate?: (opts: {
    readonly includeAvailable: boolean;
    readonly allowStaleCache: boolean;
  }) => Promise<{ readonly models?: readonly unknown[]; readonly defaultModel?: string; readonly loadedAt?: number } | readonly unknown[] | null | undefined>;
  readonly resolveCreationSelections?: (ctx: {
    readonly defaults?: unknown;
    readonly catalog?: unknown;
  }) => { readonly model?: string; readonly reasoningEffort?: string; readonly permissionMode?: string } | null | undefined;
  readonly loadPermissionsForCreate?: (instanceId: string) => Promise<Record<string, unknown> | null | undefined>;
  readonly isCreationContextCurrent?: () => boolean;
  readonly configuredSendMode?: "queue" | "steer";
  readonly goalSupported?: boolean;
  readonly goalBlockReason?: string;
  /** 服务端确认受理（completed / queued）后、释放发送活动锁之前同步调用：用于先清空已提交草稿并在新建会话时启动切入加载，消除“发送中 → 未发送上箭头 → 执行中”回闪。 */
  readonly onAccepted?: (info: {
    readonly status: "completed" | "queued";
    readonly action: SubmitMessageOutcome["action"];
    readonly threadId: string | null;
    readonly turnId: string | null;
    readonly messageId: string | null;
    readonly isQueued: boolean;
    /** 服务端在 create 回包中直接确认的初始会话权限模式（如实例默认 bypassPermissions），供切入交接快照零闪回保真。 */
    readonly permissionMode?: string | null;
  }) => void | Promise<unknown>;
}

export interface SubmitMessageOutcome {
  readonly status: "completed" | "queued" | "pending" | "unknown" | "failed" | "cancelled";
  readonly action: "send" | "create" | "setGoal" | "createScheduledMessage";
  readonly disposition: SendDisposition;
  readonly receiptId: string;
  readonly clientMessageId: string;
  readonly threadId: string | null;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly permissionMode?: string | null;
  readonly steeringFallback?: boolean;
  readonly error?: string;
  readonly errorName?: string;
  readonly notSubmitted?: boolean;
  readonly recoveryId?: string;
  readonly inlineError?: boolean;
  readonly backendAuthRequired?: boolean;
  readonly suppressNotice?: boolean;
  readonly submittedPayload?: Readonly<Record<string, unknown>>;
}

export interface AgyOnboardingFailureDetail {
  readonly message: string;
  readonly onboardingCommand: string;
  readonly instanceLabel: string;
}

export interface StopGenerationOptions {
  readonly backend?: ConversationBackend;
  readonly bindingEpoch?: number;
  readonly getBindingEpoch?: () => number;
  readonly getCurrentThreadId?: () => string | null;
  readonly reloadThread?: (threadId: string) => Promise<unknown>;
  readonly onAfterStop?: (threadId: string) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly compacting?: boolean;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly deleting?: boolean;
  readonly ownedElsewhere?: boolean;
  readonly closed?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly onFlushStreamPacer?: () => void;
}

export interface SaveAbortedMessageEditInput {
  readonly threadId: string;
  readonly text: string;
  readonly originalText: string;
  readonly quotes?: readonly unknown[];
  readonly originalQuotes?: readonly unknown[];
  readonly draftText?: string;
  readonly skills?: readonly unknown[];
  readonly fileMentions?: readonly unknown[];
  readonly inlineQuotes?: readonly unknown[];
  readonly reason?: string;
}

/**
 * 停止进行中暂禁消息编辑按钮门控（单源判定）。
 * 按 6072e9be6 恢复（LP-0288）：旧位置 assets/harness/features/composer/session-send-controller.js:2248-2250,2283-2286
 */
export function canEditMessagesForActivity(input: { readonly readOnly?: boolean; readonly stopping?: boolean; readonly threadReady?: boolean }): boolean {
  return input.readOnly !== true && input.stopping !== true && input.threadReady !== false;
}

export interface ExtendedFailedInputRecoveryRecord extends FailedInputRecoveryRecord {
  readonly sessionRecovery?: boolean;
  readonly recoveryReason?: string;
}

export interface FailedRecoveryBannerCandidate {
  readonly action?: string;
  readonly recoveryReason?: string;
}

export interface CanRestoreFailedRecoveryInput {
  readonly allowCreating: boolean;
  readonly isComposerEmpty: boolean;
  readonly readOnly?: boolean;
  readonly attachmentsLoading?: boolean;
  readonly sending?: boolean;
  readonly stopping?: boolean;
  readonly busy?: boolean;
  readonly hasPending?: boolean;
  readonly editing?: boolean;
  readonly restoring?: boolean;
}

export interface RestoreFailedRecoveryInput {
  readonly record: ExtendedFailedInputRecoveryRecord;
  readonly currentDraft: ComposerDraftPayload;
  readonly allowCreating: boolean;
  readonly onApplyDraft: (draft: ComposerDraftPayload) => void;
  readonly onError?: (message: string) => void;
}

export interface RestoreFailedRecoveryOutcome {
  readonly status: "restored" | "blocked_non_empty" | "cancelled";
}

// 用户明确要求移除“排队消息已在其他操作中完成”提示，不再渲染任何 queue-edit-ended 恢复横幅。（LP-0522 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0522 / LP-0261）：旧位置 assets/harness/features/composer/session-aux-controller.js:611-626
export function describeFailedRecoveryBanner(record: FailedRecoveryBannerCandidate | null | undefined, isComposerEmpty: boolean): string | null {
  if (!record || record.recoveryReason === "queue-edit-ended") return null;
  if (record.action === "editMessage") {
    return isComposerEmpty
      ? "上次历史编辑未完成，修改文字已保留；恢复后请核对当前历史和原附件。"
      : "上次历史编辑未完成，修改文字已保留；清空当前输入后可恢复，当前草稿不会被覆盖。";
  }
  return isComposerEmpty
    ? "上次发送失败，原文字、Skill 和图片已保留，可恢复到输入框。"
    : "上次发送失败，原输入已保留；清空当前输入后可恢复，当前内容不会被覆盖。";
}

// 按 6072e9be6 恢复（LP-0522 / LP-0261）：旧位置 assets/harness/features/composer/session-aux-controller.js:636-646
export function canRestoreFailedRecovery(input: CanRestoreFailedRecoveryInput): boolean {
  if (input.readOnly || input.attachmentsLoading || input.sending || input.stopping || input.busy || input.hasPending || input.editing || input.restoring) {
    return false;
  }
  if (input.allowCreating && !input.isComposerEmpty) return false;
  return true;
}

export function isComposerDraftEmpty(draft: Partial<ComposerDraftPayload> | null | undefined): boolean {
  if (!draft) return true;
  return (
    !(typeof draft.text === "string" && draft.text.trim().length > 0) &&
    !(validScheduledAt(draft.scheduledAtMs) !== null && draft.compactMode === true) &&
    (draft.fileMentions?.length ?? 0) === 0 &&
    (draft.skills?.length ?? 0) === 0 &&
    (draft.inlineQuotes?.length ?? 0) === 0 &&
    (draft.quotes?.length ?? 0) === 0 &&
    (draft.attachments?.length ?? 0) === 0 &&
    draft.goalMode !== true
  );
}

function isMatchingRecoveryDraft(current: ComposerDraftPayload, target: ComposerDraftPayload): boolean {
  return (
    current.text === target.text &&
    current.goalMode === target.goalMode &&
    Boolean(current.compactMode) === Boolean(target.compactMode) &&
    JSON.stringify(current.skills ?? []) === JSON.stringify(target.skills ?? []) &&
    JSON.stringify(current.fileMentions ?? []) === JSON.stringify(target.fileMentions ?? []) &&
    JSON.stringify(current.inlineQuotes ?? []) === JSON.stringify(target.inlineQuotes ?? []) &&
    JSON.stringify(current.quotes ?? []) === JSON.stringify(target.quotes ?? []) &&
    JSON.stringify(current.attachments ?? []) === JSON.stringify(target.attachments ?? [])
  );
}

/** 慢回执（pending -> completed）结案核对实时草稿是否仍与当初提交一致，避免误清等待期间用户新改写的内容。 */
export function isMatchingSubmittedPendingDraft(
  current: ComposerDraftPayload | null | undefined,
  submitted: Partial<ComposerDraftPayload> | null | undefined,
): boolean {
  if (!current || !submitted) return false;
  return (
    current.text === (submitted.text ?? "") &&
    Boolean(current.goalMode) === Boolean(submitted.goalMode) &&
    (current.scheduledAtMs ?? null) === (submitted.scheduledAtMs ?? null) &&
    Boolean(current.scheduledAtMs && current.compactMode) === Boolean(submitted.scheduledAtMs && submitted.compactMode) &&
    JSON.stringify(current.skills ?? []) === JSON.stringify(submitted.skills ?? []) &&
    JSON.stringify(current.fileMentions ?? []) === JSON.stringify(submitted.fileMentions ?? []) &&
    JSON.stringify(current.inlineQuotes ?? []) === JSON.stringify(submitted.inlineQuotes ?? []) &&
    JSON.stringify(current.quotes ?? []) === JSON.stringify(submitted.quotes ?? []) &&
    JSON.stringify(serializeComposerImagesPayload(current.attachments)) === JSON.stringify(serializeComposerImagesPayload(submitted.attachments)) &&
    JSON.stringify(serializeComposerFilesPayload(current.attachments)) === JSON.stringify(serializeComposerFilesPayload(submitted.attachments))
  );
}

export interface ComposerRecoveryStoreLike {
  readonly activate: (scope: string, options?: { readonly replace?: boolean }) => Promise<unknown>;
  readonly put: (scope: string, values: Array<{ readonly kind: string; readonly id: string; readonly value: unknown }>) => Promise<unknown>;
  readonly remove: (scope: string, kind: string, id: string) => Promise<unknown>;
}

export interface ComposerReceiptEvent {
  readonly kind: "post_settled" | "post_unknown" | "send_settled" | "send_404_confirmed" | "queue_completed" | "queue_failed" | "steer_404_confirmed";
  readonly action?: string;
  readonly completed?: boolean;
  readonly queued?: boolean;
  readonly deliveryState?: string;
  readonly payload?: unknown;
  readonly result?: unknown;
  readonly confirmed?: unknown;
  readonly editHandoff?: unknown;
  readonly editFailedAfterRevert?: boolean;
}

export interface ComposerQueueReceiptHooks {
  readonly confirmQueuedSteerDisplay?: (threadId: string, messageId: string, result: unknown, ownerKey?: ReceiptOwnerKey) => void;
  readonly applyWithdrawnQueuedMessageDraft?: (
    threadId: string,
    result: unknown,
    opts?: { readonly fallbackDraft?: unknown; readonly interactive?: boolean },
  ) => unknown;
  readonly applyQueueReorderResult?: (threadId: string, result: unknown, readVersion?: number) => void;
  readonly reloadQueue?: (threadId: string) => Promise<unknown>;
  readonly checkQueuedMessageEdit?: (threadId: string, editId: string) => Promise<{ readonly operationPending?: boolean } | null | undefined>;
  readonly completeQueuedEditAction?: (action: string, payload: { readonly threadId: string; readonly editId?: string }, result: unknown) => void;
  readonly finishQueuedMessageEdit?: (edit: unknown) => void;
}

export interface ComposerRuntimeHooks {
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onReceiptEvent?: (threadId: string | null, event: ComposerReceiptEvent) => void | Promise<void>;
  readonly onClearThreadUnread?: (threadId: string, scope: string) => void;
  readonly onSelectCreatedThread?: (threadId: string) => Promise<unknown> | unknown;
  /** 慢回执（pending -> completed）结案时通知宿主清理仍匹配的实时输入区草稿与附件。 */
  readonly onClearSubmittedDraft?: (params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly action: string;
    readonly threadId: string | null;
    readonly creating: boolean;
    readonly submittedDraft?: Partial<ComposerDraftPayload> | null;
    readonly stalePreSendDraft?: PersistedDraftRecord | null;
  }) => void;
  // 按 6072e9be6 恢复（LP-0258）：旧位置 scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3373-3488
  // 慢创建回执完成或首轮失败已建出 threadId 时，核对当前视图是否仍停留或切回原新建目标，防止切到其他项目/会话时误强切。
  readonly isCreationTargetInView?: (target: {
    readonly projectId?: string | null;
    readonly backend?: string | null;
    readonly instanceId?: string | null;
  }) => boolean;
  readonly onReloadThread?: (threadId: string, opts?: { readonly force?: boolean }) => Promise<unknown> | unknown;
  readonly onApplyAcceptedMessageEdit?: (params: {
    readonly threadId: string;
    readonly turnId?: string | null;
    readonly messageId?: string | null;
    readonly prompt?: string;
    readonly quotes?: readonly unknown[] | null;
    readonly clientUserMessageId?: string | null;
    readonly result?: unknown;
  }) => { readonly applied?: boolean; readonly rendered?: boolean; readonly needsFullSelect?: boolean } | null | undefined;
  readonly onCancelMessageEdit?: (threadId?: string) => void;
  readonly onApplyGoalComposerReceipt?: (
    record: PendingReceiptEntry,
    receipt: { readonly state: string; readonly result?: unknown },
    opts?: { readonly allowSelection?: boolean },
  ) => Promise<"pending" | "succeeded" | "failed" | "unknown" | void> | "pending" | "succeeded" | "failed" | "unknown" | void;
  /** 按 6072e9be6 恢复（LP-0521 / LP-0572）：旧位置 draft-restore.js:440-486，槽位可安全回填时直接恢复草稿至输入框并清掉冗余恢复条 */
  readonly onAutoRestoreDraft?: (
    threadId: string | null,
    draft: ComposerDraftPayload,
    record: ExtendedFailedInputRecoveryRecord,
  ) => Promise<boolean | "applied" | "inactive" | "blocked"> | boolean | "applied" | "inactive" | "blocked";
  /** 预提交 recoveryStore 检测到跨页换授权（RecoveryAuthorizationError）时同步通知宿主重拉 /api/session 自愈。 */
  readonly onAuthorizationChanged?: () => void;
  readonly queueHooks?: ComposerQueueReceiptHooks;
}

export interface ExternalDraftStorageChangeEvent {
  readonly clearedAll: boolean;
  readonly storageKey: string | null;
  readonly draftKey: string | null;
  readonly scope: string;
  readonly record: PersistedDraftRecord | null;
}

export interface StorageEventTargetLike {
  readonly addEventListener: (type: "storage", listener: (event: StorageEvent) => void) => void;
  readonly removeEventListener: (type: "storage", listener: (event: StorageEvent) => void) => void;
}

export interface ComposerControllerOptions extends ComposerCatalogControllerOptions, ComposerRuntimeHooks {
  readonly sidebarStore?: SidebarStoreHook;
  readonly draftBacking?: DraftPersistenceBacking;
  readonly sessionStorage?: SimpleStorageLike | null;
  readonly storageEventTarget?: StorageEventTargetLike | null;
  readonly recoveryStore?: ComposerRecoveryStoreLike | null;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
  readonly catalog?: ComposerCatalogController;
  readonly onAgyOnboardingFailure?: (threadId: string, detail: AgyOnboardingFailureDetail) => boolean | void;
}

type SendResultPayload = QueueSnapshotFields & {
  readonly ok?: boolean;
  readonly outcomeUnknown?: boolean;
  readonly clientUserMessageId?: string;
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly turnId?: string;
  readonly messageId?: string;
  readonly deliveryState?: string;
  readonly permissionMode?: string | null;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly queued?: boolean;
  readonly queueSyncPending?: boolean;
  readonly steeringFallback?: boolean;
  readonly errorCode?: string;
  readonly onboardingCommand?: string;
  readonly instanceLabel?: string;
  readonly message?: string;
};

// 统一三端排队判定口径（与服务端 queued / deliveryState 对齐）：
// Claude 共享会话直发回包虽附带 queuedMessages 快照，但 deliveryState 为 accepted，不得误判为排队。（LP-0073 按 6072e9be6 恢复：旧位置 assets/harness/features/queue/queue.js:477-481）
export function isQueuedSendResult(
  result:
    | { readonly queued?: boolean; readonly deliveryState?: string; readonly queueSyncPending?: boolean; readonly queuedMessages?: unknown }
    | null
    | undefined,
): boolean {
  if (!result || typeof result !== "object") return false;
  if (result.queued === true || result.deliveryState === "queued" || result.queueSyncPending === true) return true;
  if (result.deliveryState === "accepted" || result.queued === false) return false;
  return Array.isArray(result.queuedMessages);
}

export const CLAUDE_GIVE_UP_DELAY_MS = DEFAULT_ABANDONABLE_AFTER_MS;

/**
 * 按 6072e9be6 恢复（LP-0107 / UI-006）：旧位置 assets/harness/features/composer/session-send-controller.js:828,957。
 * 提示词优化应用结果（status 进入 applied 或 optimizedText 变更）与恢复原文（status 由 applied 退回）均须重置斜杠抑制。
 */
export function shouldResetSlashSuppressionForOptimization(
  prev: { readonly status?: string; readonly optimizedText?: string } | null | undefined,
  next: { readonly status?: string; readonly optimizedText?: string } | null | undefined,
): boolean {
  const prevStatus = prev?.status;
  const nextStatus = next?.status;
  if (nextStatus === "applied" && (prevStatus !== "applied" || prev?.optimizedText !== next?.optimizedText)) {
    return true;
  }
  if (prevStatus === "applied" && nextStatus !== "applied") {
    return true;
  }
  return false;
}

export interface PendingReceiptBannerViewOptions {
  readonly backend?: ConversationBackend;
  readonly connected?: boolean;
  readonly giveUpTimeoutMs?: number;
  readonly nowMs?: number;
}

export interface PendingReceiptBannerView {
  readonly autoSettledByHarness: boolean;
  readonly showCheck: boolean;
  readonly checkDisabled: boolean;
  readonly showManual: boolean;
  readonly manualConfirmAriaLabel: string;
  readonly canGiveUp: boolean;
  readonly giveUpAriaLabel: string;
  readonly createdGoalThreadId: string | null;
  readonly displayCopy: string;
}

// 按 6072e9be6 恢复（LP-0519 / LP-0520）：旧位置 assets/harness/features/composer/session-aux-controller.js:439-570
// 统一计算待确认回执横幅的按钮显隐、离线禁用、无障碍文案及 Claude/AGY 3 分钟（180s）放弃等待门槛，防止非 Claude/AGY 或未满 180s 误显「放弃等待」。
// 进入此横幅的发送回执仅包含 status === "unknown"（正常在途 sending/pending 已由 projectPendingReceipts 拦截不展示横幅）。
export function resolvePendingReceiptBannerView(item: PendingReceiptItem, options: PendingReceiptBannerViewOptions = {}): PendingReceiptBannerView {
  const effectiveBackend = item.backend ?? options.backend;
  // 用户要求（2026-11-25、2026-12-02 扩展）：Claude 与 Antigravity 的发送/编辑由 Harness 自动结案，不显示“查回执”或“已人工确认”。（LP-0518 按 6072e9be6 恢复）
  const autoSettledByHarness = item.autoSettledByHarness ?? (!item.unavailable && (effectiveBackend === "claude" || effectiveBackend === "antigravity"));
  const showCheck = item.showCheckButton ?? (!item.unavailable && !autoSettledByHarness);
  const checkDisabled = item.checkDisabled === true || options.connected === false;
  const showManual = item.showManualConfirmButton ?? !autoSettledByHarness;
  const manualConfirmAriaLabel = item.manualConfirmAriaLabel ?? (item.useGoalManualResolve ? "在本机核对后解除目标提交锁定" : "确认检查会话后解除锁定");
  const thresholdMs = options.giveUpTimeoutMs ?? CLAUDE_GIVE_UP_DELAY_MS;
  const nowMs = options.nowMs ?? Date.now();
  // 按 6072e9be6 恢复（LP-0290 / LP-0519 / LP-0520）：等待满 180s 时向 Claude/AGY 开放「放弃等待」
  const canGiveUp =
    autoSettledByHarness && typeof item.createdAtMs === "number" && Number.isFinite(item.createdAtMs) && nowMs - item.createdAtMs >= thresholdMs;
  const createdGoalThreadId =
    !item.unavailable && typeof item.createdGoalThreadId === "string" && item.createdGoalThreadId.trim() ? item.createdGoalThreadId.trim() : null;
  const displayCopy = item.bannerText ? item.bannerText : `消息发送结果待核对（不会自动重发）：${item.text}`;
  return {
    autoSettledByHarness,
    showCheck,
    checkDisabled,
    showManual,
    manualConfirmAriaLabel,
    canGiveUp,
    giveUpAriaLabel: "放弃等待并把输入恢复到输入框，不会重发；若消息其实已送达，再次发送会重复",
    createdGoalThreadId,
    displayCopy,
  };
}

export interface DecoratePendingReceiptsContext {
  readonly allowCreating: boolean;
  readonly fullGoalControls: boolean;
  readonly currentThreadId: string | null;
  readonly connected: boolean;
}

// 按 6072e9be6 恢复（LP-0519）：旧位置 assets/harness/features/composer/session-aux-controller.js:471-521
// 补充离线禁用「查回执」、目标已创建会话的「打开已创建会话」入口，以及主会话 fullGoalControls 的「已人工核对」专属核对标记。
export function decoratePendingReceiptItems(
  items: readonly PendingReceiptItem[],
  pending:
    | (PendingReceiptEntry & { readonly goalSubmission?: unknown; readonly result?: unknown; readonly payload?: Record<string, unknown> | null })
    | null
    | undefined,
  context: DecoratePendingReceiptsContext,
): PendingReceiptItem[] {
  const action = pending?.action ?? "send";
  const payload = pending?.payload ?? { threadId: pending?.threadId ?? undefined, goalMode: pending?.goalMode === true };
  const pendingGoal = Boolean(pending && (pending.goalMode === true || goalComposerAction(action, payload)));
  const isQueuedEdit = Boolean(pending && queuedEditActions.has(action));
  const rawGoalThreadId = pending && context.allowCreating && pendingGoal ? goalRecordThreadId(pending) : null;
  const createdGoalThreadId =
    typeof rawGoalThreadId === "string" && rawGoalThreadId.trim() && rawGoalThreadId.trim() !== context.currentThreadId ? rawGoalThreadId.trim() : null;

  return items.map(item => {
    if (item.kind === "instance_disabled" || item.kind === "failed_recovery") return item;
    const unavailable = item.unavailable === true;
    const useGoalManualResolve = Boolean(pendingGoal && !unavailable && context.fullGoalControls);
    return {
      ...item,
      checkDisabled: !context.connected,
      createdGoalThreadId: unavailable ? null : createdGoalThreadId,
      useGoalManualResolve,
      ...(isQueuedEdit ? { showCheckButton: false, showManualConfirmButton: false } : {}),
      ...(useGoalManualResolve
        ? {
            showManualConfirmButton: true,
            manualConfirmLabel: "已人工核对",
            manualConfirmAriaLabel: "在本机核对后解除目标提交锁定",
          }
        : {
            manualConfirmAriaLabel: item.manualConfirmAriaLabel ?? "确认检查会话后解除锁定",
          }),
    };
  });
}

// 用户要求（OPT-017）：发送新消息确认受理/入队后解除手动未读保护并清除本地未读蓝点。（LP-0545 按 6072e9be6 恢复：旧位置 session-send-controller.js:2115-2118）
export function clearLocalThreadUnreadAfterSend(
  threadId: string | null | undefined,
  options: {
    readonly scope?: string;
    readonly sidebarStore?: SidebarStoreHook;
    readonly sessionStore?: typeof useSessionStore;
    readonly liveStore?: ThreadLiveStoreHook;
  } = {},
): boolean {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) return false;
  let changed = Boolean(clearThreadUnreadAfterSend(id, { scope: options.scope ?? null, pane: getMainConversationPane() }));
  if (options.sidebarStore) {
    options.sidebarStore.getState().clearManualUnreadHold(id, options.scope);
  }
  const sidebarSnap = options.sessionStore?.getState().sidebar;
  if (options.sessionStore && sidebarSnap) {
    let listChanged = false;
    const clearRow = <T extends { readonly id: string }>(item: T): T => {
      if (item.id !== id) return item;
      const rec = item as T & {
        readonly hasUnreadTurn?: boolean;
        readonly unread?: boolean;
        readonly priority?: { readonly attentionState?: string; readonly active?: boolean };
      };
      const needsUnreadClear = rec.hasUnreadTurn === true || rec.unread === true;
      const needsPriorityClear = rec.priority?.attentionState === "unread";
      if (!needsUnreadClear && !needsPriorityClear) return item;
      listChanged = true;
      return {
        ...item,
        hasUnreadTurn: false,
        unread: false,
        ...(needsPriorityClear ? { priority: { ...rec.priority, attentionState: rec.priority?.active === true ? "active" : "idle" } } : {}),
      };
    };
    const nextThreads = (sidebarSnap.threads ?? []).map(clearRow);
    const nextPinned = (sidebarSnap.pinned ?? []).map(clearRow);
    const nextProjects = (sidebarSnap.projects ?? []).map(project => ({
      ...project,
      threads: (project.threads ?? []).map(clearRow),
    }));
    if (listChanged) {
      options.sessionStore.setState(state => ({
        sidebar: state.sidebar
          ? {
              ...state.sidebar,
              threads: nextThreads,
              pinned: nextPinned,
              projects: nextProjects,
            }
          : state.sidebar,
        revision: state.revision + 1,
      }));
      changed = true;
    }
  }
  if (options.liveStore) {
    const slice = options.liveStore.getState().byThreadId[id];
    const threadRec = slice?.thread as
      | (NonNullable<typeof slice>["thread"] & {
          readonly hasUnreadTurn?: boolean;
          readonly priority?: { readonly attentionState?: string; readonly active?: boolean };
        })
      | undefined;
    const needsUnreadClear = threadRec?.hasUnreadTurn === true;
    const needsPriorityClear = threadRec?.priority?.attentionState === "unread";
    if (threadRec && (needsUnreadClear || needsPriorityClear)) {
      options.liveStore.setState(state => {
        const cur = state.byThreadId[id];
        if (!cur?.thread) return state;
        const curPriority = cur.thread.priority && typeof cur.thread.priority === "object" ? (cur.thread.priority as Readonly<Record<string, unknown>>) : null;
        return {
          byThreadId: {
            ...state.byThreadId,
            [id]: {
              ...cur,
              thread: {
                ...cur.thread,
                hasUnreadTurn: false,
                ...(curPriority?.attentionState === "unread"
                  ? { priority: { ...curPriority, attentionState: curPriority.active === true ? "active" : "idle" } }
                  : {}),
              },
            },
          },
        };
      });
      changed = true;
    }
  }
  return changed;
}

export interface ManualConfirmPendingReceiptOptions {
  readonly expectedReceiptId?: string | null;
  readonly threadId?: string | null;
  readonly targetKey?: string | null;
  readonly isOnline?: () => boolean;
  readonly getCurrentThreadId?: () => string | null;
  readonly getRecoveryGeneration?: () => number;
  readonly confirm?: (title: string, body: string, confirmLabel: string, danger: boolean) => Promise<boolean>;
  readonly onAfterUnlock?: () => void;
}

export interface GiveUpPendingReceiptOptions {
  readonly expectedReceiptId?: string | null;
  readonly threadId?: string | null;
  readonly targetKey?: string | null;
  readonly allowEdit?: boolean;
  readonly editingThreadId?: string | null;
  readonly onClearEditingMessage?: () => unknown;
  readonly onRestoreEditingMessage?: (previous: unknown) => void;
  readonly onAfterEditCleared?: () => void;
  readonly onRecoverDraft?: (pending: PendingReceiptEntry) => Promise<void> | void;
  readonly confirm?: (title: string, body: string, confirmLabel: string, danger: boolean) => Promise<boolean>;
  readonly onAfterAbandon?: () => void;
}

export interface RetryFailedTurnOptions {
  readonly ownerKey?: ReceiptOwnerKey;
  readonly online?: boolean;
  readonly instanceReady?: boolean;
  readonly readOnly?: boolean;
  readonly deletionLocked?: boolean;
  readonly deleted?: boolean;
  readonly fastSaving?: boolean;
  readonly compactionLocked?: boolean;
  readonly activeThread?: boolean;
  readonly bindingEpoch?: number;
  readonly getBindingEpoch?: () => number;
  readonly getCurrentThreadId?: () => string | null;
  readonly reloadThread?: (threadId: string) => Promise<unknown>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onClearInlineError?: (threadId: string) => void;
  readonly onAfterRetry?: (threadId: string) => void;
}

const WARM_SESSION_INTERVAL_MS = 90 * 1000;
const MAX_WARM_SESSION_CACHE = 32;

export interface WarmSessionInput {
  readonly threadId?: string | null;
  readonly backend?: ConversationBackend;
  readonly instanceId?: string | null;
  readonly projectId?: string | null;
  readonly permissionMode?: string | null;
  readonly text?: string;
  readonly creating?: boolean;
  readonly intent?: "edit";
  /** 仅限行内编辑打开（intent === "edit" 且非新建态）允许纯图片/纯引用等空正文消息在打开编辑框瞬间预热。 */
  readonly allowEmptyText?: boolean;
  readonly capabilities?: Readonly<Record<string, boolean | undefined>> | null;
}

interface ClaudeUntrustedChallenge {
  readonly instanceId?: string;
  readonly instanceLabel?: string;
  readonly trustPath?: string;
}

function extractClaudeUntrustedChallenge(candidate: unknown): ClaudeUntrustedChallenge | null {
  if (!candidate || typeof candidate !== "object") return null;
  const rec = candidate as Record<string, unknown>;
  const details = rec.details && typeof rec.details === "object" ? (rec.details as Record<string, unknown>) : null;
  const errorCode = typeof rec.errorCode === "string" ? rec.errorCode : typeof details?.errorCode === "string" ? details.errorCode : "";
  if (errorCode !== "CLAUDE_PROJECT_UNTRUSTED") return null;
  const pickStr = (key: string): string | undefined =>
    typeof rec[key] === "string" ? (rec[key] as string) : typeof details?.[key] === "string" ? (details[key] as string) : undefined;
  return {
    instanceId: pickStr("instanceId"),
    instanceLabel: pickStr("instanceLabel"),
    trustPath: pickStr("trustPath"),
  };
}

type SendCtx = {
  readonly ownerKey: ReceiptOwnerKey;
  readonly authEpoch: number;
  receiptId: string;
  readonly clientMessageId: string;
  readonly action: SubmitMessageOutcome["action"];
  readonly input: SubmitMessageInput;
  readonly threadId: string | null;
  readonly scope: string;
  disposition: SendDisposition;
  submittedPayload?: Readonly<Record<string, unknown>>;
  preSendDraftBaseline?: DraftPersistenceBaseline | null;
};

const validScheduledAt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const QUEUE_RECEIPT_ACTIONS = new Set<string>(["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"]);
const MISSING_RECOVERY_DRAFT_MESSAGE = "本地草稿暂时无法读取，原回执已保留。请恢复存储后再核对，勿重新发送。";
const NOT_DELIVERED_RECOVERY_MESSAGE = "消息没有送达，内容已保留，可以恢复后重新发送。";

function createDefaultUnrefTimer(callback: () => void, delayMs: number): unknown {
  const timer = setTimeout(callback, delayMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  return timer;
}

interface DefaultDraftBackingWithKeys extends DraftPersistenceBacking {
  readonly listKeys?: () => readonly string[];
}

function isQuotaExceededStorageError(error: unknown): boolean {
  const err = error as { readonly name?: string; readonly code?: number } | null | undefined;
  return err?.name === "QuotaExceededError" || err?.name === "NS_ERROR_DOM_QUOTA_REACHED" || err?.code === 22 || err?.code === 1014;
}

/**
 * 清理 localStorage 中不属于 keepScope 的历史废弃设备作用域 elves:drafts:v2:* 孤儿键。
 * 使用精确前缀匹配兼容含冒号或 JSON 数组字符串的作用域标识，绝不误删当前活跃作用域草稿或非草稿配置键。
 */
export function evictForeignDraftScopeKeysFromStorage(st: SimpleStorageLike | null | undefined, keepScope: string): number {
  if (!st || !keepScope || typeof st.length !== "number" || typeof st.key !== "function" || typeof st.removeItem !== "function") {
    return 0;
  }
  const nsPrefix = "elves:drafts:v2:";
  const keepDraftPrefix = `elves:drafts:v2:draft:${keepScope}:`;
  const keepRecoveriesKey = `elves:drafts:v2:recoveries:${keepScope}`;
  const staleKeys: string[] = [];
  try {
    for (let i = 0; i < st.length; i += 1) {
      const key = st.key(i);
      if (typeof key !== "string" || !key.startsWith(nsPrefix)) continue;
      if (key.startsWith(keepDraftPrefix) || key === keepRecoveriesKey) continue;
      staleKeys.push(key);
    }
    for (const staleKey of staleKeys) {
      st.removeItem(staleKey);
    }
  } catch {
    return 0;
  }
  return staleKeys.length;
}

function extractDraftScopeFromBackingKey(key: string): string | null {
  const draftPrefix = "elves:drafts:v2:draft:";
  if (key.startsWith(draftPrefix)) {
    const rest = key.slice(draftPrefix.length);
    const lastColon = rest.lastIndexOf(":");
    return lastColon > 0 ? rest.slice(0, lastColon) : null;
  }
  const recPrefix = "elves:drafts:v2:recoveries:";
  if (key.startsWith(recPrefix)) {
    const scope = key.slice(recPrefix.length);
    return scope || null;
  }
  return null;
}

function createDefaultDraftBacking(): DefaultDraftBackingWithKeys {
  const mem = new Map<string, string>();
  const st = resolveBrowserStorage("localStorage");
  const safe = <T>(fn: () => T, fb: () => T): T => {
    try {
      return fn();
    } catch {
      return fb();
    }
  };
  const readSync = (k: string): string | null =>
    safe(
      () => (st ? st.getItem(k) : (mem.get(k) ?? null)),
      () => mem.get(k) ?? null,
    );
  return {
    get: readSync,
    peekSync: k => ({ hit: true, value: readSync(k) }),
    set: (k, v) => {
      // 保留真实存储异常（如磁盘满/隐私模式/失败恢复故障注入），使 saveFailedRecovery 能正常降级 sessionStorage
      // 并在两层持久化均失败时抛给调用方维持 failed 态，绝不静默吞错写入内存 Map。（fix4 G1-E：LP-0037）
      if (st) {
        try {
          st.setItem(k, v);
        } catch (error) {
          const curScope = isQuotaExceededStorageError(error) ? extractDraftScopeFromBackingKey(k) : null;
          if (curScope && evictForeignDraftScopeKeysFromStorage(st, curScope) > 0) {
            st.setItem(k, v);
            return;
          }
          throw error;
        }
      } else {
        mem.set(k, v);
      }
    },
    remove: k =>
      safe(
        () => (st?.removeItem ? st.removeItem(k) : void mem.delete(k)),
        () => void mem.delete(k),
      ),
    listKeys: () =>
      safe(
        () => {
          if (st && typeof st.length === "number" && typeof st.key === "function") {
            const keys: string[] = [];
            for (let i = 0; i < st.length; i += 1) {
              const k = st.key(i);
              if (typeof k === "string") keys.push(k);
            }
            return keys;
          }
          return [...mem.keys()];
        },
        () => [...mem.keys()],
      ),
  };
}

// 按 6072e9be6 恢复（LP-0790）：旧位置 assets/harness/skill-path.js:222-226 & features/composer/drafts.js:555
const activeFastSavingCounts = new Map<string, number>();
const activePermissionSavingCounts = new Map<string, number>();
const composerSavingListeners = new Set<() => void>();

function bumpSavingCounter(map: Map<string, number>, key: string, delta: 1 | -1): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function notifyComposerSavingState(): void {
  for (const listener of composerSavingListeners) listener();
}

// 按 6072e9be6 恢复（LP-0081）：旧位置 assets/harness/features/composer/session-send-controller.js:1520-1527
// 暴露 Fast / 权限保存中单源只读状态，供 PromptComposer 与 composerController 同步拦截点击及快捷键提交。
export function isThreadFastSaving(threadId?: string | null): boolean {
  const key = typeof threadId === "string" ? threadId.trim() : "";
  return key ? (activeFastSavingCounts.get(key) ?? 0) > 0 : false;
}

export function isThreadPermissionsSaving(threadId?: string | null): boolean {
  const key = typeof threadId === "string" ? threadId.trim() : "";
  return key ? (activePermissionSavingCounts.get(key) ?? 0) > 0 : false;
}

export function subscribeComposerSavingState(listener: () => void): () => void {
  composerSavingListeners.add(listener);
  return () => {
    composerSavingListeners.delete(listener);
  };
}

function resolveComposerPaneViewRootFromDom(ownerKey: ReceiptOwnerKey, threadId: string | null): Element | null {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  if (ownerKey === MAIN_RECEIPT_OWNER_KEY) {
    return document.querySelector('[data-role="conversation-pane"][data-pane-kind="main"]');
  }
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  if (!tid) return null;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(tid) : tid.replace(/["\\]/g, "\\$&");
  return document.querySelector(`[data-role="conversation-pane"][data-pane-kind="side"][data-thread-id="${escaped}"]`);
}

function countDraftTimingAttachments(draft: ComposerSubmitDraft): { readonly imageCount: number; readonly fileCount: number } {
  const directImages = Array.isArray(draft.images) ? draft.images.length : 0;
  const directFiles = Array.isArray(draft.files) ? draft.files.length : 0;
  const attachments = Array.isArray(draft.attachments) ? draft.attachments : [];
  const attachedImages = attachments.filter(item => item.kind === "image" || item.kind === "staged-image").length;
  const attachedFiles = attachments.filter(item => item.kind === "file" || item.kind === "folder" || item.kind === "video").length;
  return {
    imageCount: Math.max(directImages, attachedImages),
    fileCount: Math.max(directFiles, attachedFiles),
  };
}

function resolveQueuedResultMessageId(res: SendResultPayload | undefined, clientMessageId: string): string {
  if (typeof res?.messageId === "string" && res.messageId) return res.messageId;
  const list = Array.isArray(res?.queuedMessages) ? res.queuedMessages : [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (
      rec.clientUserMessageId === clientMessageId ||
      (rec.submissionOptions &&
        typeof rec.submissionOptions === "object" &&
        (rec.submissionOptions as Record<string, unknown>).clientUserMessageId === clientMessageId)
    ) {
      if (typeof rec.id === "string" && rec.id) return rec.id;
    }
  }
  return "";
}

export interface RevertedEditBackfillInput {
  readonly editText: string;
  readonly originalText?: string;
  readonly editQuotes?: readonly Record<string, unknown>[];
  readonly editInlineQuotes?: readonly Record<string, unknown>[];
  readonly currentDraft: Partial<ComposerDraftPayload> | null | undefined;
}

export interface RevertedEditBackfillResult {
  readonly text: string;
  readonly inlineQuotes: readonly Record<string, unknown>[];
  readonly quotes: readonly Record<string, unknown>[];
}

// 按 6072e9be6 恢复（LP-0093 C2-0191）：旧位置 assets/harness/features/messages/message-edit.js:1301-1351
// 历史已回退但后续发送失败时，仅在主输入区完全为空（无文本、无内联胶囊、无顶部/行内引用）时安全回填编辑正文与引用，
// 并按精确 Unicode 码点 promptRange 剥离还原行内短引用芯片；主输入框已有内容或内联胶囊时绝不覆盖。
export function resolveRevertedEditComposerBackfill(input: RevertedEditBackfillInput): RevertedEditBackfillResult | null {
  const preserved = typeof input.editText === "string" ? input.editText : "";
  const preservedQuotes = Array.isArray(input.editQuotes) ? input.editQuotes.map(entry => ({ ...entry })) : [];
  const rawInline = Array.isArray(input.editInlineQuotes) ? input.editInlineQuotes : [];
  const reconciledInline = rawInline.length
    ? (reconcileInlineQuotesForPlainEdit(preserved, input.originalText ?? "", rawInline) as Record<string, unknown>[])
    : [];
  if (!preserved.trim() && preservedQuotes.length === 0 && reconciledInline.length === 0) return null;

  const cur = input.currentDraft;
  const hasText = typeof cur?.text === "string" && cur.text.trim().length > 0;
  const hasInlineToken =
    (cur?.skills?.length ?? 0) > 0 ||
    (cur?.fileMentions?.length ?? 0) > 0 ||
    (cur?.inlineQuotes?.length ?? 0) > 0 ||
    cur?.goalMode === true ||
    validScheduledAt(cur?.scheduledAtMs) !== null;
  const hasMainQuotes = (cur?.quotes?.length ?? 0) > 0;
  if (hasText || hasInlineToken || hasMainQuotes) return null;

  if (reconciledInline.length > 0) {
    // 将历史编辑中仍保留的行内短引用按精确 Unicode 码点 promptRange 剥离还原为主输入框原子芯片与 _offset。
    const trimmed = preserved.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
    const chars = [...trimmed];
    const sortedInline = [...reconciledInline].sort((a, b) => {
      const aRange = Array.isArray(a.promptRange) ? a.promptRange : [0];
      const bRange = Array.isArray(b.promptRange) ? b.promptRange : [0];
      return Number(aRange[0] ?? 0) - Number(bRange[0] ?? 0);
    });
    let plainBuf = "";
    let cursor = 0;
    const restoredInline: Record<string, unknown>[] = [];
    for (const q of sortedInline) {
      const range = Array.isArray(q.promptRange) ? q.promptRange : [-1, -1];
      const start = Number(range[0]);
      const end = Number(range[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end <= start || end > chars.length) continue;
      if (start > cursor) plainBuf += chars.slice(cursor, start).join("");
      const { promptRange: _dropRange, ...rest } = q;
      restoredInline.push({ ...rest, placement: "inline", _offset: plainBuf.length, _order: restoredInline.length });
      cursor = end;
    }
    if (cursor < chars.length) plainBuf += chars.slice(cursor).join("");
    return { text: plainBuf, inlineQuotes: restoredInline, quotes: preservedQuotes };
  }
  return { text: preserved, inlineQuotes: [], quotes: preservedQuotes };
}

// 按 6072e9be6 恢复（LP-0540）：旧位置 assets/harness/features/composer/session-send-controller.js:1530-1543
function resolvePreSendBlockNotice(guard: { readonly code?: string; readonly reason?: string }): { readonly msg: string; readonly isError: boolean } | null {
  const code = guard.code;
  if (code === ACTION_GUARD_CODES.PENDING_RECEIPT) {
    return { msg: "上次操作结果尚未确认，请先核对回执后再发送。", isError: true };
  }
  if (code === ACTION_GUARD_CODES.ATTACHMENTS_LOADING) {
    return { msg: "附件正在读取，请稍候再发送", isError: false };
  }
  if (code === ACTION_GUARD_CODES.FAST_SAVING) {
    return { msg: "正在保存 Fast 设置，请稍后再发送", isError: false };
  }
  if (code === ACTION_GUARD_CODES.PERMISSIONS_SAVING) {
    return { msg: "正在保存权限，请稍后发送", isError: false };
  }
  if (code === ACTION_GUARD_CODES.QUOTA_LIMITED) {
    return { msg: guard.reason || "当前额度受限，暂无法立即发送", isError: true };
  }
  return null;
}

// 对齐 protocol/session/capabilities.ts::backendCapability 与 composerViewModelHelpers.ts 单一事实源（LP-0541 / LP-0515）。
function hasBackendSubmitCapability(
  name: "imageInput" | "projectlessCreation",
  backend: ConversationBackend,
  caps: Readonly<Record<string, boolean | undefined>>,
): boolean {
  return resolveBackendSessionCapability(name, backend, caps);
}

// 按 6072e9be6 恢复（LP-0081）：旧位置 assets/harness/features/composer/session-send-controller.js:1693-1700
// Antigravity 发送前须剔除失效（空路径）Skill 芯片并经 composerPrompt 序列化后再执行 antigravityUnsupportedGoalControl 校验。
export function validateAntigravityGoalDraft(draft: ComposerSubmitDraft, backend: ConversationBackend): string {
  if (backend !== "antigravity") return "";
  const validSkills = normalizeDraftSkills(draft.skills, backend);
  const serialized =
    typeof draft.prompt === "string"
      ? draft.prompt
      : String(composerPrompt(draft.text ?? "", validSkills, Boolean(draft.goalMode), draft.fileMentions ?? [], draft.inlineQuotes ?? []) ?? "");
  return String(antigravityUnsupportedGoalControl(serialized, { goalMode: Boolean(draft.goalMode), backend }) ?? "");
}

// 用户要求未启用类型不可发起新输入；打开旧深链仍可查看历史，不会因此停止原生正在执行的任务。（LP-0092 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0092）：旧位置 assets/harness/features/composer/session-send-controller.js:1517-1518 & scripts/harness-core-primitives.test.mjs:2279
export function evaluateSubmitInstanceGuard(input: {
  readonly creating?: boolean;
  readonly backend?: ConversationBackend;
  readonly instanceId?: string;
  readonly instanceEnabled?: boolean;
  readonly checkInstanceEnabled?: (instanceId: string) => unknown;
  readonly hasThread?: boolean;
}): { readonly allowed: boolean; readonly code: string; readonly reason: string } {
  let enabled = true;
  if (typeof input.instanceEnabled === "boolean") {
    enabled = input.instanceEnabled !== false;
  } else {
    const targetId = typeof input.instanceId === "string" ? input.instanceId.trim() : "";
    if (targetId) {
      if (typeof input.checkInstanceEnabled === "function") {
        enabled = resolveInstanceEnabledFlag(targetId, input.checkInstanceEnabled);
      } else {
        const hasConfiguredInstances = Boolean(appearance?.sessionInstances && typeof appearance.sessionInstances === "object") || sessionInstances.length > 0;
        if (hasConfiguredInstances) {
          enabled = resolveInstanceEnabledFlag(targetId, id => sessionInstanceEnabled(id));
        }
      }
    }
  }
  const snap = buildComposerGuardSnapshot({
    connected: true,
    creating: input.creating === true,
    hasThread: input.creating === true ? false : input.hasThread !== false,
    backend: input.backend ?? "codex",
    instanceEnabled: enabled,
    hasDraft: true,
    claudeModelsReady: true,
  });
  return canSendMessage(snap);
}

// 按 6072e9be6 恢复（LP-0053）：旧位置 assets/harness/features/composer/session-send-controller.js:1805-1837 & features/conversation/compaction.js:68-86
// 压缩进行中（非新建、非目标、非定时、非队列编辑）按 compactionQueueSendReason 与服务能力 compactionQueueSend 统一拦截提交并返回含「压缩」原因文案。
export function resolveCompactionSubmitBlockReason(input: {
  readonly creating?: boolean;
  readonly threadId?: string | null;
  readonly backend?: ConversationBackend;
  readonly goalMode?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly editingQueued?: boolean;
  readonly compacting?: boolean;
  readonly compactionState?: string | null;
  readonly threadQueueCapability?: boolean;
  readonly capabilities?: Readonly<Record<string, boolean | undefined>> | null;
}): string {
  if (input.creating === true || input.goalMode === true || validScheduledAt(input.scheduledAtMs) !== null || input.editingQueued === true) {
    return "";
  }
  const tid = typeof input.threadId === "string" ? input.threadId.trim() : "";
  const isClaudeBackend = input.backend === "claude" || (Boolean(tid) && Boolean(claudeThreadId(tid)));
  const effectiveCaps = input.capabilities ?? (protocolSession?.capabilities as Record<string, boolean | undefined> | undefined);
  if (tid && compactionLocked(tid)) {
    if (input.capabilities) {
      const current = currentCompaction(tid);
      return resolveCompactionQueueBlockReason({
        isClaudeWithNativeQueue: isClaudeBackend && input.threadQueueCapability === true,
        deviceId: current.deviceId,
        currentDeviceId: protocolSession?.device?.id,
        requireKnownCurrentDevice: true,
        state: current.state,
        acknowledged: current.acknowledged,
        nativeConfirmed: current.nativeConfirmed,
        compactionQueueSendSupported: input.capabilities.compactionQueueSend === true,
      });
    }
    return String(compactionQueueSendReason(tid) || "");
  }
  if (input.compacting === true) {
    return resolveCompactionQueueBlockReason({
      isClaudeWithNativeQueue: isClaudeBackend && input.threadQueueCapability === true,
      state: input.compactionState,
      compactionQueueSendSupported: effectiveCaps?.compactionQueueSend === true,
    });
  }
  return "";
}

// 归一化发送草稿时剔除空路径失效技能项；Codex 实例统一复用 isCodexPayloadSkill 过滤命令型及跨后端技能。
function normalizeDraftSkills(skills: ComposerSubmitDraft["skills"], backend?: ConversationBackend) {
  const list = Array.isArray(skills) ? skills : [];
  if (backend === "codex") return list.filter(item => isCodexPayloadSkill(item));
  return list.filter(item => typeof item?.path === "string" && item.path.trim().length > 0);
}

function normalizeDraft(d: ComposerSubmitDraft, backend?: ConversationBackend): ComposerDraftPayload {
  const normalizedScheduledAt = validScheduledAt(d.scheduledAtMs);
  return {
    text: d.text ?? "",
    fileMentions: [...(d.fileMentions ?? [])],
    skills: normalizeDraftSkills(d.skills, backend),
    inlineQuotes: [...(d.inlineQuotes ?? [])],
    quotes: [...(d.quotes ?? [])],
    attachments: [...(d.attachments ?? [])],
    goalMode: d.goalMode === true,
    scheduledAtMs: normalizedScheduledAt,
    ...(normalizedScheduledAt !== null && d.compactMode === true ? { compactMode: true } : {}),
    ...(d.queueInsertBeforeIds ? { queueInsertBeforeIds: [...d.queueInsertBeforeIds] } : {}),
    ...(typeof d.permissionMode === "string" && d.permissionMode ? { permissionMode: d.permissionMode } : {}),
    ...(d.permissionBackend ? { permissionBackend: d.permissionBackend } : {}),
    ...(typeof d.draftFastMode === "boolean" ? { draftFastMode: d.draftFastMode } : typeof d.fastMode === "boolean" ? { draftFastMode: d.fastMode } : {}),
  };
}

// 按 6072e9be6 恢复（LP-0207 / C2-0666）：旧位置 assets/harness/features/queue/sent-display.js:141-156；
// 成功直发确认后完整保留正文、本机文件/文件夹、图片（dataUrl 或 stagedImageUrl）与技能项，原生身份先到正文后到时不闪空。
export function buildConfirmedUserContent(draft: unknown, fallbackText?: string): readonly Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  const draftRec = draft && typeof draft === "object" ? (draft as Record<string, unknown>) : null;
  const promptText = typeof draftRec?.prompt === "string" ? draftRec.prompt : typeof draftRec?.text === "string" ? draftRec.text : (fallbackText ?? "");
  if (promptText) parts.push({ type: "text", text: promptText });
  const rawFiles = Array.isArray(draftRec?.files) ? (draftRec.files as readonly Record<string, unknown>[]) : [];
  const fallbackAttachments = Array.isArray(draftRec?.attachments) ? (draftRec.attachments as readonly Record<string, unknown>[]) : [];
  const fileSources =
    rawFiles.length > 0 ? rawFiles : fallbackAttachments.filter(entry => entry && (entry.kind === "file" || entry.kind === "folder" || entry.kind === "video"));
  for (const file of fileSources) {
    if (!file || typeof file !== "object") continue;
    const name = typeof file.name === "string" ? file.name : "";
    const path = typeof file.path === "string" && file.path ? file.path : name;
    if (name || path) parts.push({ type: "mention", kind: file.kind === "folder" ? "folder" : "file", name, path });
  }
  const rawImages = Array.isArray(draftRec?.images) ? (draftRec.images as readonly Record<string, unknown>[]) : [];
  const imageSources =
    rawImages.length > 0
      ? rawImages
      : fallbackAttachments.filter(entry => entry && (entry.kind === "image" || entry.kind === "staged-image" || entry.kind === "inline"));
  for (const image of imageSources) {
    if (!image || typeof image !== "object") continue;
    const url = resolveDraftImagePreviewUrl(image);
    const name = typeof image.name === "string" && image.name.trim() ? image.name.trim() : undefined;
    if (url) parts.push({ type: "image", url, ...(name ? { name } : {}) });
  }
  const rawSkills = Array.isArray(draftRec?.skills) ? (draftRec.skills as readonly Record<string, unknown>[]) : [];
  for (const skill of rawSkills) {
    if (!skill || typeof skill !== "object") continue;
    if (typeof skill.name === "string" && skill.name) {
      parts.push({ type: "skill", name: skill.name, ...(typeof skill.path === "string" ? { path: skill.path } : {}) });
    }
  }
  return parts;
}

function resolveDraftImagePreviewUrl(image: Readonly<Record<string, unknown>>): string {
  if (image.staged) return stagedImageUrl(image) ?? "";
  if (typeof image.dataUrl === "string" && image.dataUrl) return image.dataUrl;
  if (typeof image.previewUrl === "string" && image.previewUrl) return image.previewUrl;
  if (typeof image.url === "string" && image.url) return image.url;
  if (typeof image.src === "string" && image.src) return image.src;
  return "";
}

function extractDraftImagePreviewUrls(draft: unknown): readonly string[] {
  const draftRec = draft && typeof draft === "object" ? (draft as Record<string, unknown>) : null;
  if (!draftRec) return [];
  const rawImages = Array.isArray(draftRec.images) ? (draftRec.images as readonly Record<string, unknown>[]) : [];
  const fallbackAttachments = Array.isArray(draftRec.attachments) ? (draftRec.attachments as readonly Record<string, unknown>[]) : [];
  const imageSources =
    rawImages.length > 0
      ? rawImages
      : fallbackAttachments.filter(entry => entry && (entry.kind === "image" || entry.kind === "staged-image" || entry.kind === "inline"));
  const urls: string[] = [];
  for (const image of imageSources) {
    if (!image || typeof image !== "object") continue;
    urls.push(resolveDraftImagePreviewUrl(image));
  }
  return urls.some(Boolean) ? urls : [];
}

// 按 6072e9be6 恢复（LP-0177）：旧位置 assets/harness/features/composer/drafts.js:76,551-607；
// 提交时记录原始草稿快照，回执结案时通过 matchingDraft 比对原草稿与当前草稿，防止清除发送后用户显式修改的权限或文字。
export const submittedDrafts = new WeakMap<object, Readonly<Record<string, unknown>>>();

function sameOrderedListJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(Array.isArray(left) ? left : []) === JSON.stringify(Array.isArray(right) ? right : []);
}

function normalizeComparableQuotes(list: unknown): readonly Record<string, unknown>[] {
  const arr = Array.isArray(list) ? list : [];
  return serializeQuotesPayload(arr).map(entry => {
    if (!entry || typeof entry !== "object") return entry as Record<string, unknown>;
    const { id: _ignoreId, ...rest } = entry as Record<string, unknown>;
    return rest;
  });
}

function sameDraftSkills(left: readonly unknown[], right: readonly unknown[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i] as Record<string, unknown> | null | undefined;
    const b = right[i] as Record<string, unknown> | null | undefined;
    if ((a?.name ?? "") !== (b?.name ?? "") || (a?.path ?? "") !== (b?.path ?? "")) return false;
  }
  return true;
}

export function matchingDraft(
  draft: Readonly<Record<string, unknown>> | null | undefined,
  payload: Readonly<Record<string, unknown>> | null | undefined,
  submittedOverride?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (!draft || !payload) return false;
  const submitted = submittedDrafts.get(payload) ?? submittedOverride ?? undefined;
  const rawDraftSkills = Array.isArray(draft.skills) ? draft.skills : [];
  const resolvedDraftSkills = rawDraftSkills.filter(s => {
    const rec = s as { readonly unresolved?: boolean; readonly path?: unknown } | null | undefined;
    return !rec?.unresolved && typeof rec?.path === "string" && rec.path.trim().length > 0;
  });
  const draftFileMentions = Array.isArray(draft.fileMentions) ? draft.fileMentions : [];
  const draftInlineQuotes = Array.isArray(draft.inlineQuotes) ? draft.inlineQuotes : [];
  const draftQuotes = Array.isArray(draft.quotes) ? draft.quotes : [];
  const draftAttachments = Array.isArray(draft.attachments) ? (draft.attachments as readonly Record<string, unknown>[]) : [];
  const isGoal = payload.goalMode === true;
  const draftText = typeof draft.text === "string" ? draft.text : "";
  const payloadBackend: ConversationBackend =
    payload.backend === "claude" || payload.backend === "antigravity" || payload.backend === "codex" ? payload.backend : "codex";
  const typedGoal =
    !draft.goalMode && isGoal
      ? resolveTypedGoalPrefix(draftText, {
          backend: payloadBackend,
          backendGoalReady: true,
          selectedSkills: [...resolvedDraftSkills, ...draftFileMentions, ...draftInlineQuotes] as readonly { readonly _offset?: number }[],
        })
      : null;
  const effectiveDraftIsGoal = Boolean(draft.goalMode) || Boolean(typedGoal);
  const effectiveDraftText = typedGoal ? draftText.slice(typedGoal.end) : draftText;
  const effectiveDraftSkills = typedGoal
    ? (shiftTypedGoalOffsets(resolvedDraftSkills as readonly { readonly _offset?: number }[], typedGoal.end) ?? [])
    : resolvedDraftSkills;
  const effectiveFileMentions = typedGoal
    ? (shiftTypedGoalOffsets(draftFileMentions as readonly { readonly _offset?: number }[], typedGoal.end) ?? [])
    : draftFileMentions;
  const effectiveInlineQuotes = typedGoal
    ? (shiftTypedGoalOffsets(draftInlineQuotes as readonly { readonly _offset?: number }[], typedGoal.end) ?? [])
    : draftInlineQuotes;
  const validDraftSkills = effectiveDraftSkills.filter(isCodexPayloadSkill);
  const hasInlineParts = effectiveInlineQuotes.length > 0 || effectiveFileMentions.length > 0 || effectiveDraftSkills.length > 0;
  const serializedDraft = hasInlineParts
    ? serializeComposerPromptParts(
        effectiveDraftText,
        effectiveDraftSkills,
        effectiveDraftIsGoal,
        effectiveFileMentions,
        effectiveDraftIsGoal ? [] : effectiveInlineQuotes,
      )
    : { prompt: effectiveDraftText, inlineQuotesWithRanges: [] };
  const expectedPayloadQuotes = effectiveDraftIsGoal
    ? []
    : [
        ...draftQuotes.filter(q => !q || typeof q !== "object" || (q as { readonly placement?: string }).placement !== "inline"),
        ...(Array.isArray(serializedDraft.inlineQuotesWithRanges) ? serializedDraft.inlineQuotesWithRanges : []),
      ];
  const quotesMatch = (left: unknown, right: unknown): boolean =>
    JSON.stringify(normalizeComparableQuotes(left)) === JSON.stringify(normalizeComparableQuotes(right));
  const sameQueueAnchors = (left: unknown, right: unknown): boolean =>
    JSON.stringify(Array.isArray(left) && left.length > 0 ? left : null) === JSON.stringify(Array.isArray(right) && right.length > 0 ? right : null);

  if (submitted) {
    const subSkills = Array.isArray(submitted.skills) ? submitted.skills : [];
    const comparableSkills = subSkills.every(s => {
      const rec = s as { readonly unresolved?: boolean; readonly path?: unknown } | null | undefined;
      return !rec?.unresolved && typeof rec?.path === "string" && rec.path.trim().length > 0;
    })
      ? resolvedDraftSkills
      : rawDraftSkills;
    const subText = typeof submitted.text === "string" ? submitted.text : "";
    const subScheduled = submitted.scheduledMessage as { readonly withdrawalId?: unknown } | undefined;
    const draftScheduled = draft.scheduledMessage as { readonly withdrawalId?: unknown } | undefined;
    const offsetsMatch =
      JSON.stringify(comparableSkills.map(s => (s as { readonly _offset?: number } | null)?._offset ?? 0)) ===
      JSON.stringify(subSkills.map(s => (s as { readonly _offset?: number } | null)?._offset ?? 0));
    if (
      draftText !== subText ||
      !sameDraftSkills(comparableSkills, subSkills) ||
      !offsetsMatch ||
      !sameOrderedListJson(draftFileMentions, submitted.fileMentions) ||
      !sameOrderedListJson(draftInlineQuotes, submitted.inlineQuotes) ||
      !quotesMatch(draftQuotes, submitted.quotes) ||
      (draft.goalMode || null) !== (submitted.goalMode || null) ||
      Boolean(draft.scheduledAtMs && draft.compactMode) !== Boolean(submitted.scheduledAtMs && submitted.compactMode) ||
      draftScheduled?.withdrawalId !== subScheduled?.withdrawalId ||
      !sameQueueAnchors(draft.queueInsertBeforeIds, submitted.queueInsertBeforeIds)
    ) {
      return false;
    }
  } else if (payload.queueInsertBeforeIds !== undefined && !sameQueueAnchors(draft.queueInsertBeforeIds, payload.queueInsertBeforeIds)) {
    return false;
  }

  const draftPerm = typeof draft.permissionMode === "string" && draft.permissionMode ? draft.permissionMode : "configured";
  const refPermSource = submitted ?? payload;
  const refPerm = typeof refPermSource.permissionMode === "string" && refPermSource.permissionMode ? refPermSource.permissionMode : "configured";
  if (draftPerm !== refPerm) return false;

  const expectedImages = serializeComposerImagesPayload(draftAttachments);
  const expectedFiles = serializeComposerFilesPayload(draftAttachments);

  return (
    effectiveDraftIsGoal === isGoal &&
    ((draft.scheduledAtMs as number | null | undefined) || null) === ((payload.scheduledAtMs as number | null | undefined) || null) &&
    Boolean(draft.scheduledAtMs && draft.compactMode) === (payload.compact === true) &&
    serializedDraft.prompt === payload.prompt &&
    sameDraftSkills(validDraftSkills, Array.isArray(payload.skills) ? payload.skills : []) &&
    quotesMatch(expectedPayloadQuotes, payload.quotes) &&
    JSON.stringify(expectedImages) === JSON.stringify(Array.isArray(payload.images) ? payload.images : []) &&
    JSON.stringify(expectedFiles) === JSON.stringify(Array.isArray(payload.files) ? payload.files : [])
  );
}

// 按 6072e9be6 恢复（LP-0177）：旧位置 assets/harness/features/composer/session-send-controller.js:1884,1917-1934；
// 新建发送权限口径：显式/旧草稿权限优先且须属于当前后端；Claude / Antigravity 有有效记忆时恢复原选择，
// Claude 仅展示实例默认时仍传 "configured" 配置继承，避免把展示值固化为覆盖或带入其他后端权限。
export function resolveCreationPermissionModePayload(params: {
  readonly backend: ConversationBackend;
  readonly capabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly explicitDraftPermission?: string | null;
  readonly resolvedRememberedPermission?: string | null;
  readonly displayPermissionMode?: string | null;
}): string | undefined {
  if (params.capabilities && params.capabilities.sessionPermissions !== true) {
    return undefined;
  }
  const explicit =
    typeof params.explicitDraftPermission === "string" && permissionModeKnown(params.backend, params.explicitDraftPermission)
      ? params.explicitDraftPermission
      : "";
  const remembered =
    typeof params.resolvedRememberedPermission === "string" && permissionModeKnown(params.backend, params.resolvedRememberedPermission)
      ? params.resolvedRememberedPermission
      : "";
  const display = typeof params.displayPermissionMode === "string" ? params.displayPermissionMode.trim() : "";
  if (!explicit && !remembered && !display) {
    return undefined;
  }
  if (explicit) return explicit;
  if (params.backend === "claude") {
    return remembered || "configured";
  }
  if (params.backend === "antigravity") {
    // 用户要求（P0-1）：Antigravity 新建会话无显式/记忆选择时采纳当前已加载的合法实例默认展示值，
    // 权限目录尚未就绪或展示值非法时返回 undefined 交由后端读取实例默认配置，绝不硬编码降级为 "default"。
    if (remembered) return remembered;
    return display && permissionModeKnown("antigravity", display) ? display : undefined;
  }
  return remembered || display || undefined;
}

function sameClaudePerm(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  return (left === "default" || left === "manual") && (right === "default" || right === "manual");
}

function resolveIsolatedRememberedDraftPatch(
  input: SubmitMessageInput,
  loadedModelsResult: unknown,
  loadedPermsResult: Record<string, unknown> | null | undefined,
): Partial<ComposerSubmitDraft> | null {
  const remembered = input.rememberedNewChat;
  if (!input.creating || !remembered || (input.backend !== "claude" && input.backend !== "antigravity")) return null;
  const loadedObj =
    !Array.isArray(loadedModelsResult) && loadedModelsResult && typeof loadedModelsResult === "object" ? (loadedModelsResult as Record<string, unknown>) : null;
  const catalogModels = (Array.isArray(loadedModelsResult) ? loadedModelsResult : Array.isArray(loadedObj?.models) ? loadedObj.models : []) as readonly Record<
    string,
    unknown
  >[];

  let nextModel = input.draft.model;
  let nextEffort = input.draft.reasoningEffort;
  if (remembered.model && catalogModels.length > 0 && !nextModel) {
    const matched = catalogModels.find(entry => entry && (entry.model === remembered.model || entry.id === remembered.model));
    if (matched) {
      nextModel = remembered.model;
      if (remembered.reasoningEffort && !nextEffort) {
        const supported = Array.isArray(matched.supportedReasoningEfforts) ? (matched.supportedReasoningEfforts as readonly unknown[]) : null;
        const effortOk =
          !supported ||
          supported.length === 0 ||
          supported.some(item =>
            typeof item === "string"
              ? item === remembered.reasoningEffort
              : Boolean(item && typeof item === "object" && (item as Record<string, unknown>).reasoningEffort === remembered.reasoningEffort),
          );
        if (effortOk) nextEffort = remembered.reasoningEffort;
      }
    }
  }

  let resolvedRememberedPerm: string | null | undefined = input.draft.resolvedRememberedPermissionMode;
  if (remembered.permissionMode && !input.draft.explicitPermissionMode) {
    if (input.backend === "claude") {
      const supportedModes = Array.isArray(loadedPermsResult?.supportedModes)
        ? (loadedPermsResult.supportedModes as readonly unknown[]).filter((m): m is string => typeof m === "string" && m.length > 0)
        : [];
      const matchedPerm = supportedModes.find(mode => sameClaudePerm(mode, remembered.permissionMode));
      resolvedRememberedPerm = matchedPerm && permissionModeKnown("claude", matchedPerm) ? matchedPerm : null;
    } else if (permissionModeKnown("antigravity", remembered.permissionMode)) {
      resolvedRememberedPerm = remembered.permissionMode;
    }
  }

  if (
    nextModel === input.draft.model &&
    nextEffort === input.draft.reasoningEffort &&
    resolvedRememberedPerm === input.draft.resolvedRememberedPermissionMode
  ) {
    return null;
  }
  return {
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
    ...(resolvedRememberedPerm !== undefined ? { resolvedRememberedPermissionMode: resolvedRememberedPerm } : {}),
  };
}

// 按 6072e9be6 恢复（LP-0207 / C2-0654 & LP-0095 / C2-0658 & LP-0177 / C2-0659）：旧位置 assets/harness/features/composer/session-send-controller.js:1615-1695；
// Codex 新建发送在模型目录与默认设置返回后再对齐记住的模型、思考深度与权限，并将已解析的默认模型/深度/权限一并送达；开启 Fast 且未显式选模型时明确填入默认模型。
function resolvePostPreloadCreationDraft(
  input: SubmitMessageInput,
  loadedCatalog: unknown,
  defaults: unknown,
  cachedCatalog: { readonly models?: readonly unknown[]; readonly defaultModel?: string } | null | undefined,
): Partial<ComposerSubmitDraft> | null {
  if (!input.creating) return null;
  const custom = typeof input.resolveCreationSelections === "function" ? input.resolveCreationSelections({ defaults, catalog: loadedCatalog }) : null;
  const defaultsRec = defaults && typeof defaults === "object" ? (defaults as Record<string, unknown>) : null;
  const loadedObj = !Array.isArray(loadedCatalog) && loadedCatalog && typeof loadedCatalog === "object" ? (loadedCatalog as Record<string, unknown>) : null;
  const catalogModels = (
    Array.isArray(loadedCatalog)
      ? loadedCatalog
      : Array.isArray(loadedObj?.models)
        ? loadedObj.models
        : Array.isArray(cachedCatalog?.models)
          ? cachedCatalog.models
          : []
  ) as readonly Record<string, unknown>[];
  const defaultsModel = typeof defaultsRec?.model === "string" && defaultsRec.model.trim() ? defaultsRec.model.trim() : "";
  const defaultsEffort = typeof defaultsRec?.reasoningEffort === "string" && defaultsRec.reasoningEffort.trim() ? defaultsRec.reasoningEffort.trim() : "";
  const defaultsPermission = typeof defaultsRec?.permissionMode === "string" && defaultsRec.permissionMode.trim() ? defaultsRec.permissionMode.trim() : "";
  const catalogDefaultModel =
    (typeof loadedObj?.defaultModel === "string" && loadedObj.defaultModel.trim()) ||
    (typeof cachedCatalog?.defaultModel === "string" && cachedCatalog.defaultModel.trim()) ||
    defaultsModel;
  let nextModel = custom?.model ?? input.draft.model;
  let nextEffort = custom?.reasoningEffort ?? input.draft.reasoningEffort;
  let nextPermission = custom?.permissionMode ?? input.draft.explicitPermissionMode ?? input.draft.permissionMode;

  if (input.backend === "codex") {
    const remembered = input.rememberedNewChat;
    if (remembered?.model && catalogModels.length > 0) {
      const matched = catalogModels.find(entry => entry && (entry.model === remembered.model || entry.id === remembered.model));
      if (matched) {
        const defaultLike = !nextModel || nextModel === defaultsModel || nextModel === catalogDefaultModel;
        if (defaultLike) {
          nextModel = remembered.model;
          if (remembered.reasoningEffort) {
            const supported = Array.isArray(matched.supportedReasoningEfforts) ? (matched.supportedReasoningEfforts as readonly unknown[]) : null;
            const effortOk =
              !supported ||
              supported.length === 0 ||
              supported.some(item =>
                typeof item === "string"
                  ? item === remembered.reasoningEffort
                  : Boolean(item && typeof item === "object" && (item as Record<string, unknown>).reasoningEffort === remembered.reasoningEffort),
              );
            if (effortOk) nextEffort = remembered.reasoningEffort;
          }
        }
      }
    }
    if (!nextModel && defaultsModel) nextModel = defaultsModel;
    if (!nextEffort && defaultsEffort) nextEffort = defaultsEffort;
    if (!nextPermission && remembered?.permissionMode) {
      nextPermission = remembered.permissionMode;
    }
    if (!nextPermission && defaultsPermission) {
      nextPermission = defaultsPermission;
    }
    if (input.draft.fastMode === true && !nextModel && catalogDefaultModel) {
      nextModel = catalogDefaultModel;
    }
  }

  if (nextModel === input.draft.model && nextEffort === input.draft.reasoningEffort && nextPermission === input.draft.permissionMode) {
    return null;
  }
  return {
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
    ...(nextPermission !== undefined ? { permissionMode: nextPermission } : {}),
  };
}

function shiftTypedGoalOffsets<T extends { readonly _offset?: number }>(items: readonly T[] | undefined, offset: number): T[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return items ? [...items] : undefined;
  return items.map(item => ({
    ...item,
    ...(typeof item._offset === "number" ? { _offset: Math.max(0, item._offset - offset) } : {}),
  }));
}

/**
 * 按 6072e9be6 恢复（LP-0087 C2-0043/C2-0044 & LP-0405）：旧位置 assets/harness/features/composer/session-send-controller.js:1701-1739；
 * 统一解析正文 `/goal`（Codex/Claude 含 `/gooal` 容错）前缀：
 * - 不支持目标的线程（goalSupported === false）：不识别为目标模式、不剥离 `/goal` 前缀，按原文走普通发送；
 * - 支持目标但存在引用冲突、已有未完成目标或 canStartGoal 阻断时：拦截提交并保留原 `/goal` 文本不剥离；
 * - 合法目标提交时：返回剥离前缀后的新草稿副本与 `goalMode: true`（不改写调用方原 draft）。
 */
export function resolveTypedGoalSubmission(params: {
  readonly creating: boolean;
  readonly threadId: string | null;
  readonly backend: ConversationBackend;
  readonly draft: ComposerSubmitDraft;
  readonly editingQueued?: boolean;
  readonly connected: boolean;
  readonly isCompacting: boolean;
  readonly threadMeta: Readonly<Record<string, unknown>> | null;
  readonly sessionCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly goalSupported?: boolean;
  readonly goalBlockReason?: string;
  readonly isSidePanel?: boolean;
}): { readonly blocked: boolean; readonly reason?: string; readonly draft: ComposerSubmitDraft; readonly goalMode: boolean } {
  const { creating, threadId, backend, draft, editingQueued, connected, isCompacting, threadMeta, sessionCapabilities, isSidePanel } = params;
  const threadCaps = (threadMeta?.capabilities ?? null) as Readonly<Record<string, unknown>> | null;
  const derivedGoalSupported =
    !isSidePanel && (sessionCapabilities ? sessionCapabilities.goalComposer !== false : true) && (creating || threadCaps?.goalComposer !== false);
  const goalSupported = typeof params.goalSupported === "boolean" ? params.goalSupported : derivedGoalSupported;
  const hasUnfinishedGoal = !creating && Boolean(unfinishedGoal(threadMeta?.goal));
  const checkGoalGuard = () => {
    if (params.goalBlockReason) return params.goalBlockReason;
    const guard = canStartGoal(
      buildComposerGuardSnapshot({
        thread: threadMeta,
        threadId,
        connected,
        creating,
        hasThread: !creating && Boolean(threadId),
        backend,
        compacting: isCompacting,
        isSideThread: isSidePanel === true,
        supportsGoal: goalSupported,
        hasUnfinishedGoal,
      }),
    );
    return guard.allowed ? "" : guard.reason || "当前会话暂不支持设置目标";
  };

  if (draft.goalMode === true) {
    const blockReason = checkGoalGuard();
    if (blockReason) return { blocked: true, reason: blockReason, draft, goalMode: true };
    return { blocked: false, draft, goalMode: true };
  }
  if (editingQueued === true) {
    return { blocked: false, draft, goalMode: false };
  }
  const rawText = typeof draft.prompt === "string" ? draft.prompt : (draft.text ?? "");
  const typedGoal = resolveTypedGoalPrefix(rawText, {
    backend,
    backendGoalReady: goalSupported,
    selectedSkills: [...(draft.skills ?? []), ...(draft.fileMentions ?? []), ...(draft.inlineQuotes ?? [])],
    unsupportedGoalControl: (value: string) => antigravityUnsupportedGoalControl(value, { backend }),
  });
  if (!typedGoal) {
    return { blocked: false, draft, goalMode: false };
  }
  const hasQuotes = (Array.isArray(draft.quotes) && draft.quotes.length > 0) || (Array.isArray(draft.inlineQuotes) && draft.inlineQuotes.length > 0);
  if (hasQuotes) {
    return { blocked: true, reason: "目标模式暂不支持附带引用，请先清空引用或取消目标模式。", draft, goalMode: true };
  }
  const blockReason = checkGoalGuard();
  if (blockReason) {
    return { blocked: true, reason: blockReason, draft, goalMode: true };
  }
  const strippedText = rawText.slice(typedGoal.end);
  const nextDraft: ComposerSubmitDraft = {
    ...draft,
    text: typeof draft.text === "string" ? draft.text.slice(typedGoal.end) : strippedText,
    ...(typeof draft.prompt === "string" ? { prompt: strippedText } : {}),
    skills: shiftTypedGoalOffsets(draft.skills as readonly { readonly _offset?: number }[] | undefined, typedGoal.end) as ComposerSubmitDraft["skills"],
    fileMentions: shiftTypedGoalOffsets(
      draft.fileMentions as readonly { readonly _offset?: number }[] | undefined,
      typedGoal.end,
    ) as ComposerSubmitDraft["fileMentions"],
    inlineQuotes: shiftTypedGoalOffsets(
      draft.inlineQuotes as readonly { readonly _offset?: number }[] | undefined,
      typedGoal.end,
    ) as ComposerSubmitDraft["inlineQuotes"],
    goalMode: true,
    scheduledAtMs: null,
  };
  return { blocked: false, draft: nextDraft, goalMode: true };
}

function resolveActionKind(input: Pick<SubmitMessageInput, "creating" | "draft">): SubmitMessageOutcome["action"] {
  if (input.creating) return "create";
  if (input.draft.goalMode === true) return "setGoal";
  return validScheduledAt(input.draft.scheduledAtMs) !== null ? "createScheduledMessage" : "send";
}

const MAX_COMPOSER_DRAFT_ORDER = 100_000;

/**
 * 按 6072e9be6 input-content.js 构造随 send / create / createScheduledMessage 提交的 composerDraft，
 * 使排队取回与定时撤回在 Codex / Claude / Antigravity 三端均可无损还原 @file（含跨项目 projectId 与 promptRange）、
 * 行内短引用、Skill（含 _offset/_order）与顶部引用。
 */
function buildAutoComposerDraft(params: {
  readonly draft: ComposerSubmitDraft;
  readonly isGoalSubmission: boolean;
  readonly isScheduledCompact?: boolean;
  readonly serializedMentions: readonly Record<string, unknown>[];
  readonly fileMentionsWithRanges: readonly { readonly sourceIndex?: number; readonly promptRange?: readonly number[] }[];
  readonly inlineQuotesDraft: readonly Record<string, unknown>[];
  readonly topQuotes: readonly Record<string, unknown>[];
}): Record<string, unknown> {
  const text = String(params.draft.text ?? "");
  const textLen = text.length;
  const rangeBySourceIndex = new Map<number, readonly number[]>();
  for (const entry of params.fileMentionsWithRanges) {
    if (
      Number.isInteger(entry?.sourceIndex) &&
      Array.isArray(entry?.promptRange) &&
      entry.promptRange.length === 2 &&
      (entry.promptRange[1] as number) > (entry.promptRange[0] as number)
    ) {
      rangeBySourceIndex.set(entry.sourceIndex as number, entry.promptRange);
    }
  }
  const fileMentionsForDraft = params.serializedMentions.map((entry, idx) => {
    const range = rangeBySourceIndex.get(idx);
    return range ? { ...entry, promptRange: [...range] } : entry;
  });
  const skills = (Array.isArray(params.draft.skills) ? params.draft.skills : [])
    .filter(skill => typeof skill?.path === "string" && skill.path.trim().length > 0)
    .map(skill => {
      const rawOffset = (skill as { readonly _offset?: unknown })._offset;
      const rawOrder = (skill as { readonly _order?: unknown })._order;
      return {
        name: skill.name,
        path: skill.path,
        _offset: typeof rawOffset === "number" && Number.isFinite(rawOffset) ? Math.max(0, Math.min(textLen, rawOffset)) : 0,
        ...(typeof rawOrder === "number" && Number.isSafeInteger(rawOrder) && rawOrder >= 0 && rawOrder <= MAX_COMPOSER_DRAFT_ORDER
          ? { _order: rawOrder }
          : {}),
      };
    });
  return {
    text,
    skills,
    ...(params.isScheduledCompact ? { compact: true } : {}),
    ...(fileMentionsForDraft.length > 0 ? { fileMentions: fileMentionsForDraft } : {}),
    ...(!params.isGoalSubmission && params.inlineQuotesDraft.length > 0 ? { inlineQuotes: params.inlineQuotesDraft } : {}),
    ...(!params.isGoalSubmission && params.topQuotes.length > 0 ? { quotes: params.topQuotes } : {}),
  };
}

function buildSubmitPayload(
  input: SubmitMessageInput,
  disposition: SendDisposition,
  clientMessageId: string,
  trustOverride?: { readonly trustProject: true; readonly expectedProjectPath: string } | null,
): Record<string, unknown> {
  const { draft, creating, backend, instanceId, projectId } = input;
  const { model, reasoningEffort } = draft;
  // 用户提交草稿经 PromptComposer 仅携带 `draft.attachments`，统一复用单源序列化函数生成符合后端严格字段白名单的 `images` / `files`；
  // 显式传入非空 `draft.images` / `draft.files` 时保持向后兼容优先透传。
  const images = Array.isArray(draft.images) && draft.images.length > 0 ? draft.images : serializeComposerImagesPayload(draft.attachments);
  const files = Array.isArray(draft.files) && draft.files.length > 0 ? draft.files : serializeComposerFilesPayload(draft.attachments);
  const effectiveCapsForPerm = input.capabilities ?? (protocolSession?.capabilities as Record<string, boolean | undefined> | undefined);
  // 用户要求（P0-2，对齐 v0.1.3 session-send-controller.js:1613-1625）：
  // 仅新建会话（creating === true）在 create 载荷中传递 permissionMode；
  // 已有会话（普通直发、运行中引导、排队）严禁透传 UI 展示层派生的 draft.permissionMode，
  // 防止刚切换会话 thread 未就绪或 handover 间隙由兜底 "default" 覆写后端已持久化的权限模式；
  // 已有会话权限变更统一由独立的 /api/action/setPermissions 接口控制。
  const permissionMode = creating
    ? resolveCreationPermissionModePayload({
        backend,
        capabilities: effectiveCapsForPerm,
        explicitDraftPermission: draft.explicitPermissionMode,
        resolvedRememberedPermission: draft.resolvedRememberedPermissionMode,
        displayPermissionMode: draft.permissionMode,
      })
    : undefined;
  const action = resolveActionKind(input);
  // 按 6072e9be6 恢复（LP-0597）：旧位置 assets/harness/features/goal/composer-submission.js & session-send-controller.js
  // 新建会话开启目标模式时 action==="create"，仍须保留 goalMode:true，避免服务端将目标创建降级为普通会话创建。
  const isGoalSubmission = draft.goalMode === true || action === "setGoal";
  // 按 6072e9be6 恢复（LP-0790）：旧位置 assets/harness/features/composer/session-send-controller.js:1944
  // 对齐 Codex App：发送载荷统一复用 skill-path.js::isCodexPayloadSkill 过滤空路径、命令型及非 Codex 后端 Skill。
  const skills = backend === "codex" ? (draft.skills ?? []).filter(isCodexPayloadSkill).map(({ name, path }) => ({ name, path })) : [];
  const textLen = String(draft.text ?? "").length;
  const serializedMentions = (Array.isArray(draft.fileMentions) ? draft.fileMentions : [])
    .map(entry => serializeFileMentionDraftEntry(entry, textLen))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .slice(0, MAX_FILE_MENTIONS);
  const inlineQuotesDraft =
    !isGoalSubmission && Array.isArray(draft.inlineQuotes)
      ? draft.inlineQuotes
          .map(entry => serializeInlineQuoteDraftEntry(entry, textLen))
          .filter((entry): entry is Record<string, unknown> => Boolean(entry))
          .slice(0, MAX_INLINE_QUOTES)
      : [];
  const hasInlineParts = (draft.inlineQuotes?.length ?? 0) > 0 || (draft.fileMentions?.length ?? 0) > 0 || (draft.skills?.length ?? 0) > 0;
  let promptText = draft.prompt ?? draft.text;
  let inlineQuotesWithRanges: readonly Record<string, unknown>[] = [];
  let fileMentionsWithRanges: readonly { readonly sourceIndex?: number; readonly promptRange?: readonly number[] }[] = [];
  if (draft.prompt === undefined && hasInlineParts) {
    // 统一走 prompt-serializer 序列化行内短引用、@file 与 Skill 芯片，生成后端校验所需的精确 Unicode 码点 promptRange。
    const serialized = serializeComposerPromptParts(draft.text, draft.skills ?? [], isGoalSubmission, serializedMentions, inlineQuotesDraft);
    promptText = serialized.prompt;
    inlineQuotesWithRanges = Array.isArray(serialized.inlineQuotesWithRanges) ? serialized.inlineQuotesWithRanges : [];
    fileMentionsWithRanges = Array.isArray(serialized.fileMentionsWithRanges) ? serialized.fileMentionsWithRanges : [];
  }
  const topQuotes = (draft.quotes ?? []).filter(item => !item || typeof item !== "object" || (item as { readonly placement?: string }).placement !== "inline");
  const topQuotesPayload = !isGoalSubmission ? serializeQuotesPayload(topQuotes) : [];
  const mergedQuotes = serializeQuotesPayload([...topQuotesPayload, ...inlineQuotesWithRanges]);
  const quotes = mergedQuotes.length > 0 ? mergedQuotes : undefined;
  const sendAtMs = action === "createScheduledMessage" ? validScheduledAt(draft.scheduledAtMs) : null;
  const isSend = action === "send";
  const sendMode = isSend ? (draft.sendMode ?? (draft.queueOnly === true || disposition === "enqueue" ? "queue" : undefined)) : undefined;
  const effectiveCaps = input.capabilities ?? (protocolSession?.capabilities as Record<string, boolean | undefined> | undefined);
  // 用户要求（2026-12-10）：排队取回的普通草稿在普通发送重新进入队列时按锚点插回原队列位置，
  // 仅对普通 send 生效，不影响空闲直发、目标模式、定时发送或新建会话。（LP-0541 按 6072e9be6 恢复）
  const queueInsertBeforeIds =
    isSend && !creating && !isGoalSubmission && effectiveCaps?.queueInsertAnchor === true && draft.queueInsertBeforeIds?.length
      ? [...draft.queueInsertBeforeIds]
      : undefined;
  // 按 6072e9be6 恢复（LP-0542）：旧位置 assets/harness/features/composer/session-send-controller.js:1947
  // 仅非目标模式且服务端声明 capabilities.queuedDraftEditing === true 时携带 composerDraft；
  // 上层未显式构造 draft.composerDraft 时按单一真源自动组装，修复排队编辑与定时撤回丢失 @file / 引用 / Skill。
  const queuedDraftEditing = effectiveCaps?.queuedDraftEditing === true;
  const hasCrossProjectGoalMentions =
    isGoalSubmission && serializedMentions.some(entry => typeof entry.projectId === "string" && entry.projectId.trim().length > 0);
  const isScheduledCompact = action === "createScheduledMessage" && sendAtMs !== null && draft.compactMode === true;
  const resolvedComposerDraft =
    (!isGoalSubmission || hasCrossProjectGoalMentions) && queuedDraftEditing
      ? (draft.composerDraft ??
        buildAutoComposerDraft({
          draft,
          isGoalSubmission,
          isScheduledCompact,
          serializedMentions,
          fileMentionsWithRanges,
          inlineQuotesDraft,
          topQuotes: topQuotesPayload,
        }))
      : undefined;
  const optional = compactFields({
    instanceId,
    clientUserMessageId: !isGoalSubmission ? clientMessageId : undefined,
    goalMode: isGoalSubmission,
    sendAtMs,
    scheduledAtMs: sendAtMs,
    compact: isScheduledCompact ? true : undefined,
    sendMode,
    queueOnly: isSend && draft.queueOnly === true,
    queueInsertBeforeIds,
    composerDraft: resolvedComposerDraft,
    model,
    reasoningEffort,
    permissionMode,
    skills,
    quotes,
    images,
    files,
  });
  return {
    prompt: promptText,
    ...(creating ? { projectId: projectId ?? "", backend } : { threadId: (input.threadId ?? "").trim() }),
    ...(creating && backend === "codex" && typeof draft.fastMode === "boolean" ? { fastMode: draft.fastMode } : {}),
    ...(creating && trustOverride ? { trustProject: true, expectedProjectPath: trustOverride.expectedProjectPath } : {}),
    ...optional,
  };
}

interface ActivePromptOptimizationEntry {
  readonly controller: AbortController;
  readonly onCancel?: () => void;
  requestId?: string;
  cancelled: boolean;
}

const RECOVERY_AUTH_CHANGED_SUBMIT_NOTICE = "授权已在其他页面更换，正在同步最新连接状态，请稍后重试。";

// 用户要求（AC-R2-10）：预提交 recoveryStore 阶段遇到 RecoveryAuthorizationError、设备授权已更换或大草稿落盘阻断时，
// 优雅返回标准失败 SubmitMessageOutcome（notSubmitted: true）而非抛出未捕获异常，确保输入框草稿保留、showNotice 弹出且触发重连自愈。
function buildRecoveryStageFailedOutcome(
  base: Pick<SubmitMessageOutcome, "action" | "disposition" | "receiptId" | "clientMessageId" | "threadId">,
  recoveryStageError: unknown,
  onAuthorizationChanged?: () => void,
): SubmitMessageOutcome {
  const errObj = recoveryStageError as { readonly name?: string; readonly message?: string } | null | undefined;
  const errorName = typeof errObj?.name === "string" && errObj.name ? errObj.name : undefined;
  if (errorName === "RecoveryAuthorizationError") {
    onAuthorizationChanged?.();
  }
  const error =
    errorName === "RecoveryAuthorizationError"
      ? RECOVERY_AUTH_CHANGED_SUBMIT_NOTICE
      : typeof errObj?.message === "string" && errObj.message.trim()
        ? errObj.message.trim()
        : "草稿和回执保存失败，操作未提交。";
  return {
    ...base,
    status: "failed",
    error,
    notSubmitted: true,
    ...(errorName ? { errorName } : {}),
  };
}

class ComposerControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly sidebarStore: SidebarStoreHook;
  private readonly draftBacking: DefaultDraftBackingWithKeys;
  private readonly draftAdapter;
  private readonly trackedDraftKeys = new Map<string, Set<string>>();
  private readonly customSessionStorage: SimpleStorageLike | null | undefined;
  private readonly customRecoveryStore: ComposerRecoveryStoreLike | null | undefined;
  private readonly setTimerFn: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimerFn: (timerId: unknown) => void;
  private readonly activePromptOptimizations = new Map<string, Set<ActivePromptOptimizationEntry>>();
  private readonly activeStopTokens = new Map<string, number>();
  private readonly failedRecoveryListeners = new Set<() => void>();
  private readonly externalDraftChangeListeners = new Set<(event: ExternalDraftStorageChangeEvent) => void>();
  private readonly storageEventTarget: StorageEventTargetLike | null;
  private readonly retryTimers = new Map<string, { readonly ownerKey: ReceiptOwnerKey; readonly targetKey: string; readonly handle: unknown }>();
  private readonly inFlightPermissionLoads = new Map<string, Promise<Record<string, unknown>>>();
  private readonly warmedAt = new Map<string, number>();
  private warmedAuthEpoch: number | null = null;
  private readonly retryingTurnKeys = new Set<string>();
  private readonly sendSyncTracker: ComposerSendSyncTracker;
  // 按 6072e9be6 恢复（LP-0053 / LP-0258）：旧位置 assets/harness/features/composer/session-send-controller.js:2002-2013 & receipt-context.js:45-216
  // 主面板按目标归属键（已有会话 threadId / 新建目标 [backend, instanceId, projectId]）隔离同步防重入锁，阻断同目标连点双发同时放行跨会话并发发送。
  private readonly inFlightSubmitOwners = new Set<string>();
  private readonly inFlightSubmitReceiptIds = new Set<string>();
  private lastObservedCapabilities: Readonly<Record<string, boolean | undefined>> | null = null;
  private readonly preSendDraftBaselines = new Map<string, DraftPersistenceBaseline>();
  private readonly fastSavingCounts = new Map<string, number>();
  private readonly permissionSavingCounts = new Map<string, number>();
  private stopTokenSeq = 0;
  private disposed = false;
  private agyOnboardingFailureHandler: ((threadId: string, detail: AgyOnboardingFailureDetail) => boolean | void) | null;
  private runtimeHooks: ComposerRuntimeHooks;
  readonly catalog: ComposerCatalogController;

  constructor(options: ComposerControllerOptions) {
    this.deps = resolveRuntimeStores(options);
    this.sendSyncTracker = new ComposerSendSyncTracker(this.deps);
    this.sidebarStore = options.sidebarStore ?? useSidebarStore;
    this.draftBacking = options.draftBacking ?? createDefaultDraftBacking();
    this.customSessionStorage = options.sessionStorage;
    // 按 6072e9be6 恢复（LP-0494 / LP-0141）：向草稿与失败恢复持久化适配器透传 sessionStorage 与 getDeviceId，
    // 确保主存储不可用时降级写入 sessionStorage['elves-failed-inputs'] 并执行 256 KiB 总上限校验，同时支持授权归属校验。
    const resolvedSessionStorage = options.sessionStorage ?? resolveBrowserStorage("sessionStorage");
    this.draftAdapter = createDraftPersistenceAdapter(this.draftBacking, "elves:drafts:v2", {
      sessionStorage: resolvedSessionStorage,
      getDeviceId: () => this.currentDeviceId(),
    });
    this.customRecoveryStore = options.recoveryStore;
    this.setTimerFn = options.setTimer ?? createDefaultUnrefTimer;
    this.clearTimerFn = options.clearTimer ?? (id => clearTimeout(id as ReturnType<typeof setTimeout>));
    this.agyOnboardingFailureHandler = options.onAgyOnboardingFailure ?? null;
    this.runtimeHooks = {
      onNotice: options.onNotice,
      onReceiptEvent: options.onReceiptEvent,
      onClearThreadUnread: options.onClearThreadUnread,
      onSelectCreatedThread: options.onSelectCreatedThread,
      onClearSubmittedDraft: options.onClearSubmittedDraft,
      isCreationTargetInView: options.isCreationTargetInView,
      onReloadThread: options.onReloadThread,
      onApplyAcceptedMessageEdit: options.onApplyAcceptedMessageEdit,
      onCancelMessageEdit: options.onCancelMessageEdit,
      onApplyGoalComposerReceipt: options.onApplyGoalComposerReceipt,
      onAuthorizationChanged: options.onAuthorizationChanged,
      queueHooks: options.queueHooks,
    };
    this.catalog = options.catalog ?? createComposerCatalogController(options);
    this.storageEventTarget =
      options.storageEventTarget !== undefined
        ? options.storageEventTarget
        : typeof window !== "undefined" && typeof window.addEventListener === "function"
          ? (window as unknown as StorageEventTargetLike)
          : null;
    this.storageEventTarget?.addEventListener("storage", this.handleExternalStorageEvent);
  }

  private readonly handleExternalStorageEvent = (event: StorageEvent): void => {
    if (this.disposed) return;
    if (event.storageArea && typeof globalThis.localStorage !== "undefined" && event.storageArea !== globalThis.localStorage) {
      return;
    }
    this.syncDraftFromExternalStorage(event.key ?? null, event.newValue);
  };

  /** 同步多窗口/多标签页共享 localStorage 草稿变更：失效或刷新适配器缓存，并通知当前活跃窗口组件。 */
  syncDraftFromExternalStorage = (changedKey: string | null, newValue?: string | null): void => {
    if (this.disposed) return;
    const currentScope = this.scope() || "default";
    const synced = this.draftAdapter.invalidateFromExternalStorage?.(changedKey, newValue, currentScope);
    if (!synced?.affected) return;
    if (!synced.clearedAll && (synced.scope !== currentScope || typeof synced.key !== "string")) return;
    const detail: ExternalDraftStorageChangeEvent = {
      clearedAll: synced.clearedAll === true,
      storageKey: changedKey,
      draftKey: synced.clearedAll ? null : (synced.key ?? null),
      scope: currentScope,
      record: synced.record ?? null,
    };
    for (const listener of [...this.externalDraftChangeListeners]) {
      try {
        listener(detail);
      } catch {}
    }
  };

  subscribeExternalDraftChange = (listener: (event: ExternalDraftStorageChangeEvent) => void): (() => void) => {
    this.externalDraftChangeListeners.add(listener);
    return () => {
      this.externalDraftChangeListeners.delete(listener);
    };
  };

  setRuntimeHooks = (hooks: ComposerRuntimeHooks): void => {
    this.runtimeHooks = {
      ...this.runtimeHooks,
      ...hooks,
      ...(hooks.queueHooks ? { queueHooks: { ...this.runtimeHooks.queueHooks, ...hooks.queueHooks } } : {}),
    };
  };

  /** 订阅慢回执（202 pending / 实时流早到）结案清草稿通知，供主会话与多个侧边会话面板独立监听而不互相覆盖。 */
  subscribeSubmittedDraftClear = (listener: SubmittedDraftClearListener): (() => void) => {
    return this.sendSyncTracker.subscribeSubmittedDraftClear(listener);
  };

  private resolveRecoveryStore(): ComposerRecoveryStoreLike | null {
    if (this.customRecoveryStore !== undefined) return this.customRecoveryStore;
    if (typeof globalThis.indexedDB !== "undefined") return defaultRecoveryStore as unknown as ComposerRecoveryStoreLike;
    return null;
  }

  private cleanupRecoveryReceipt(scope: string, receiptId: string | null | undefined): void {
    const store = this.resolveRecoveryStore();
    if (!store || !scope || !receiptId) return;
    void Promise.resolve(store.remove(scope, "active", receiptId)).catch(() => {});
    void Promise.resolve(store.remove(scope, "pending", receiptId)).catch(() => {});
  }

  // 用户要求（OPT-017）：发送、编辑重发、目标发送、失败轮重试、队列引导/恢复及慢回执结案时，
  // 统一解除手动未读保护并清除本地面板/侧栏未读蓝点。（LP-0048 按 6072e9be6 恢复：旧位置 assets/harness/features/sidebar/list-state.js:721-731）
  private clearThreadUnreadOnSend(threadId: string | null | undefined, scope: string): void {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) return;
    clearLocalThreadUnreadAfterSend(id, {
      scope,
      sidebarStore: this.sidebarStore,
      sessionStore: this.deps.sessionStore,
      liveStore: this.deps.liveStore,
    });
    this.runtimeHooks.onClearThreadUnread?.(id, scope);
  }

  private reportNotice(message: string, isError = false): void {
    if (!message) return;
    this.runtimeHooks.onNotice?.(message, isError);
  }

  private async emitReceiptEvent(threadId: string | null | undefined, event: ComposerReceiptEvent): Promise<void> {
    if (typeof this.runtimeHooks.onReceiptEvent !== "function") return;
    await this.runtimeHooks.onReceiptEvent(threadId ?? null, event);
  }

  private cancelPendingRetry(receiptId: string | null | undefined): void {
    const id = typeof receiptId === "string" ? receiptId.trim() : "";
    if (!id) return;
    const existing = this.retryTimers.get(id);
    if (!existing) return;
    this.clearTimerFn(existing.handle);
    this.retryTimers.delete(id);
  }

  /**
   * 供 conversationController（如 editMessage 8s Fast-Ack 返回 pending 或传输未知）调度后台只读回执轮询，
   * 复用与 send 相同的去重定时器与 2s/5s 策略，流式或历史页早到结案后由 settleStreamConfirmedEditReceipt 同步取消。
   */
  schedulePendingReceiptPoll = (params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly receiptId: string;
    readonly delayMs: number;
    readonly threadId?: string | null;
    readonly clientUserMessageId?: string;
    readonly text?: string;
  }): void => {
    this.schedulePendingRetry(params.ownerKey, params.receiptId, params.delayMs, {
      threadId: params.threadId ?? null,
      clientUserMessageId: params.clientUserMessageId,
      text: params.text,
    });
  };

  /**
   * 当实时流（item/*、claude/history/updated）或历史页早到完成 editMessage 原位交接并清除 pending 时，
   * 同步取消可能已在途的 2s/5s 后台轮询定时器、清理持久化恢复记录并清未读，避免残留定时器或未读蓝点。
   */
  settleStreamConfirmedEditReceipt = (params: { readonly threadId: string; readonly receiptId?: string | null }): void => {
    const currentScope = this.scope();
    if (params.receiptId) {
      this.cancelPendingRetry(params.receiptId);
      this.cleanupRecoveryReceipt(currentScope, params.receiptId);
    }
    this.clearThreadUnreadOnSend(params.threadId, currentScope);
  };

  private schedulePendingRetry(
    ownerKey: ReceiptOwnerKey,
    receiptId: string,
    delayMs: number,
    context: { readonly threadId?: string | null; readonly clientUserMessageId?: string; readonly text?: string } = {},
  ): void {
    const id = typeof receiptId === "string" ? receiptId.trim() : "";
    if (this.disposed || !id) return;
    // 定时器按 receiptId 独立索引：会话 B 调度或结案绝不取消会话 A 的后台自愈轮询定时器。
    this.cancelPendingRetry(id);
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const targetKey = buildReceiptTargetKey({ threadId: context.threadId ?? null });
    const handle = this.setTimerFn(() => {
      const currentEntry = this.retryTimers.get(id);
      if (currentEntry?.handle === handle) this.retryTimers.delete(id);
      if (this.disposed) return;
      const st = this.deps.receiptStore.getState();
      if (st.authEpoch !== authEpoch) return;
      if (!st.findPendingByReceiptId(ownerKey, id)) return;
      return this.pollPendingReceipt(ownerKey, id, context);
    }, delayMs);
    this.retryTimers.set(id, { ownerKey, targetKey, handle });
  }

  private resolveTargetPending(
    store: ReturnType<ResolvedRuntimeDeps["receiptStore"]["getState"]>,
    ownerKey: ReceiptOwnerKey,
    options?: { readonly expectedReceiptId?: string | null; readonly threadId?: string | null; readonly targetKey?: string | null },
  ): PendingReceiptEntry | null {
    const expectedId = options?.expectedReceiptId?.trim();
    if (expectedId) return store.findPendingByReceiptId(ownerKey, expectedId);
    const explicitTargetKey = options?.targetKey?.trim();
    if (explicitTargetKey) return store.getPendingForTarget(ownerKey, explicitTargetKey);
    const explicitThreadId = options?.threadId?.trim();
    if (explicitThreadId) return store.getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: explicitThreadId }));
    if (ownerKey.startsWith("side:")) {
      return store.getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: ownerKey.slice("side:".length).trim() }));
    }
    const selectedId = this.deps.sessionStore.getState().selectedThreadId?.trim();
    if (selectedId) {
      return store.getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: selectedId }));
    }
    const createEntries = store.listPendingEntries(ownerKey).filter(item => !item.entry.threadId && item.entry.action === "create");
    return createEntries.length === 1 ? createEntries[0]!.entry : null;
  }

  private getSessionStorage = (): SimpleStorageLike | null => resolveBrowserStorage("sessionStorage", this.customSessionStorage);

  private currentDeviceId = (): string => {
    const id = this.deps.sessionStore.getState().deviceId;
    return typeof id === "string" ? id.trim() : "";
  };

  private notifyFailedRecoveries = (): void => {
    for (const listener of [...this.failedRecoveryListeners]) {
      listener();
    }
  };

  subscribeFailedRecoveries = (listener: () => void): (() => void) => {
    this.failedRecoveryListeners.add(listener);
    return () => {
      this.failedRecoveryListeners.delete(listener);
    };
  };

  private persistFailedRecovery = async (input: Omit<FailedInputRecoveryRecord, "createdAtMs">): Promise<ExtendedFailedInputRecoveryRecord> => {
    try {
      const saved = await this.draftAdapter.saveFailedRecovery(input);
      this.notifyFailedRecoveries();
      return saved;
    } catch (error) {
      // 按 6072e9be6 恢复（LP-0003 / LP-0494）：底层存储写入失败时，小体量记录回退写入 sessionStorage["elves-failed-inputs"]（旧位置 draft-restore.js:431-442）。
      const fallbackRecord: ExtendedFailedInputRecoveryRecord = { ...input, sessionRecovery: true, createdAtMs: this.deps.now() };
      const saved = appendSmallInputRecoveryToStorage(this.getSessionStorage(), fallbackRecord, this.currentDeviceId());
      if (saved) {
        this.notifyFailedRecoveries();
        return fallbackRecord;
      }
      throw error;
    }
  };

  // 按 6072e9be6 恢复（LP-0096）：旧位置 assets/harness/features/composer/drafts.js:432-467；
  // 统一清理已提交草稿持久化、取消对应作用域提示词优化并按设备+作用域+文本匹配清理 IDB 与 sessionStorage 失败恢复记录。
  purgeSubmittedDraftPersistence = async (
    key: string | null | undefined,
    payload: Readonly<Record<string, unknown>> | null | undefined,
    opts: {
      readonly scope?: string;
      readonly deleteStoredDraft?: boolean;
      readonly preSendDraftBaseline?: DraftPersistenceBaseline | null;
    } = {},
  ): Promise<{ readonly draftDeleted: boolean; readonly removedRecoveryIds: readonly string[]; readonly smallChanged: boolean }> => {
    if (!key || !payload) return { draftDeleted: false, removedRecoveryIds: [], smallChanged: false };
    const effectiveScope = (opts.scope ?? this.scope()).trim() || "default";
    const deleteStoredDraft = opts.deleteStoredDraft !== false;
    const normalizedKey = key === NEW_CHAT_DRAFT_KEY ? null : key;
    const targetKey = this.draftAdapter.resolveDraftKey(normalizedKey);
    let draftDeleted = false;
    if (deleteStoredDraft) {
      const stored = await this.draftAdapter.loadDraft(effectiveScope, normalizedKey).catch(() => null);
      const matchesPayload = Boolean(stored && matchingDraft(stored as unknown as Record<string, unknown>, payload));
      // 用户要求：点击发送后切换会话再回来时编辑框须清空；若磁盘仍停留在发送前 300ms 防抖旧快照且发送后本页无新写入，一并清理；
      // 发送后新编辑或他页写入仍严格保留，失败恢复记录仍仅按 matchingDraft 精确清理。
      const matchesStalePreSend = Boolean(
        stored && !matchesPayload && this.draftAdapter.matchesUntouchedDraftBaseline?.(effectiveScope, normalizedKey, stored, opts.preSendDraftBaseline),
      );
      if (matchesPayload || matchesStalePreSend) {
        await this.draftAdapter.deleteDraft(effectiveScope, normalizedKey);
        cancelPromptOptimizationForScope(promptOptimizationScopeKey(effectiveScope, targetKey, null), {
          notifyServer: true,
          clearOptimized: true,
        });
        draftDeleted = true;
      }
    }
    const currentDeviceId = this.currentDeviceId();
    const removedRecoveryIds: string[] = [];
    const seenRemoved = new Set<string>();
    const recoveryStore = this.resolveRecoveryStore();
    const adapterRecoveries = (await this.draftAdapter
      .listFailedRecoveries(effectiveScope, normalizedKey)
      .catch(() => [])) as ExtendedFailedInputRecoveryRecord[];
    for (const failed of adapterRecoveries) {
      if (!failed || failed.sessionRecovery) continue;
      const failedDeviceId =
        typeof (failed as { readonly deviceId?: unknown }).deviceId === "string" ? String((failed as { readonly deviceId?: unknown }).deviceId) : "";
      if (currentDeviceId && failedDeviceId && failedDeviceId !== currentDeviceId) continue;
      if (failed.scope && failed.scope !== effectiveScope) continue;
      if (!matchingDraft(failed.draft as unknown as Record<string, unknown>, payload)) continue;
      if (seenRemoved.has(failed.id)) continue;
      seenRemoved.add(failed.id);
      removedRecoveryIds.push(failed.id);
      await this.draftAdapter.removeFailedRecovery(effectiveScope, failed.id).catch(() => {});
      if (recoveryStore) {
        void Promise.resolve(recoveryStore.remove(failed.scope || effectiveScope, "failed", failed.id)).catch(() => {});
      }
    }
    let smallChanged = false;
    const storage = this.getSessionStorage();
    const sessionRecoveries = readSmallInputRecoveriesFromStorage(storage, effectiveScope, currentDeviceId).filter(
      item =>
        item.sessionRecovery === true &&
        item.key === targetKey &&
        (!item.scope || item.scope === effectiveScope) &&
        matchingDraft(item.draft as unknown as Record<string, unknown>, payload),
    );
    for (const item of sessionRecoveries) {
      if (seenRemoved.has(item.id)) continue;
      seenRemoved.add(item.id);
      removedRecoveryIds.push(item.id);
      removeSmallInputRecoveryFromStorage(storage, item.id);
      smallChanged = true;
    }
    if (removedRecoveryIds.length > 0) {
      this.notifyFailedRecoveries();
    }
    return { draftDeleted, removedRecoveryIds, smallChanged };
  };

  private takePreSendDraftBaseline(receiptId: string | null | undefined, pendingFallback?: PendingReceiptEntry | null): DraftPersistenceBaseline | null {
    const id = (receiptId ?? "").trim();
    if (id) {
      const baseline = this.preSendDraftBaselines.get(id) ?? null;
      this.preSendDraftBaselines.delete(id);
      if (baseline) return baseline;
    }
    return hydrateDraftBaselineMeta(pendingFallback?.preSendDraftBaseline);
  }

  private async cleanupSubmittedDraftAndSessionRecoveries(
    draftKey: string | null,
    submittedPayload?: Readonly<Record<string, unknown>>,
    preSendDraftBaseline?: DraftPersistenceBaseline | null,
  ): Promise<void> {
    const scope = this.scope();
    const targetKey = draftKey ?? NEW_CHAT_DRAFT_KEY;
    if (submittedPayload) {
      await this.purgeSubmittedDraftPersistence(targetKey, submittedPayload, { scope, deleteStoredDraft: true, preSendDraftBaseline });
      return;
    }
    await this.draftAdapter.deleteDraft(scope, draftKey);
    cancelPromptOptimizationForScope(promptOptimizationScopeKey(scope, targetKey, null), {
      notifyServer: true,
      clearOptimized: true,
    });
    // 按 6072e9be6 恢复（LP-0522）：sessionRecovery 备份在对应会话成功发送后再清理。
    const sessionRecoveries = readSmallInputRecoveriesFromStorage(this.getSessionStorage(), scope, this.currentDeviceId()).filter(
      item => item.sessionRecovery && item.key === targetKey,
    );
    if (sessionRecoveries.length > 0) {
      for (const item of sessionRecoveries) removeSmallInputRecoveryFromStorage(this.getSessionStorage(), item.id);
      this.notifyFailedRecoveries();
    }
  }

  setAgyOnboardingFailureHandler = (handler: ((threadId: string, detail: AgyOnboardingFailureDetail) => boolean | void) | null): void => {
    this.agyOnboardingFailureHandler = handler;
  };

  private scope = (): string => this.deps.transport.getAuthScope?.() || this.deps.sessionStore.getState().deviceId || "default";

  private markPendingUnknown(ownerKey: ReceiptOwnerKey, clientMessageId: string, authEpoch: number, error?: string | null, receiptMissing?: boolean): void {
    const patch = {
      state: "unknown" as const,
      abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS,
      agySending: false,
      ...(error !== undefined ? { error } : {}),
      ...(receiptMissing ? { receiptMissing: true } : {}),
    };
    this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, patch, authEpoch);
  }

  private confirmDirectOrQueued(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    threadId: string | null,
    clientMessageId: string,
    opts: {
      readonly isQueued: boolean;
      readonly turnId?: string | null;
      readonly messageId?: string | null;
      readonly text?: string;
      readonly content?: readonly Record<string, unknown>[];
    },
  ): "queued" | "completed" {
    const store = this.deps.receiptStore.getState();
    // AGENTS.md 远程发送铁律：仅确认入队绝不插正文；仅成功直发回执录入已确认防消失池
    // 按 6072e9be6 恢复（LP-0207 / C2-0666）：同步写入完整 content（图片 dataUrl / 技能 / 文件提及），原生空正文接替不闪空。
    if (!opts.isQueued && threadId) {
      const turns = this.deps.liveStore.getState().byThreadId[threadId]?.turns ?? [];
      const existingTurnIndex = opts.turnId ? turns.findIndex(turn => turn.id === opts.turnId) : -1;
      let previousTurnId: string | null = null;
      let turnIndex = turns.length;
      let itemIndex = 0;
      if (existingTurnIndex >= 0) {
        const existingTurn = turns[existingTurnIndex]!;
        previousTurnId = existingTurnIndex > 0 ? (turns[existingTurnIndex - 1]?.id ?? null) : null;
        turnIndex = existingTurnIndex;
        const hasFormalUserMessage = existingTurn.items.some(item => item?.type === "userMessage" && item?.pendingSteering !== true);
        if (hasFormalUserMessage) {
          let insertAt = existingTurn.items.length;
          while (insertAt > 0 && existingTurn.items[insertAt - 1]?.pendingSteering === true) insertAt -= 1;
          itemIndex = insertAt;
        } else {
          itemIndex = 0;
        }
      } else {
        previousTurnId = turns.at(-1)?.id ?? null;
        turnIndex = turns.length;
        itemIndex = 0;
      }
      const rec = {
        clientMessageId,
        threadId,
        turnId: opts.turnId ?? null,
        messageId: opts.messageId ?? null,
        status: "confirmed" as const,
        text: opts.text,
        previousTurnId,
        turnIndex,
        itemIndex,
        ...(opts.content && opts.content.length > 0 ? { content: opts.content } : {}),
      };
      store.recordConfirmedMessage(ownerKey, rec, authEpoch);
    }
    store.clearPending(ownerKey, clientMessageId);
    return opts.isQueued ? "queued" : "completed";
  }

  private confirmAcceptedSubmission(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    action: string,
    isGoalSubmission: boolean,
    threadId: string | null,
    clientMessageId: string,
    res: SendResultPayload | undefined,
    opts: {
      readonly isQueued: boolean;
      readonly turnId?: string | null;
      readonly messageId?: string | null;
      readonly text?: string;
      readonly content?: readonly Record<string, unknown>[];
    },
  ): "queued" | "completed" {
    const canRecord = (action === "send" || (action === "create" && !isGoalSubmission)) && res?.ok !== false && res?.outcomeUnknown !== true;
    const effectiveCid = typeof res?.clientUserMessageId === "string" && res.clientUserMessageId.trim() ? res.clientUserMessageId.trim() : clientMessageId;
    const status = this.confirmDirectOrQueued(ownerKey, authEpoch, canRecord ? threadId : null, effectiveCid, opts);
    if (effectiveCid !== clientMessageId) {
      this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
    }
    return status;
  }

  private resolveDispositionAfterPrepare(ctx: SendCtx): SendDisposition {
    // AGENTS.md 远程会话发送与显示约束：异步准备完成后再次核对真实执行态；
    // 已彻底移除旧新代码编造的 ownLaunchToken 占位令牌，直接委托原样迁移真源
    // `protocol/composer/session-send-rules.ts::evaluateSendSubmissionPolicy` 判定直发或入队。
    const liveSlice = ctx.threadId ? this.deps.liveStore.getState().byThreadId[ctx.threadId] : undefined;
    const confirmedRunning: boolean | "unknown" = !ctx.threadId
      ? false
      : typeof ctx.input.readLiveRunningState === "function"
        ? ctx.input.readLiveRunningState(ctx.threadId)
        : liveSlice
          ? isThreadSliceActive(liveSlice)
          : "unknown";
    const wasActiveOnSend = confirmedRunning === true;
    const compacting = Boolean(liveSlice?.compaction?.active && !liveSlice?.compaction?.completed);
    const policy = evaluateSendSubmissionPolicy({
      wasCreating: ctx.input.creating === true,
      goalMode: ctx.input.draft.goalMode === true || ctx.action === "setGoal",
      scheduledAt: ctx.action === "createScheduledMessage" ? ctx.input.draft.scheduledAtMs : null,
      backend: ctx.input.backend ?? "codex",
      compacting,
      wasActiveOnSend,
      supportsSteerNow: ctx.input.draft.sendMode === "steer",
      sessionSendModeCapability: typeof ctx.input.draft.sendMode === "string",
      configuredSendMode: ctx.input.draft.sendMode ?? "queue",
      hasScheduledMessage: ctx.action === "createScheduledMessage",
    });
    return policy.willQueueSubmission ? "enqueue" : "direct";
  }

  private outcomeBase(ctx: SendCtx, threadId: string | null = ctx.threadId) {
    return { action: ctx.action, disposition: ctx.disposition, receiptId: ctx.receiptId, clientMessageId: ctx.clientMessageId, threadId };
  }

  private abortUntrustedCreateAttempt(ctx: SendCtx, timing?: ReturnType<typeof beginSendTiming>): void {
    timing?.cancel?.();
    this.preSendDraftBaselines.delete(ctx.receiptId);
    this.cleanupRecoveryReceipt(ctx.scope, ctx.receiptId);
    this.deps.receiptStore.getState().clearPending(ctx.ownerKey, ctx.clientMessageId);
  }

  private async settleActionEnvelope(
    ctx: SendCtx,
    env: ReceiptEnvelope<SendResultPayload>,
    timing: ReturnType<typeof beginSendTiming>,
    timingNow: () => number,
    syncEntry: ActiveSendSyncEntry,
  ): Promise<SubmitMessageOutcome> {
    const envState = normalizeReceiptEnvelopeState(env);
    if (envState === "completed") {
      timing.markAccepted();
      const resThreadId = (env.result?.threadId || env.result?.conversationId || "").trim();
      const resTurnId = typeof env.result?.turnId === "string" ? env.result.turnId : "";
      const resMessageId = resolveQueuedResultMessageId(env.result, ctx.clientMessageId);
      if (resThreadId || resTurnId || resMessageId) {
        timing.setContext({
          ...(resThreadId ? { threadId: resThreadId } : {}),
          ...(resTurnId ? { turnId: resTurnId } : {}),
          ...(resMessageId ? { messageId: resMessageId } : {}),
        });
      }
      const postSyncStartedAt = timingNow();
      const settled = await this.settleCompletedSend(ctx, env.result, syncEntry);
      timing.setContext({ outcome: settled.status === "queued" ? "queued" : settled.status === "unknown" ? "unknown" : "completed" });
      timing.markStage("postSyncMs", Math.max(0, timingNow() - postSyncStartedAt));
      return settled;
    }
    timing.setContext({ outcome: envState === "pending" ? "pending" : envState === "failed" ? "failed" : "unknown" });
    return await this.settleIncompleteSend(ctx, envState, env.result?.message, env.result, syncEntry);
  }

  private async confirmAndRetryUntrustedClaudeCreate(params: {
    readonly ctx: SendCtx;
    readonly input: SubmitMessageInput;
    readonly effectiveInput: SubmitMessageInput;
    readonly draftSnapshot: ComposerSubmitDraft;
    readonly deviceId: string;
    readonly selectionToken: string | null;
    readonly isCreateStillCurrent: () => boolean;
    readonly timing: ReturnType<typeof beginSendTiming>;
    readonly timingNow: () => number;
    readonly syncEntry: ActiveSendSyncEntry;
    readonly challenge: ClaudeUntrustedChallenge;
  }): Promise<
    { readonly kind: "outcome"; readonly outcome: SubmitMessageOutcome } | { readonly kind: "envelope"; readonly env: ReceiptEnvelope<SendResultPayload> }
  > {
    const { ctx, input, effectiveInput, draftSnapshot, deviceId, selectionToken, isCreateStillCurrent, timing, timingNow, syncEntry, challenge } = params;
    const trustStartedAt = timingNow();
    const expectedInstanceId = input.instanceId ?? "";
    if (this.deps.receiptStore.getState().authEpoch !== ctx.authEpoch || !isCreateStillCurrent()) {
      timing.markStage("projectTrustMs", Math.max(0, timingNow() - trustStartedAt));
      reportSendSubmitBlocked({
        action: ctx.action,
        backend: effectiveInput.backend,
        stage: "submit_controller",
        reasonCode: "project_trust_stale_target",
        requestId: ctx.receiptId,
        creating: effectiveInput.creating,
        instanceId: effectiveInput.instanceId || undefined,
        hasProjectId: Boolean((effectiveInput.projectId ?? "").trim()),
        targetChanged: true,
        silent: true,
      });
      this.abortUntrustedCreateAttempt(ctx, timing);
      return { kind: "outcome", outcome: { ...this.outcomeBase(ctx), status: "cancelled" } };
    }
    if (challenge.instanceId !== expectedInstanceId || typeof challenge.trustPath !== "string" || !challenge.trustPath) {
      timing.markStage("projectTrustMs", Math.max(0, timingNow() - trustStartedAt));
      reportSendSubmitBlocked({
        action: ctx.action,
        backend: effectiveInput.backend,
        stage: "submit_controller",
        reasonCode: "project_trust_mismatch",
        requestId: ctx.receiptId,
        creating: effectiveInput.creating,
        instanceId: effectiveInput.instanceId || undefined,
        hasProjectId: Boolean((effectiveInput.projectId ?? "").trim()),
        silent: false,
        reason: "项目目录信任检查结果不匹配，草稿已保留，请重新选择项目后重试。",
      });
      throw createLocalApiError("项目目录信任检查结果不匹配，草稿已保留，请重新选择项目后重试。", 409);
    }
    // 单点目录信任确认：仅在后端 create_in 返回结构化 409 CLAUDE_PROJECT_UNTRUSTED 时按需弹窗；取消或切换项目均不写入、不留失败恢复条。
    const instanceLabel = challenge.instanceLabel?.trim() || expectedInstanceId;
    const confirmed =
      typeof input.confirmClaudeProjectTrust === "function"
        ? await input.confirmClaudeProjectTrust({
            instanceId: expectedInstanceId,
            instanceLabel,
            trustPath: challenge.trustPath,
          })
        : await confirmAction(
            "信任 Claude 项目目录",
            `实例：${instanceLabel}\n目录：${challenge.trustPath}\n允许 Claude 加载此项目的规则和工具配置。仅确认你信任的项目；确认后继续发送当前消息。`,
            "信任并继续",
            false,
            "project-trust-confirmation",
          );
    if (!confirmed || this.deps.receiptStore.getState().authEpoch !== ctx.authEpoch || !isCreateStillCurrent()) {
      timing.markStage("projectTrustMs", Math.max(0, timingNow() - trustStartedAt));
      reportSendSubmitBlocked({
        action: ctx.action,
        backend: effectiveInput.backend,
        stage: "submit_controller",
        reasonCode: confirmed ? "project_trust_stale_target" : "project_trust_cancelled",
        requestId: ctx.receiptId,
        creating: effectiveInput.creating,
        instanceId: effectiveInput.instanceId || undefined,
        hasProjectId: Boolean((effectiveInput.projectId ?? "").trim()),
        targetChanged: confirmed,
        silent: true,
      });
      this.abortUntrustedCreateAttempt(ctx, timing);
      return { kind: "outcome", outcome: { ...this.outcomeBase(ctx), status: "cancelled" } };
    }
    timing.markStage("projectTrustMs", Math.max(0, timingNow() - trustStartedAt));

    // 附加 trustProject 载荷后请求摘要变化，保持 clientMessageId 不变并轮换新的幂等 receiptId 重发 create。
    const prevReceiptId = ctx.receiptId;
    const generatedKey = createIdempotencyKey(this.deps.transport);
    const nextReceiptId = generatedKey && generatedKey !== prevReceiptId ? generatedKey : `${prevReceiptId.slice(0, 90)}-trust`;
    if (ctx.preSendDraftBaseline) {
      this.preSendDraftBaselines.set(nextReceiptId, ctx.preSendDraftBaseline);
    }
    this.preSendDraftBaselines.delete(prevReceiptId);
    this.cleanupRecoveryReceipt(ctx.scope, prevReceiptId);
    ctx.receiptId = nextReceiptId;
    syncEntry.receiptId = nextReceiptId;
    let nextRecoveryRef: string | null = null;
    const activeRecoveryStore = this.resolveRecoveryStore();
    if (activeRecoveryStore) {
      const persistRecord = {
        id: nextReceiptId,
        action: ctx.action,
        deviceId,
        selectionToken,
        operationScope: ctx.scope,
        recoveryScope: ctx.scope,
        payload: {
          threadId: ctx.threadId,
          projectId: input.projectId,
          backend: input.backend,
          instanceId: input.instanceId,
          clientUserMessageId: ctx.clientMessageId,
        },
        draft: draftSnapshot,
        time: this.deps.now(),
      };
      try {
        await activeRecoveryStore.put(ctx.scope, [
          { kind: "pending", id: nextReceiptId, value: persistRecord },
          { kind: "active", id: nextReceiptId, value: { id: nextReceiptId } },
        ]);
        nextRecoveryRef = nextReceiptId;
      } catch {
        nextRecoveryRef = null;
      }
    }
    this.deps.receiptStore
      .getState()
      .updatePendingState(ctx.ownerKey, ctx.clientMessageId, { receiptId: nextReceiptId, recoveryRef: nextRecoveryRef, state: "sending" }, ctx.authEpoch);
    timing.setContext({ requestId: nextReceiptId });

    const retryPayload = buildSubmitPayload(effectiveInput, ctx.disposition, ctx.clientMessageId, {
      trustProject: true,
      expectedProjectPath: challenge.trustPath,
    });
    submittedDrafts.set(retryPayload, {
      ...draftSnapshot,
      permissionMode: effectiveInput.draft.explicitPermissionMode ?? undefined,
    });
    ctx.submittedPayload = retryPayload;
    const retryStartedAt = timingNow();
    const retryEnv = await this.deps.callJson<ReceiptEnvelope<SendResultPayload>>(`/api/action/${ctx.action}`, retryPayload, {
      idempotencyKey: nextReceiptId,
      isSidePanel: input.isSidePanel,
    });
    timing.markStage("requestMs", Math.max(0, timingNow() - retryStartedAt));
    return { kind: "envelope", env: retryEnv };
  }

  private async settleIncompleteSend(
    ctx: SendCtx,
    status: "pending" | "unknown" | "failed",
    reason?: string,
    rawError?: unknown,
    syncEntry?: ActiveSendSyncEntry,
  ): Promise<SubmitMessageOutcome> {
    if (status !== "failed") {
      // 按 6072e9be6 恢复（LP-0569 / LP-0545）：旧位置 assets/harness/features/conversation/pending.js:327-385 & session-send-controller.js:2195-2199
      // send 收到 pending/unknown 时先快检本地原生消息，未命中则保留原回执、清 agySending、派发 post_unknown 并自动调度周期只读轮询（2s/5s），绝不自动重发；无具体原因时兜底「操作结果待确认」。
      if (ctx.action === "send" && ctx.threadId) {
        const nativeMatch = this.findAcceptedNativeMessage(ctx.threadId, ctx.clientMessageId);
        if (nativeMatch) {
          return await this.settleCompletedSend(
            ctx,
            { threadId: ctx.threadId, messageId: nativeMatch.messageId ?? undefined, deliveryState: "accepted" },
            syncEntry,
          );
        }
      }
      const effectiveReason = typeof reason === "string" && reason.trim() ? reason : "操作结果待确认";
      // 按 6072e9be6 恢复（LP-0518 / LP-0290）：202 pending 属于正常在途等待，保持 sending 态（受 pendingFeedbackReady 防闪现门槛控制），
      // 仅在真正进入 unknown 态时才调用 markPendingUnknown 并派发 post_unknown。
      if (status === "pending") {
        this.deps.receiptStore.getState().updatePendingState(ctx.ownerKey, ctx.clientMessageId, { state: "sending" }, ctx.authEpoch);
        this.sendSyncTracker.retainForPendingReceipt(syncEntry);
      } else {
        this.markPendingUnknown(ctx.ownerKey, ctx.clientMessageId, ctx.authEpoch, reason ?? null);
        await this.emitReceiptEvent(ctx.threadId, { kind: "post_unknown", action: ctx.action, result: { message: effectiveReason } });
      }
      this.schedulePendingRetry(ctx.ownerKey, ctx.receiptId, status === "pending" ? 2000 : 5000, {
        threadId: ctx.threadId,
        clientUserMessageId: ctx.clientMessageId,
        text: ctx.input.draft.text,
      });
      // 按 6072e9be6 恢复（UI-023 / session-send-controller.js:2195-2202）：
      // 202 pending 正常在途异步等待及已由回执池承接的 unknown 状态不重复弹红色错误 Toast「操作结果待确认」，仅在无在途回执承接时兜底提示。
      const targetKey = buildReceiptTargetKey(
        ctx.input.creating
          ? { creating: true, backend: ctx.input.backend, instanceId: ctx.input.instanceId ?? "", projectId: ctx.input.projectId ?? "" }
          : { threadId: ctx.threadId },
      );
      const hasTrackedReceipt = Boolean(this.deps.receiptStore.getState().getPendingForTarget(ctx.ownerKey, targetKey));
      return {
        ...this.outcomeBase(ctx),
        status,
        error: effectiveReason,
        suppressNotice: status === "pending" || hasTrackedReceipt,
      };
    }
    // 按 6072e9be6 恢复（LP-0492 / LP-0568 / LP-0545）：旧位置 assets/harness/features/composer/session-send-controller.js:2203-2217
    const errRec = rawError && typeof rawError === "object" ? (rawError as Record<string, unknown>) : null;
    const rawCode = typeof errRec?.code === "number" ? errRec.code : typeof errRec?.status === "number" ? errRec.status : undefined;
    const rawBackendAuthRequired = errRec?.backendAuthRequired === true;
    const failure = classifyInlineSendFailure(ctx.action, ctx.input.creating ? "" : (ctx.threadId ?? ""), {
      code: rawCode,
      message: reason || (typeof errRec?.message === "string" ? errRec.message : ""),
      backendAuthRequired: rawBackendAuthRequired,
    });
    const isInlineFailure = Boolean(failure.inline && !ctx.input.creating && ctx.threadId && !failure.backendAuthRequired);
    // 用户要求（2026-12-09）：账号已退出/未登录时，无论新建会话还是已有会话，发送失败均仅通过顶部 Toast 提醒“账号未登录”，不在会话正文内渲染错误条。（LP-0545 按 6072e9be6 恢复）
    if (isInlineFailure && ctx.threadId) {
      setThreadInlineError(ctx.threadId, {
        source: ctx.input.backend,
        message: failure.message || (failure.code ? `HTTP ${failure.code}` : "发送失败"),
        ...(failure.code ? { statusCode: failure.code } : {}),
        statusCodeSource: "localFallback",
        inlineSendFailure: true,
      });
    } else if (failure.backendAuthRequired && ctx.threadId) {
      clearThreadInlineError(ctx.threadId);
    }
    const error = failure.backendAuthRequired ? "账号未登录" : reason || "消息发送失败";
    const failureMeta = {
      inlineError: isInlineFailure,
      backendAuthRequired: Boolean(failure.backendAuthRequired),
      suppressNotice: isInlineFailure,
    };
    this.deps.receiptStore.getState().updatePendingState(ctx.ownerKey, ctx.clientMessageId, { state: "failed", agySending: false, error }, ctx.authEpoch);
    try {
      const rec = await this.persistFailedRecovery({
        id: ctx.receiptId,
        key: ctx.input.creating ? NEW_CHAT_DRAFT_KEY : (ctx.threadId ?? NEW_CHAT_DRAFT_KEY),
        scope: ctx.scope,
        action: ctx.action === "createScheduledMessage" ? "scheduleMessage" : "sendMessage",
        reason: error,
        draft: normalizeDraft(ctx.input.draft, ctx.input.backend),
      });
      this.preSendDraftBaselines.delete(ctx.receiptId);
      this.cancelPendingRetry(ctx.receiptId);
      this.deps.receiptStore.getState().clearPending(ctx.ownerKey, ctx.clientMessageId);
      this.cleanupRecoveryReceipt(ctx.scope, ctx.receiptId);
      return { ...this.outcomeBase(ctx), status: "failed", error, recoveryId: rec.id, ...failureMeta };
    } catch (restoreError) {
      const msg = recoveryStorageMessage(restoreError);
      this.reportNotice(msg, true);
      this.schedulePendingRetry(ctx.ownerKey, ctx.receiptId, 5000, {
        threadId: ctx.threadId,
        clientUserMessageId: ctx.clientMessageId,
        text: ctx.input.draft.text,
      });
      return { ...this.outcomeBase(ctx), status: "failed", error: msg, ...failureMeta };
    }
  }

  private async settleCompletedSend(ctx: SendCtx, res: SendResultPayload | undefined, syncEntry?: ActiveSendSyncEntry): Promise<SubmitMessageOutcome> {
    const resultThreadId = (res?.threadId ?? res?.conversationId ?? "").trim() || null;
    // 按 6072e9be6 恢复（LP-0073）：旧位置 assets/harness/features/queue/queue.js:435-436 & sent-display.js
    // 已有会话发送回执若返回与目标会话不一致的 threadId/conversationId，拒绝确认并保留为 unknown，防止跨会话串写。
    if (!ctx.input.creating && ctx.threadId && resultThreadId && resultThreadId !== ctx.threadId) {
      this.markPendingUnknown(ctx.ownerKey, ctx.clientMessageId, ctx.authEpoch, "回执会话标识与目标会话不一致");
      return { ...this.outcomeBase(ctx, ctx.threadId), status: "unknown", error: "回执会话标识与目标会话不一致" };
    }
    const tid = resultThreadId ?? (ctx.input.creating ? null : ctx.threadId);
    const isGoalSubmission = ctx.input.draft.goalMode === true || ctx.action === "setGoal";
    const isQueued = ctx.action === "send" && isQueuedSendResult(res);
    if (tid) {
      const synced = syncQueueSnapshot(this.deps.liveStore, tid, res, { authoritative: false, updatedAt: this.deps.now() });
      // 按 6072e9be6 恢复（LP-0054 / LP-0073）：跨 epoch 迟到非权威回执（needsReload）或 queueSyncPending:true 时立即补读权威队列，避免排队区落后于服务端。
      if (synced?.outcome.decision === "needsReload" || res?.queueSyncPending === true) {
        void Promise.resolve(this.runtimeHooks.queueHooks?.reloadQueue?.(tid)).catch(() => {});
      }
    }
    this.cancelPendingRetry(ctx.receiptId);
    // 新建会话在执行可能切换选中会话的回调及后续异步磁盘清理前，先在新 threadId 目标挂上 send 令牌（Make-Before-Break），
    // 待 onAccepted 同步清完草稿并启动切入加载后立即释放原新建页令牌，消除跨 await 渲染的未发送空窗与原新建页残留（UI-026）。
    const finishCreatedHandover = ctx.input.creating ? this.sendSyncTracker.beginCreatedTargetHandover(syncEntry, tid) : () => {};
    try {
      if (isGoalSubmission && typeof this.runtimeHooks.onApplyGoalComposerReceipt === "function") {
        // 按 6072e9be6 恢复（LP-0597）：旧位置 assets/harness/features/goal/composer-submission.js:45-179
        // 目标提交统一经 onApplyGoalComposerReceipt 分阶段结案（Claude /goal、goalSubmission、consumedCreation 与恢复锁定）。
        const pendingEntry = this.deps.receiptStore.getState().findPendingByReceiptId(ctx.ownerKey, ctx.receiptId);
        const goalRecord = {
          ...(pendingEntry ?? {
            clientMessageId: ctx.clientMessageId,
            receiptId: ctx.receiptId,
            threadId: ctx.threadId,
            action: ctx.action,
            state: "sending" as const,
            createdAt: this.deps.now(),
            abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS,
            error: null,
          }),
          id: ctx.receiptId,
          action: ctx.action,
          deviceId: this.currentDeviceId(),
          operationScope: ctx.scope,
          recoveryScope: ctx.scope,
          recoveryRef: pendingEntry?.recoveryRef ?? null,
          payload: {
            threadId: ctx.threadId,
            projectId: ctx.input.projectId ?? null,
            backend: ctx.input.backend,
            instanceId: ctx.input.instanceId ?? null,
            goalMode: true,
          },
          draft: normalizeDraft(ctx.input.draft, ctx.input.backend),
        };
        await this.runtimeHooks.onApplyGoalComposerReceipt(
          goalRecord,
          { state: "completed", result: res ?? {} },
          { allowSelection: ctx.input.creating === true },
        );
      }
      const previewUrls = extractDraftImagePreviewUrls(ctx.input.draft);
      if (previewUrls.length > 0) {
        registerSubmittedMediaPreviews({ clientMessageId: ctx.clientMessageId, threadId: tid, previewUrls });
        if (typeof res?.clientUserMessageId === "string" && res.clientUserMessageId.trim() && res.clientUserMessageId.trim() !== ctx.clientMessageId) {
          registerSubmittedMediaPreviews({ clientMessageId: res.clientUserMessageId.trim(), threadId: tid, previewUrls });
        }
        if (tid) bindSubmittedMediaPreviewThread(ctx.clientMessageId, tid);
      }
      const confirmedContent = buildConfirmedUserContent(ctx.input.draft);
      const opts = { isQueued, turnId: res?.turnId, messageId: res?.messageId, text: ctx.input.draft.text, content: confirmedContent };
      const status = this.confirmAcceptedSubmission(ctx.ownerKey, ctx.authEpoch, ctx.action, isGoalSubmission, tid, ctx.clientMessageId, res, opts);
      // 对齐基线 6072e9be6 session-send-controller.js:2108-2160：在释放 sending 活动态之前先通知宿主清空已提交草稿，
      // 防止释放瞬间出现“sending=false、pending=null、草稿仍在”导致按钮先回闪成未发送上箭头再变执行中。
      const acceptedPermissionMode =
        typeof res?.permissionMode === "string" && res.permissionMode.trim()
          ? res.permissionMode.trim()
          : typeof (res?.thread as Record<string, unknown> | undefined)?.permissionMode === "string" &&
              String((res?.thread as Record<string, unknown>).permissionMode).trim()
            ? String((res?.thread as Record<string, unknown>).permissionMode).trim()
            : null;
      const acceptedSyncTask = ctx.input.onAccepted?.({
        status,
        action: ctx.action,
        threadId: tid,
        turnId: res?.turnId ?? null,
        messageId: res?.messageId ?? null,
        isQueued,
        permissionMode: acceptedPermissionMode,
      });
      finishCreatedHandover();
      this.cleanupRecoveryReceipt(ctx.scope, ctx.receiptId);
      const draftKey = ctx.input.creating ? NEW_CHAT_DRAFT_KEY : tid;
      const preSendDraftBaseline = this.takePreSendDraftBaseline(ctx.receiptId) ?? ctx.preSendDraftBaseline ?? null;
      await this.cleanupSubmittedDraftAndSessionRecoveries(draftKey, ctx.submittedPayload, preSendDraftBaseline);
      if (tid && (ctx.action === "send" || ctx.action === "setGoal")) {
        // 用户要求（OPT-017）：发送新消息确认受理/入队后解除手动未读保护并清除本地未读蓝点。（LP-0545 / LP-0048 按 6072e9be6 恢复）
        this.clearThreadUnreadOnSend(tid, ctx.scope);
      }
      await this.sendSyncTracker.syncAfterAccepted({
        entry: syncEntry,
        action: ctx.action,
        threadId: tid,
        turnId: res?.turnId ?? null,
        isQueued,
        authEpoch: ctx.authEpoch,
        syncTask: acceptedSyncTask,
        reloadThread: this.runtimeHooks.onReloadThread,
      });
      if (ctx.action === "createScheduledMessage") {
        // 按 6072e9be6 恢复（LP-0542 C4-0420 / LP-0851）并支持定时压缩（2026-12-23）：定时发送/定时压缩创建成功后提示目标时间。
        const sendAtMs = validScheduledAt(ctx.input.draft.scheduledAtMs);
        const label = sendAtMs ? formatScheduledTime(sendAtMs) : "";
        const actionTitle = ctx.input.draft.compactMode === true ? "已设置定时压缩" : "已设置定时发送";
        this.reportNotice(label ? `${actionTitle} · ${label}` : actionTitle, false);
      }
      await this.emitReceiptEvent(tid, { kind: "post_settled", action: ctx.action, completed: true, queued: isQueued, result: res });
      const extra = {
        turnId: res?.turnId ?? null,
        messageId: res?.messageId ?? null,
        ...(acceptedPermissionMode ? { permissionMode: acceptedPermissionMode } : {}),
        steeringFallback: res?.steeringFallback === true,
        ...(ctx.submittedPayload ? { submittedPayload: ctx.submittedPayload } : {}),
      };
      return { ...this.outcomeBase(ctx, tid), status, ...extra };
    } finally {
      finishCreatedHandover();
    }
  }

  /** 清理指定会话的预热节流缓存（编辑提交或普通发送消费掉干净宿主后调用，避免 90 秒内二次编辑漏预热）。 */
  invalidateWarmSession = (threadId?: string | null): void => {
    const id = (threadId ?? "").trim();
    if (!id) return;
    this.warmedAt.delete(`edit:${id}`);
    this.warmedAt.delete(`thread:${id}`);
  };

  // 跨后端统一会话预热：输入框开始输入时按目标提前启动/保活对应运行宿主或 CLI（用户要求架构层统一、缩短首条消息等待）。
  // - 新服务端宣告 `warmSessionUnified: true` 时覆盖全部后端已有会话（主/侧边）及已选项目的新建会话，前端不按后端各自维护一套；
  // - 连接仅宣告 `warmSession: true` 的旧服务端时自动向后降级为仅已有 Claude 会话，避免对旧后台发送不支持的请求；
  // - 按目标键每 90 秒最多提交一次（匹配服务端 120 秒未使用短回收周期），请求失败静默不弹窗。
  warmSessionOnInput = (input: WarmSessionInput = {}): boolean => {
    const sessionState = this.deps.sessionStore.getState();
    const caps = input.capabilities ?? (protocolSession?.capabilities as Record<string, boolean | undefined> | undefined);
    if (caps?.warmSession !== true) return false;
    if (sessionState.readOnly === true) return false;
    const allowEmptyForEdit = input.intent === "edit" && input.creating !== true && input.allowEmptyText === true;
    if (!allowEmptyForEdit && !(input.text ?? "").trim()) return false;

    const unified = caps?.warmSessionUnified === true;
    const receiptState = this.deps.receiptStore.getState();
    const currentAuthEpoch = receiptState.authEpoch;
    if (this.warmedAuthEpoch !== null && this.warmedAuthEpoch !== currentAuthEpoch) {
      this.warmedAt.clear();
    }
    this.warmedAuthEpoch = currentAuthEpoch;
    const isBackendOnline = (targetBackend: ConversationBackend): boolean =>
      protocolSession ? sessionState.transportConnected !== false && Boolean(backendConnected(targetBackend)) : sessionState.connected !== false;

    let throttleKey = "";
    let payload: Record<string, unknown> | null = null;

    if (input.creating === true) {
      if (!unified || input.intent === "edit") return false;
      const projectId = (input.projectId ?? "").trim();
      const rawInstanceId = (input.instanceId ?? "").trim();
      const inferredFromInstance: ConversationBackend | undefined = rawInstanceId.startsWith("antigravity:")
        ? "antigravity"
        : rawInstanceId.startsWith("claude:")
          ? "claude"
          : rawInstanceId.startsWith("codex:")
            ? "codex"
            : undefined;
      if (input.backend && inferredFromInstance && input.backend !== inferredFromInstance) return false;
      const resolvedBackend = input.backend ?? inferredFromInstance;
      const instanceId = rawInstanceId || (resolvedBackend === "codex" ? "codex:local" : "");
      if (!projectId || !instanceId || !resolvedBackend) return false;
      if (!isBackendOnline(resolvedBackend)) return false;
      if (this.deps.transport.isReadOnly?.(null) === true) return false;

      const warmTargetKey = buildReceiptTargetKey({ creating: true, backend: resolvedBackend, instanceId, projectId });
      const mainActivity = receiptState.getActivityForTarget(MAIN_RECEIPT_OWNER_KEY, warmTargetKey);
      const pendingCreate = receiptState.getPendingForTarget(MAIN_RECEIPT_OWNER_KEY, warmTargetKey);
      const submitLockKey = buildComposerSubmitLockKey(MAIN_RECEIPT_OWNER_KEY, warmTargetKey);
      if (mainActivity.busy || mainActivity.sending || (pendingCreate && pendingCreate.state !== "failed") || this.inFlightSubmitOwners.has(submitLockKey)) {
        return false;
      }

      const rawPermissionMode = (input.permissionMode ?? "").trim();
      const permissionMode = rawPermissionMode && permissionModeKnown(resolvedBackend, rawPermissionMode) ? rawPermissionMode : "";
      throttleKey = `create:${instanceId}:${projectId}:${permissionMode}`;
      payload = {
        backend: resolvedBackend,
        instanceId,
        projectId,
        ...(permissionMode ? { permissionMode } : {}),
      };
    } else {
      const id = (input.threadId ?? sessionState.selectedThreadId ?? "").trim();
      if (!id) return false;
      if (this.deps.transport.isReadOnly?.(id) === true) return false;

      const slice = this.deps.liveStore.getState().byThreadId[id];
      const threadRec = slice?.thread as
        | {
            readonly externalWriter?: boolean;
            readonly ownedElsewhere?: boolean;
            readonly readOnly?: boolean;
            readonly sideThreadClosed?: boolean;
            readonly sideThreadExpired?: boolean;
          }
        | undefined;
      if (!slice?.thread || slice.thread.id !== id) return false;
      if (
        slice.externalWriter === true ||
        threadRec?.externalWriter === true ||
        threadRec?.ownedElsewhere === true ||
        threadRec?.readOnly === true ||
        threadRec?.sideThreadClosed === true ||
        threadRec?.sideThreadExpired === true
      ) {
        return false;
      }
      if (isThreadSliceActive(slice)) return false;

      const rawThreadBackend = slice.thread.backend;
      const threadBackend: ConversationBackend | undefined =
        rawThreadBackend === "claude" || rawThreadBackend === "antigravity" || rawThreadBackend === "codex" ? rawThreadBackend : undefined;
      const resolvedBackend: ConversationBackend =
        input.backend ?? threadBackend ?? (claudeThreadId(id) ? "claude" : antigravityThreadId(id) ? "antigravity" : "codex");
      if (!unified && resolvedBackend !== "claude") return false;
      if (!isBackendOnline(resolvedBackend)) return false;

      // 按当前会话目标读取发送/写活动态、待确认回执及在途提交锁，既不误拦其他会话，也在刚点提交尚未落盘活跃态前止住预热。
      const warmTargetKey = buildReceiptTargetKey({ threadId: id });
      const sideOwner = sideReceiptOwnerKey(id);
      const mainActivity = receiptState.getActivityForTarget(MAIN_RECEIPT_OWNER_KEY, warmTargetKey);
      const sideActivity = receiptState.getActivityForTarget(sideOwner, warmTargetKey);
      const mainPending = receiptState.getPendingForTarget(MAIN_RECEIPT_OWNER_KEY, warmTargetKey);
      const sidePending = receiptState.getPendingForTarget(sideOwner, warmTargetKey);
      if (
        mainActivity.busy ||
        mainActivity.sending ||
        sideActivity.busy ||
        sideActivity.sending ||
        (mainPending && mainPending.state !== "failed") ||
        (sidePending && sidePending.state !== "failed") ||
        this.inFlightSubmitOwners.has(buildComposerSubmitLockKey(MAIN_RECEIPT_OWNER_KEY, warmTargetKey)) ||
        this.inFlightSubmitOwners.has(buildComposerSubmitLockKey(sideOwner, warmTargetKey))
      ) {
        return false;
      }

      // 编辑已发送消息走独立节流键 `edit:<id>`，避免刚做过普通输入预热的 90 秒节流吞掉编辑打开时的干净宿主预热；
      // 连接旧服务端（无 warmSessionUnified）时不发送 `intent` 扩展字段，保持白名单兼容。
      const isEditIntent = input.intent === "edit";
      throttleKey = isEditIntent && unified ? `edit:${id}` : `thread:${id}`;
      payload = isEditIntent && unified ? { threadId: id, intent: "edit" } : { threadId: id };
    }

    const nowMs = this.deps.now();
    const prevWarmedAt = this.warmedAt.get(throttleKey);
    if (prevWarmedAt !== undefined && nowMs - prevWarmedAt < WARM_SESSION_INTERVAL_MS) return false;
    this.warmedAt.set(throttleKey, nowMs);
    if (this.warmedAt.size > MAX_WARM_SESSION_CACHE) {
      const oldest = this.warmedAt.keys().next().value;
      if (oldest !== undefined) this.warmedAt.delete(oldest);
    }
    // 真实通道 requestRemote（channels.js:301）要求所有 /api/action/* 携带合法 Idempotency-Key 头，缺省会在发送前被拒绝且被静默吞错。
    void Promise.resolve(
      this.deps.callJson("/api/action/warmSession", payload, { idempotencyKey: createIdempotencyKey(this.deps.transport), resourcePriority: "background" }),
    ).catch(() => {});
    return true;
  };

  // 按 6072e9be6 恢复（LP-0148）：旧位置 assets/harness/features/composer/send-state.js:17 & 13-context-menu-live-store.case.mjs:3188,3632
  migrateSendSyncThread = (ownerKey: ReceiptOwnerKey, newThreadId: string, turnId?: string | null): boolean => {
    return this.sendSyncTracker.migrateThread(ownerKey, newThreadId, turnId);
  };

  // 按 6072e9be6 恢复（LP-0148 / LP-0258）：仅在已受理清稿进入 syncing 阶段后，当流式思考/回复到达或直发已可见时立即释放活动锁。
  tryReleaseSendSync = (threadId: string, opts: { readonly selectedId?: string | null; readonly creating?: boolean } = {}): boolean => {
    return this.sendSyncTracker.tryReleaseSendSync(threadId, opts);
  };

  /**
   * 处理实时流（SSE/WS）匹配到待确认回执 clientMessageId 的结案：
   * - 若该目标当前正处于 HTTP submitMessage 在途中，交由 HTTP 回包统一结案（保留 pending 供回包闪断快检）；
   * - 若已转为后台慢回执（202 pending / unknown / 跨刷新恢复），先同步清空仍匹配的编辑区草稿、清理恢复记录，再释放活动锁。
   */
  handleStreamMatchedPending = (info: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly threadId: string;
    readonly pending: PendingReceiptEntry;
    readonly isQueued: boolean;
    readonly messageId: string | null;
    readonly turnId?: string | null;
    readonly item?: ThreadTurnItem | null;
  }): boolean => {
    const { ownerKey, threadId, pending, isQueued, messageId, turnId, item } = info;
    const action = pending.action ?? "send";
    // 实时流匹配结案仅限主/侧边输入提交（send / editMessage）；
    // steerQueued 等队列写操作必须由自身回执或 verifySteerQueuedReceipt 结案，避免误清编辑区草稿与磁盘草稿。
    if (action !== "send" && action !== "editMessage") {
      return false;
    }
    const targetKey = buildReceiptTargetKey({ threadId });
    const lockKey = buildComposerSubmitLockKey(ownerKey, targetKey);
    if (this.inFlightSubmitOwners.has(lockKey)) {
      return false;
    }
    const store = this.deps.receiptStore.getState();
    const authEpoch = store.authEpoch;
    const currentScope = this.scope();
    const receiptId = pending.receiptId ?? "";
    const claimedBaseline = this.takePreSendDraftBaseline(receiptId, pending);
    const claimedSync = this.sendSyncTracker.claimPendingEntry(ownerKey, receiptId);
    try {
      this.cancelPendingRetry(receiptId);
      this.clearThreadUnreadOnSend(threadId, currentScope);
      if (action === "editMessage") {
        store.clearPending(ownerKey, pending.clientMessageId);
        this.cleanupRecoveryReceipt(currentScope, receiptId);
        const editHandoff = this.runtimeHooks.onApplyAcceptedMessageEdit?.({
          threadId,
          turnId: pending.editPayload?.turnId ?? pending.turnId ?? null,
          messageId: pending.editPayload?.messageId ?? null,
          prompt: pending.draft?.text ?? "",
          quotes: pending.draft?.quotes ?? null,
          clientUserMessageId: pending.clientMessageId,
          result: {
            deliveryState: "accepted",
            threadId,
            ...(turnId ? { turnId } : {}),
            ...(messageId ? { messageId } : {}),
            ...(item?.type === "userMessage" ? { item } : {}),
          },
        });
        if (!editHandoff) {
          this.clearOwnerConfirmedDisplays(ownerKey, threadId);
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        } else if (!editHandoff.applied && !editHandoff.needsFullSelect) {
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        }
        return true;
      }
      this.confirmDirectOrQueued(ownerKey, authEpoch, threadId, pending.clientMessageId, {
        isQueued,
        messageId: messageId ?? undefined,
        text: pending.draft?.text,
        content: buildConfirmedUserContent(pending.draft),
      });
      this.notifyClearSubmittedDraft(ownerKey, action, threadId, false, pending, claimedBaseline);
      this.cleanupRecoveryReceipt(currentScope, receiptId);
      void this.cleanupSubmittedDraftAndSessionRecoveries(threadId).catch(() => {});
      return true;
    } finally {
      this.sendSyncTracker.releaseEntry(claimedSync);
    }
  };

  submitMessage = async (input: SubmitMessageInput): Promise<SubmitMessageOutcome> => {
    const ownerKey = input.ownerKey ?? (input.isSidePanel && input.threadId ? sideReceiptOwnerKey(input.threadId) : MAIN_RECEIPT_OWNER_KEY);
    const threadId = input.creating ? null : (input.threadId ?? "").trim() || null;
    if (this.deps.transport.isReadOnly?.(threadId) === true || this.deps.sessionStore.getState().readOnly === true) {
      throw createLocalApiError("当前设备为只读模式，不能发送消息。", 403);
    }
    // 用户要求未启用类型不可发起新输入；打开旧深链仍可查看历史，不会因此停止原生正在执行的任务。（LP-0092 按 6072e9be6 恢复）
    const instanceGuard = evaluateSubmitInstanceGuard({
      creating: input.creating,
      backend: input.backend,
      instanceId: input.instanceId,
      instanceEnabled: input.instanceEnabled,
      checkInstanceEnabled: input.checkInstanceEnabled,
      hasThread: Boolean(threadId),
    });
    if (!instanceGuard.allowed) {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      const msg = instanceGuard.reason || "当前会话实例已在设置中停用";
      reportSendSubmitBlocked({
        action: resolveActionKind(input),
        backend: input.backend,
        stage: "submit_controller",
        reasonCode: "instance_disabled",
        creating: input.creating,
        instanceId: input.instanceId || undefined,
        threadId,
        hasProjectId: Boolean((input.projectId ?? "").trim()),
        silent: false,
        reason: msg,
      });
      this.reportNotice(msg, true);
      return {
        action: resolveActionKind(input),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "cancelled",
        error: msg,
        suppressNotice: true,
      };
    }
    // 按 6072e9be6 恢复（LP-0081 / LP-0095 C2-0660）：旧位置 assets/harness/features/composer/session-send-controller.js:1520-1527
    // 仅当前会话保存 Fast 设置或权限模式期间拦截提交并弹出提示，其他会话保存不阻塞当前输入。
    const fastSavingNow = input.fastSaving === true || (threadId !== null && ((this.fastSavingCounts.get(threadId) ?? 0) > 0 || isThreadFastSaving(threadId)));
    if (fastSavingNow) {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      const msg = "正在保存 Fast 设置，请稍后再发送";
      reportSendSubmitBlocked({
        action: resolveActionKind(input),
        backend: input.backend,
        stage: "submit_controller",
        reasonCode: "fast_saving",
        creating: input.creating,
        instanceId: input.instanceId || undefined,
        threadId,
        silent: false,
        reason: msg,
      });
      this.reportNotice(msg, false);
      return {
        action: resolveActionKind(input),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "cancelled",
        error: msg,
        suppressNotice: true,
      };
    }
    const permissionsSavingNow = input.permissionsSaving === true || (threadId !== null && (this.permissionSavingCounts.get(threadId) ?? 0) > 0);
    if (permissionsSavingNow) {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      const msg = "正在保存权限，请稍后发送";
      reportSendSubmitBlocked({
        action: resolveActionKind(input),
        backend: input.backend,
        stage: "submit_controller",
        reasonCode: "permissions_saving",
        creating: input.creating,
        instanceId: input.instanceId || undefined,
        threadId,
        silent: false,
        reason: msg,
      });
      this.reportNotice(msg, false);
      return {
        action: resolveActionKind(input),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "cancelled",
        error: msg,
        suppressNotice: true,
      };
    }
    const cancelPreSend = (msg?: string, isError = true, reasonCode = "pre_send_cancelled"): SubmitMessageOutcome => {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      reportSendSubmitBlocked({
        action: resolveActionKind(input),
        backend: input.backend,
        stage: "submit_controller",
        reasonCode,
        creating: input.creating,
        instanceId: input.instanceId || undefined,
        threadId,
        hasProjectId: Boolean((input.projectId ?? "").trim()),
        connected: input.connected !== false,
        hasPendingReceipt: input.hasPendingReceipt === true,
        promptChars: (input.draft.text ?? "").length,
        silent: !msg,
        ...(msg ? { reason: msg } : {}),
      });
      if (msg) this.reportNotice(msg, isError);
      return {
        action: resolveActionKind(input),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "cancelled",
        ...(msg ? { error: msg } : {}),
        suppressNotice: true,
      };
    };
    // 按 6072e9be6 恢复（LP-0540）：旧位置 assets/harness/features/composer/session-send-controller.js:1519,1529
    // 删除锁定/已删除会话与历史消息编辑态禁止发起普通发送。
    const isDeletingNow = !input.creating && (input.deleting === true || (threadId !== null && (threadDeletionLocked(threadId) || threadDeleted(threadId))));
    if (isDeletingNow) return cancelPreSend(undefined, true, "deleting");
    if (input.editingMessage === true) return cancelPreSend(undefined, true, "editing_message");

    const effectiveCaps = input.capabilities ?? (protocolSession?.capabilities as Record<string, boolean | undefined> | undefined);
    const liveSlice = threadId ? this.deps.liveStore.getState().byThreadId[threadId] : undefined;
    const threadMetaRec = (liveSlice?.thread ?? null) as Record<string, unknown> | null;
    const threadCaps = (threadMetaRec?.capabilities ?? null) as {
      readonly queue?: boolean;
      readonly supportsSteering?: boolean;
      readonly claudeNativeQueue?: boolean;
    } | null;
    const connectedNow = input.connected !== false;
    const nowMs = this.deps.now();
    const goalMode = input.draft.goalMode === true;
    const rawScheduledAt =
      !goalMode && typeof input.draft.scheduledAtMs === "number" && Number.isFinite(input.draft.scheduledAtMs) ? input.draft.scheduledAtMs : null;
    const hasScheduledChip = rawScheduledAt !== null && rawScheduledAt > 0;
    const quotaLimitedNow = typeof input.quotaLimited === "boolean" ? input.quotaLimited : threadMetaRec?.quotaLimited === true;
    const supportsScheduledNow = effectiveCaps ? effectiveCaps.scheduledMessages !== false : true;
    const preSendNotify = (guard: { readonly code?: string; readonly reason?: string }) => {
      const mapped = resolvePreSendBlockNotice(guard);
      const code = typeof guard.code === "string" && guard.code ? guard.code : "guard_blocked";
      return mapped ? cancelPreSend(mapped.msg, mapped.isError, code) : cancelPreSend(undefined, true, code);
    };

    // 按 6072e9be6 恢复（LP-0059 / LP-0540）：旧位置 assets/harness/features/composer/session-send-controller.js:1545-1588
    // 队列编辑态与普通发送前置门禁统一委托 core/action-guards.js::canSendMessage，严禁跳过离线/只读/待确认回执/附件读取/额度受限校验。
    if (input.editingQueued === true) {
      const queuedEditGuard = canSendMessage(
        buildComposerGuardSnapshot({
          connected: connectedNow,
          readOnly: false,
          creating: input.creating,
          hasThread: !input.creating && Boolean(threadId),
          backend: input.backend,
          instanceEnabled: true,
          deleting: false,
          hasDraft: true,
          editingQueued: false,
          goalMode: false,
          scheduling: false,
          scheduledAtMs: null,
          quotaLimited: false,
          running: false,
          compacting: false,
          pendingReceipt: input.hasPendingReceipt === true,
          attachmentsLoading: input.attachmentsLoading === true,
          fastSaving: fastSavingNow,
          permissionsSaving: permissionsSavingNow,
        }),
      );
      if (!queuedEditGuard.allowed) return preSendNotify(queuedEditGuard);
    } else {
      const preSendGuard = canSendMessage(
        buildComposerGuardSnapshot({
          connected: connectedNow,
          readOnly: false,
          creating: input.creating,
          hasThread: !input.creating && Boolean(threadId),
          backend: input.backend,
          instanceEnabled: true,
          deleting: false,
          hasDraft: true,
          goalMode: false,
          scheduling: hasScheduledChip,
          scheduledAtMs: null,
          quotaLimited: quotaLimitedNow,
          running: false,
          compacting: false,
          pendingReceipt: input.hasPendingReceipt === true,
          attachmentsLoading: input.attachmentsLoading === true,
          fastSaving: fastSavingNow,
          permissionsSaving: permissionsSavingNow,
          supportsScheduled: supportsScheduledNow,
        }),
      );
      if (!preSendGuard.allowed) return preSendNotify(preSendGuard);
    }

    // UI-010 单源收口（LP-0059 / LP-0092 / LP-0541 C4-0413）：已选定时芯片提交前统一经 canScheduleMessage 校验实例启用、只读与未来 24 小时时间窗口。
    if (hasScheduledChip) {
      if (input.draft.compactMode === true && effectiveCaps?.scheduledCompaction === false) {
        return cancelPreSend("当前服务版本尚不支持定时压缩上下文，请先更新程序。", true, "scheduled_compact_unsupported");
      }
      const preInstanceEnabled = input.instanceEnabled !== false;
      const scheduleGuard = canScheduleMessage(
        buildComposerGuardSnapshot({
          connected: connectedNow,
          creating: input.creating,
          hasThread: !input.creating && Boolean(threadId),
          backend: input.backend,
          instanceEnabled: preInstanceEnabled,
          readOnly: !input.creating && threadId !== null && this.deps.transport.isReadOnly?.(threadId) === true,
          goalMode: false,
          scheduling: true,
          scheduledAtMs: rawScheduledAt,
          nowMs,
          requireDraftForSchedule: false,
          supportsScheduled: supportsScheduledNow,
        }),
      );
      if (!scheduleGuard.allowed) {
        return cancelPreSend(scheduleGuard.reason || "定时发送暂不可用", true, "schedule_guard_blocked");
      }
    }

    // 按 6072e9be6 恢复（LP-0540）：旧位置 assets/harness/features/composer/session-send-controller.js:1606-1689
    // 新建会话发前预读默认设置与三项记忆，并在异步等待后二次复核授权/上下文/忙态/待确认回执/在线状态。
    // 按 6072e9be6 恢复（LP-0258）：旧位置 assets/harness/features/conversation/receipt-context.js:45-216
    // 主面板按当前会话/新建目标归属键隔离在途锁、待确认回执与发送活动，避免切走串显发送态或互相阻塞/误清。
    const submitTargetKey = buildReceiptTargetKey(
      input.creating ? { creating: true, backend: input.backend, instanceId: input.instanceId ?? "", projectId: input.projectId ?? "" } : { threadId },
    );
    const submitLockKey = buildComposerSubmitLockKey(ownerKey, submitTargetKey);
    const preReadAuthEpoch = this.deps.receiptStore.getState().authEpoch;
    const isCreateStillCurrent = () =>
      !this.disposed &&
      this.deps.receiptStore.getState().authEpoch === preReadAuthEpoch &&
      (typeof input.isCreationContextCurrent !== "function" || input.isCreationContextCurrent() === true);
    const resolvePostPreReadBlockReason = (): string => {
      const curStore = this.deps.receiptStore.getState();
      const targetPending = curStore.getPendingForTarget(ownerKey, submitTargetKey);
      const targetActivity = curStore.getActivityForTarget(ownerKey, submitTargetKey);
      if (!isCreateStillCurrent()) return "post_preload_target_changed";
      if (this.inFlightSubmitOwners.has(submitLockKey)) return "post_preload_in_flight";
      if (targetPending && targetPending.state !== "failed") return "post_preload_pending_receipt";
      if (targetActivity.busy === true) return "post_preload_activity_busy";
      if (targetActivity.stopping === true) return "post_preload_activity_stopping";
      if (input.hasPendingReceipt === true) return "post_preload_has_pending_receipt";
      if (!connectedNow) return "post_preload_offline";
      return "";
    };
    // UI-026：用户仍停留在当前新建页时若预读后二次复核命中真实阻塞，必须保留输入并给出明确原因，严禁无提示静默吞没点击。
    const resolvePostPreReadBlockNotice = (reasonCode: string): string | undefined => {
      switch (reasonCode) {
        case "post_preload_offline":
          return "连接已断开，重连后可继续发送";
        case "post_preload_pending_receipt":
        case "post_preload_has_pending_receipt":
          return "请先核对当前待确认回执后再发送";
        case "post_preload_activity_stopping":
          return "正在停止当前操作，请稍候再试";
        case "post_preload_activity_busy":
          return "当前会话有操作正在处理，请稍候再试";
        default:
          return undefined;
      }
    };
    const nativeCodexDefaults =
      input.creating && input.backend === "codex" && effectiveCaps?.codexSessionDefaults === true && typeof input.loadCodexCreationDefaults === "function";
    let codexDefaults: unknown = null;
    let codexLoadedCatalog: unknown = null;
    if (nativeCodexDefaults) {
      try {
        // 用户要求新建沿用有效的模型和深度；目录未就绪时不能把已记住的模型误判为失效。（LP-0540 / LP-0207 按 6072e9be6 恢复）
        const loadModelsPromise =
          typeof input.loadModelsForCreate === "function"
            ? input.loadModelsForCreate({ includeAvailable: false, allowStaleCache: false })
            : this.catalog.loadModels({ backend: "codex", instanceId: input.instanceId ?? "", projectId: input.projectId });
        const [defaults, loadedCatalog] = await Promise.all([input.loadCodexCreationDefaults!(true), loadModelsPromise]);
        if (!defaults) return cancelPreSend(undefined, true, "codex_defaults_empty");
        codexDefaults = defaults;
        codexLoadedCatalog = loadedCatalog;
      } catch (error) {
        if (isCreateStillCurrent()) {
          const msg = error instanceof Error ? error.message : String(error ?? "");
          return cancelPreSend(`无法确认新会话模型：${msg || "未知错误"}`, true, "codex_preload_error");
        }
        return cancelPreSend(undefined, true, "preload_error_stale_target");
      }
      const postBlock = resolvePostPreReadBlockReason();
      if (postBlock) return cancelPreSend(resolvePostPreReadBlockNotice(postBlock), true, postBlock);
    } else if (input.creating && input.backend === "codex" && input.instanceId) {
      // 按 6072e9be6 恢复（LP-0207 / C2-0654）：无显式 loadCodexCreationDefaults 时若当前实例模型目录仍在途，同样等待目录返回后再解析记住的模型与深度。
      const inFlightModels = this.catalog.getInFlightModelsPromise(input.instanceId);
      if (inFlightModels) {
        try {
          codexLoadedCatalog = await inFlightModels;
        } catch {
          // 在途目录失败时保留当前草稿与缓存继续后续校验
        }
        const postBlock = resolvePostPreReadBlockReason();
        if (postBlock) return cancelPreSend(resolvePostPreReadBlockNotice(postBlock), true, postBlock);
      }
    }
    const cachedCodexCatalog =
      input.creating && input.backend === "codex" && input.instanceId ? this.catalog.peekCachedModels(input.instanceId, input.backend) : null;
    const creationDraftPatch = resolvePostPreloadCreationDraft(input, codexLoadedCatalog, codexDefaults, cachedCodexCatalog);
    let effectiveInput: SubmitMessageInput = creationDraftPatch ? { ...input, draft: { ...input.draft, ...creationDraftPatch } } : input;
    const isolatedNewChat = input.creating && (input.backend === "claude" || input.backend === "antigravity");
    const rememberedPrefs = isolatedNewChat ? input.rememberedNewChat : null;
    if (rememberedPrefs && (rememberedPrefs.model || rememberedPrefs.reasoningEffort || rememberedPrefs.permissionMode)) {
      const targetAntigravity = input.backend === "antigravity";
      const targetLabel = targetAntigravity ? "Antigravity" : "Claude";
      const needsModels = Boolean(rememberedPrefs.model || rememberedPrefs.reasoningEffort);
      const needsPermissions = Boolean(rememberedPrefs.permissionMode && effectiveCaps?.sessionPermissions === true);
      let loadedModelsResult: { readonly models?: readonly unknown[]; readonly loadedAt?: number } | readonly unknown[] | null | undefined;
      let loadedPermsResult: Record<string, unknown> | null | undefined;
      try {
        // 用户要求新建会话恢复三项记忆；模型目录及权限能力读取完成后再构造请求，不能把加载中误判为已失效。（LP-0540 按 6072e9be6 恢复）
        // 用户要求（OPT-001）：已有可用模型目录（含超过 55 分钟但在 7 天回退期内的快照）时直接复用并后台静默刷新，发送不等待网络刷新。（LP-0540 按 6072e9be6 恢复）
        const modelsTask = needsModels
          ? typeof input.loadModelsForCreate === "function"
            ? input.loadModelsForCreate({ includeAvailable: true, allowStaleCache: true })
            : this.catalog.loadModels({
                backend: input.backend,
                instanceId: input.instanceId ?? "",
                projectId: input.projectId,
                includeAvailable: true,
                allowStaleCache: true,
              })
          : Promise.resolve(null);
        const permsTask = needsPermissions
          ? typeof input.loadPermissionsForCreate === "function"
            ? input.loadPermissionsForCreate(input.instanceId ?? "")
            : this.loadPermissions(input.instanceId ?? "")
          : Promise.resolve(null);
        [loadedModelsResult, loadedPermsResult] = await Promise.all([modelsTask, permsTask]);
      } catch (error) {
        if (isCreateStillCurrent()) {
          const msg = error instanceof Error ? error.message : String(error ?? "");
          return cancelPreSend(`无法确认 ${targetLabel} 新会话设置：${msg || "未知错误"}`, true, "isolated_preload_error");
        }
        return cancelPreSend(undefined, true, "preload_error_stale_target");
      }
      const postBlock = resolvePostPreReadBlockReason();
      if (postBlock) return cancelPreSend(resolvePostPreReadBlockNotice(postBlock), true, postBlock);
      if (needsModels) {
        const modelsObj =
          !Array.isArray(loadedModelsResult) && loadedModelsResult && typeof loadedModelsResult === "object"
            ? (loadedModelsResult as { readonly models?: readonly unknown[]; readonly loadedAt?: number })
            : null;
        const modelsArr = Array.isArray(loadedModelsResult) ? loadedModelsResult : Array.isArray(modelsObj?.models) ? modelsObj.models : null;
        const loadedAt = typeof modelsObj?.loadedAt === "number" ? modelsObj.loadedAt : 0;
        if (Array.isArray(modelsArr) && modelsArr.length === 0 && !(loadedAt > 0)) {
          return cancelPreSend(`无法确认 ${targetLabel} 新会话设置：模型目录尚未就绪，请稍后重试`, true, "models_not_ready");
        }
      }
      // 用户要求（UI-023）：新建 Claude / Antigravity 会话发前读取实例权限命中错误缓存时，必须保留输入并给出明确原因，不得无提示静默吞掉发送点击。
      if (needsPermissions && loadedPermsResult && typeof loadedPermsResult === "object" && "error" in loadedPermsResult && loadedPermsResult.error) {
        if (isCreateStillCurrent()) {
          const permErrMsg = typeof loadedPermsResult.error === "string" ? loadedPermsResult.error : String(loadedPermsResult.error);
          return cancelPreSend(`无法确认 ${targetLabel} 新会话设置：${permErrMsg || "实例权限读取失败"}`, true, "permissions_error");
        }
        return cancelPreSend(undefined, true, "permissions_error_stale_target");
      }
      // 按 6072e9be6 恢复（LP-0177 / C2-0656）：完整模型目录与同一权限读取就绪后，恢复记住的模型、思考深度（含 Max）与受支持权限。
      const isolatedPatch = resolveIsolatedRememberedDraftPatch(effectiveInput, loadedModelsResult, loadedPermsResult);
      if (isolatedPatch) {
        effectiveInput = { ...effectiveInput, draft: { ...effectiveInput.draft, ...isolatedPatch } };
      }
    }

    // 按 6072e9be6 恢复（LP-0087 C2-0043/C2-0044 & LP-0405）：旧位置 assets/harness/features/composer/session-send-controller.js:1701-1739
    // 解析正文 `/goal` 前缀并经 canStartGoal 校验：不支持目标按原文普通发送，已有目标阻断且保留原输入不剥离，允许时剥离前缀走 setGoal/create(goalMode:true)。
    const isCompactingEarly = Boolean(
      !input.creating && ((liveSlice?.compaction?.active && !liveSlice?.compaction?.completed) || (threadId !== null && compactionLocked(threadId))),
    );
    const typedGoalResolution = resolveTypedGoalSubmission({
      creating: input.creating,
      threadId,
      backend: input.backend,
      draft: effectiveInput.draft,
      editingQueued: input.editingQueued,
      connected: connectedNow,
      isCompacting: isCompactingEarly,
      threadMeta: threadMetaRec,
      sessionCapabilities: effectiveCaps,
      goalSupported: input.goalSupported,
      goalBlockReason: input.goalBlockReason,
      isSidePanel: input.isSidePanel,
    });
    if (typedGoalResolution.blocked) {
      return cancelPreSend(typedGoalResolution.reason || "当前会话暂不支持设置目标", true, "goal_blocked");
    }
    if (typedGoalResolution.draft !== effectiveInput.draft) {
      effectiveInput = { ...effectiveInput, draft: typedGoalResolution.draft };
    }
    const resolvedGoalMode = typedGoalResolution.goalMode;
    const resolvedScheduledAt =
      !resolvedGoalMode && typeof effectiveInput.draft.scheduledAtMs === "number" && Number.isFinite(effectiveInput.draft.scheduledAtMs)
        ? effectiveInput.draft.scheduledAtMs
        : null;
    const hasResolvedScheduledChip = resolvedScheduledAt !== null && resolvedScheduledAt > 0;

    // 按 6072e9be6 恢复（LP-0541 / LP-0060）：旧位置 assets/harness/features/composer/session-send-controller.js:1760-1801,1886-1889
    // 发送前 8 项能力与互斥校验：拦截时保留草稿与附件并给出精确提示。
    const hasTopQuotes = Array.isArray(effectiveInput.draft.quotes) && effectiveInput.draft.quotes.length > 0;
    const hasInlineQuotes = Array.isArray(effectiveInput.draft.inlineQuotes) && effectiveInput.draft.inlineQuotes.length > 0;
    const hasQuotes = hasTopQuotes || hasInlineQuotes;
    const hasInlineParts = hasInlineQuotes || (effectiveInput.draft.fileMentions?.length ?? 0) > 0 || (effectiveInput.draft.skills?.length ?? 0) > 0;
    const finalPrompt =
      typeof effectiveInput.draft.prompt === "string"
        ? effectiveInput.draft.prompt
        : hasInlineParts
          ? String(
              serializeComposerPromptParts(
                effectiveInput.draft.text ?? "",
                effectiveInput.draft.skills ?? [],
                resolvedGoalMode,
                effectiveInput.draft.fileMentions ?? [],
                effectiveInput.draft.inlineQuotes ?? [],
              ).prompt ?? "",
            )
          : (effectiveInput.draft.text ?? "");
    // 用户要求（2026-12-08）：去除斜杠命令附带引用的提示与拦截，统一目标模式与引用互斥单源口径：
    // 仅真实 goalMode 或非 goalMode 下最终序列化文本 finalPrompt 精确命中 `/goal`（isGoalSlashPrompt）时阻断提交并保留草稿。（LP-0541 按 6072e9be6 恢复）
    if ((resolvedGoalMode && hasQuotes) || (hasQuotes && isGoalSlashPrompt(finalPrompt))) {
      return cancelPreSend("目标模式暂不支持附带引用，请先清空引用或取消目标模式。", true, "quotes_conflict");
    }
    if (hasQuotes && effectiveCaps && effectiveCaps.quotedReferences !== true) {
      return cancelPreSend("当前运行的服务尚不支持内容引用，请更新程序后再发送；引用已保留。", true, "quotes_unsupported");
    }
    if ((effectiveInput.draft.attachments ?? []).some(entry => ["remote", "remote-file", "remote-folder"].includes(entry.kind))) {
      return cancelPreSend("草稿含原排队消息的附件，请重新添加或移除这些附件后发送；修改已保留。", true, "remote_attachment_blocked");
    }
    const draftImages = Array.isArray(effectiveInput.draft.images) ? effectiveInput.draft.images : [];
    const hasStagedImages =
      draftImages.some(image => Boolean(image && typeof image === "object" && (image as { readonly staged?: unknown }).staged)) ||
      (effectiveInput.draft.attachments ?? []).some(entry => entry.kind === "staged-image");
    if (
      hasStagedImages &&
      effectiveCaps?.unifiedStagedInputs !== true &&
      (input.backend === "claude" || input.backend === "antigravity" || effectiveCaps?.desktopCodexImageInput !== true)
    ) {
      return cancelPreSend(
        input.stagedImageConversionNote || "草稿中的原图只能在支持原图发送的本机 Codex 会话使用，附件已保留。",
        true,
        "staged_image_unsupported",
      );
    }
    const hasLocalFiles =
      (Array.isArray(effectiveInput.draft.files) && effectiveInput.draft.files.length > 0) ||
      (Array.isArray(effectiveInput.draft.attachments) &&
        effectiveInput.draft.attachments.some(entry => entry.kind === "file" || entry.kind === "folder" || entry.kind === "video"));
    // 用户要求浏览器也能发送拖入/粘贴的文件；这里只检查服务能力，不再要求本机路径读取桥。（LP-0116 / LP-0541 按 6072e9be6 恢复）
    if (hasLocalFiles && effectiveCaps?.localFileInput !== true) {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      return {
        action: resolveActionKind(effectiveInput),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "failed",
        error: "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。",
      };
    }
    const hasImages = draftImages.length > 0 || (effectiveInput.draft.attachments ?? []).some(entry => entry.kind === "image" || entry.kind === "staged-image");
    if (input.backend === "claude" && resolvedGoalMode && (hasImages || hasLocalFiles)) {
      return cancelPreSend("Claude 原生目标暂不支持图片或文件附件，请先移除附件或关闭目标模式。", true, "claude_goal_attachments_unsupported");
    }
    if (hasImages && effectiveCaps && !hasBackendSubmitCapability("imageInput", input.backend, effectiveCaps)) {
      return cancelPreSend("当前服务版本尚不支持图片发送，附件已保留，请先更新程序。", true, "images_unsupported");
    }
    if (input.backend === "antigravity" && resolvedGoalMode && !finalPrompt.trim()) {
      return cancelPreSend("Antigravity 原生目标需要填写目标描述", true, "agy_goal_empty");
    }
    if (
      input.creating &&
      !(input.projectId ?? "").trim() &&
      effectiveCaps &&
      !hasBackendSubmitCapability("projectlessCreation", input.backend, effectiveCaps)
    ) {
      return cancelPreSend("当前服务版本尚不支持无项目会话，草稿已保留，请先更新程序或选择已有项目。", true, "project_required");
    }

    // 按 6072e9be6 恢复（LP-0081）：Antigravity 序列化后拦截 /goal 控制子命令，有效 Skill 前置放行、空路径失效 Skill 剥离后仍拦截。
    const agyGoalErr = validateAntigravityGoalDraft(effectiveInput.draft, input.backend);
    if (agyGoalErr) {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      this.reportNotice(agyGoalErr, true);
      return {
        action: resolveActionKind(effectiveInput),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "failed",
        error: agyGoalErr,
        suppressNotice: true,
      };
    }

    if (hasResolvedScheduledChip && effectiveInput.draft.compactMode === true && effectiveCaps?.scheduledCompaction === false) {
      return cancelPreSend("当前服务版本尚不支持定时压缩上下文，请先更新程序。", true, "scheduled_compact_unsupported");
    }
    // ARCH-003 / UI-010（LP-0541 / LP-0059）：最终提交门禁统一收口至 core/action-guards.js::canSendMessage 与 canQueueMessage。
    const hasDraftContent = Boolean(
      (hasResolvedScheduledChip && effectiveInput.draft.compactMode === true) ||
        finalPrompt.trim() ||
        hasImages ||
        hasLocalFiles ||
        hasQuotes ||
        (effectiveInput.draft.skills?.length ?? 0) > 0 ||
        (effectiveInput.draft.fileMentions?.length ?? 0) > 0 ||
        (effectiveInput.draft.attachments?.length ?? 0) > 0,
    );
    const isCompactingNow = isCompactingEarly;
    const supportsSteerNow =
      !(input.backend === "antigravity" && threadCaps?.supportsSteering === false) && (input.backend !== "claude" || threadCaps?.claudeNativeQueue !== false);
    const finalSendGuard = canSendMessage(
      buildComposerGuardSnapshot({
        connected: connectedNow,
        creating: input.creating,
        hasThread: !input.creating && Boolean(threadId),
        backend: input.backend,
        goalMode: resolvedGoalMode,
        scheduling: hasResolvedScheduledChip,
        scheduledAtMs: hasResolvedScheduledChip ? resolvedScheduledAt : null,
        nowMs,
        hasDraft: hasDraftContent,
        hasQuoteGoalConflict: false,
        supportsSteer: supportsSteerNow,
        quotaLimited: quotaLimitedNow,
        requireDraftForSchedule: hasResolvedScheduledChip,
        compacting: resolvedGoalMode ? isCompactingNow : false,
        supportsScheduled: supportsScheduledNow,
      }),
    );
    if (!finalSendGuard.allowed) {
      const isEmptyDraft = finalSendGuard.code === ACTION_GUARD_CODES.EMPTY_DRAFT;
      const isThreadNotLoaded = finalSendGuard.code === ACTION_GUARD_CODES.THREAD_NOT_LOADED;
      return cancelPreSend(
        !isThreadNotLoaded && finalSendGuard.reason ? finalSendGuard.reason : undefined,
        !isEmptyDraft,
        finalSendGuard.code || "final_send_guard",
      );
    }

    // 按 6072e9be6 恢复（LP-0053）：旧位置 assets/harness/features/composer/session-send-controller.js:1805-1837
    // 压缩进行中且不支持压缩排队时拦截提交并提示包含「压缩」的原因，0 次 /api/action/send。
    const threadCompactionState = (threadMetaRec?.compaction as { readonly state?: string } | undefined)?.state ?? null;
    const compactionBlockReason = resolveCompactionSubmitBlockReason({
      creating: input.creating,
      threadId,
      backend: input.backend,
      goalMode: resolvedGoalMode,
      scheduledAtMs: effectiveInput.draft.scheduledAtMs,
      editingQueued: input.editingQueued === true,
      compacting: Boolean(liveSlice?.compaction?.active && !liveSlice?.compaction?.completed),
      compactionState: threadCompactionState,
      threadQueueCapability: threadCaps?.queue === true,
      capabilities: input.capabilities,
    });
    if (compactionBlockReason) {
      return cancelPreSend(compactionBlockReason, true, "compaction_blocked");
    }

    // ARCH-003（LP-0059 / LP-0541）：旧位置 assets/harness/features/composer/session-send-controller.js:1843-1873
    // 排队入队路径经 core/action-guards.js::canQueueMessage 终审校验。
    const liveRunningOnSend =
      !input.creating && threadId !== null
        ? typeof input.readLiveRunningState === "function"
          ? input.readLiveRunningState(threadId) === true
          : Boolean(liveSlice && isThreadSliceActive(liveSlice))
        : false;
    const queueOnlyNow = !hasResolvedScheduledChip && !resolvedGoalMode && !input.creating && input.backend === "codex" && isCompactingNow;
    const configuredMode = effectiveInput.draft.sendMode ?? input.configuredSendMode ?? "queue";
    const sendPolicy = evaluateSendSubmissionPolicy({
      wasCreating: input.creating,
      goalMode: resolvedGoalMode,
      scheduledAt: hasResolvedScheduledChip ? resolvedScheduledAt : null,
      queueOnly: queueOnlyNow,
      backend: input.backend,
      wasActiveOnSend: liveRunningOnSend,
      compacting: isCompactingNow,
      supportsSteerNow,
      sessionSendModeCapability: effectiveCaps?.sessionSendMode === true || Boolean(effectiveInput.draft.sendMode),
      configuredSendMode: configuredMode,
      guardSnapshot:
        (threadCaps && typeof threadCaps.queue === "boolean") || quotaLimitedNow
          ? buildComposerGuardSnapshot({
              connected: connectedNow,
              creating: false,
              hasThread: Boolean(threadId),
              backend: input.backend,
              goalMode: false,
              scheduling: false,
              scheduledAtMs: null,
              hasDraft: hasDraftContent,
              running: liveRunningOnSend,
              supportsSteer: supportsSteerNow,
              supportsQueue: typeof threadCaps?.queue === "boolean" ? threadCaps.queue : true,
              quotaLimited: quotaLimitedNow,
              compacting: isCompactingNow,
            })
          : null,
    });
    if (sendPolicy.willQueueSubmission && sendPolicy.queueGuard && !sendPolicy.queueGuard.allowed) {
      return cancelPreSend(sendPolicy.queueGuard.reason || "当前会话暂不支持消息排队", true, "queue_guard_blocked");
    }
    // 按 6072e9be6 恢复（LP-0053 / LP-0258）：旧位置 assets/harness/features/composer/session-send-controller.js:2002-2013
    // 同步防重入锁按当前发送目标隔离：同目标连点或异步落盘期间静默取消重复提交，跨会话/跨新建目标允许并发独立发送。
    if (this.inFlightSubmitOwners.has(submitLockKey)) {
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      reportSendSubmitBlocked({
        action: resolveActionKind(effectiveInput),
        backend: effectiveInput.backend,
        stage: "submit_controller",
        reasonCode: "in_flight_submit_owner",
        creating: effectiveInput.creating,
        instanceId: effectiveInput.instanceId || undefined,
        threadId,
        hasProjectId: Boolean((effectiveInput.projectId ?? "").trim()),
        hasInFlightOwner: true,
        silent: true,
      });
      return {
        action: resolveActionKind(effectiveInput),
        disposition: "direct",
        receiptId: "",
        clientMessageId,
        threadId,
        status: "cancelled",
        suppressNotice: true,
      };
    }
    const store = this.deps.receiptStore.getState();
    // 按 6072e9be6 恢复（LP-0568 / LP-0258）：旧位置 assets/harness/features/conversation/pending.js:103-107
    // 并发预占防重提交（reserveReceipt 语义）：同目标存在未结案待确认回执时拒绝覆盖或重复提交，不同会话互不阻塞。
    const existingPending = store.getBlockingPendingForTarget(ownerKey, submitTargetKey);
    if (existingPending && existingPending.state !== "failed") {
      reportSendSubmitBlocked({
        action: resolveActionKind(effectiveInput),
        backend: effectiveInput.backend,
        stage: "submit_controller",
        reasonCode: "pending_receipt_active",
        creating: effectiveInput.creating,
        instanceId: effectiveInput.instanceId || undefined,
        threadId,
        hasProjectId: Boolean((effectiveInput.projectId ?? "").trim()),
        hasPendingReceipt: true,
        silent: false,
        reason: "此会话还有待确认的操作，请勿重复提交。",
      });
      throw Object.assign(new Error("此会话还有待确认的操作，请勿重复提交。"), { notSubmitted: true });
    }
    this.inFlightSubmitOwners.add(submitLockKey);
    if (threadId) {
      // 发起普通发送后该会话可能消费或切换宿主，清除其旧 edit 预热节流缓存以免后续立即编辑漏预热。
      this.warmedAt.delete(`edit:${threadId}`);
    }
    try {
      const authEpoch = store.authEpoch;
      if (input.capabilities) {
        this.lastObservedCapabilities = input.capabilities;
      }
      const receiptId = createIdempotencyKey(this.deps.transport);
      const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
      const currentScope = this.scope();
      const deviceId = this.currentDeviceId();
      const selectionToken = readMainSessionState().selectionToken || null;
      const ctx: SendCtx = {
        ownerKey,
        authEpoch,
        receiptId,
        clientMessageId,
        action: resolveActionKind(effectiveInput),
        input: effectiveInput,
        threadId,
        scope: currentScope,
        disposition: "direct",
      };
      const isCurrentAuth = () => !this.disposed && this.deps.receiptStore.getState().authEpoch === authEpoch;
      // 用户要求按阶段统计不同实例发送耗时：从点击发送入口开始计时，仅采集结构化耗时与元数据，不记录正文。（LP-0052 / LP-0515 按 6072e9be6 恢复）
      const resolvedViewRoot = input.viewRoot !== undefined ? input.viewRoot : resolveComposerPaneViewRootFromDom(ownerKey, threadId);
      const timing = beginSendTiming({
        action: ctx.action,
        backend: input.backend,
        instanceId: input.instanceId || "",
        threadId: input.creating ? "" : threadId || "",
        isCurrent: isCurrentAuth,
        viewRoot: resolvedViewRoot,
      });
      const timingNow = () => timing.now();
      const precheckStartedAt = timingNow();
      const draftSnapshot = normalizeDraft(input.draft, input.backend);
      // 在任何 await 之前同步捕获本页当前草稿存储基线，确保发送前 300ms 未落盘改动不会导致回执结案漏删旧快照。
      const draftTargetKey = input.creating ? NEW_CHAT_DRAFT_KEY : threadId;
      const preSendDraftBaseline =
        (ctx.action === "send" || ctx.action === "create" || ctx.action === "setGoal" || ctx.action === "createScheduledMessage") &&
        this.draftAdapter.captureDraftBaseline
          ? this.draftAdapter.captureDraftBaseline(currentScope, draftTargetKey)
          : null;
      ctx.preSendDraftBaseline = preSendDraftBaseline;
      if (preSendDraftBaseline) {
        this.preSendDraftBaselines.set(receiptId, preSendDraftBaseline);
      }
      // 对齐基线 6072e9be6 session-send-controller.js:2002-2016：先同步置位 pending 与发送中活动态（立即呈现“发送中…”星轨彗星），
      // 再执行 IndexedDB recoveryStore 落盘与请求，消除点击发送后几十毫秒的无反馈空窗。
      // 发送中绝不提前插正文：仅登记 pending 与发送中活动态（绝不伪造 activeTurnId 启动占位令牌）
      // 按 6072e9be6 恢复（LP-0289 / LP-0568）：提交前将普通发送/创建草稿、作用域与选择令牌一并持久化到待确认回执，防止刷新丢失。
      if (!input.creating && threadId) clearThreadInlineError(threadId);
      const agySending = !input.draft.goalMode && input.backend === "antigravity";
      store.setPending(ownerKey, {
        clientMessageId,
        receiptId,
        threadId,
        action: ctx.action,
        state: "sending",
        agySending,
        draft: draftSnapshot,
        recoveryRef: null,
        deviceId: deviceId || null,
        selectionToken,
        operationScope: currentScope,
        projectId: input.projectId ?? null,
        instanceId: input.instanceId ?? null,
        backend: input.backend,
        goalMode: input.draft.goalMode === true ? true : undefined,
        preSendDraftBaseline: toPersistedDraftBaselineMeta(preSendDraftBaseline),
        scope: currentScope,
        authEpoch,
      });
      const syncEntry = this.sendSyncTracker.begin({
        lockKey: submitLockKey,
        ownerKey,
        receiptId,
        targetKey: submitTargetKey,
        threadId,
        clientUserMessageId: clientMessageId,
        creating: input.creating === true,
        authEpoch,
      });
      let recoveryStageError: unknown = null;
      let hasRecoveryStageError = false;
      try {
        let recoveryRef: string | null = null;
        const activeRecoveryStore = this.resolveRecoveryStore();
        // 按 6072e9be6 恢复（LP-0568）：旧位置 assets/harness/features/conversation/pending.js:154-175
        // 带草稿操作优先落盘 IndexedDB recoveryStore(pending+active)；失败时小体量（≤128 KiB）降级会话存储并提示，大载荷阻断提交。
        if (activeRecoveryStore && (ctx.action === "send" || ctx.action === "create" || ctx.action === "setGoal")) {
          const persistStartedAt = timingNow();
          const persistRecord = {
            id: receiptId,
            action: ctx.action,
            deviceId,
            selectionToken,
            operationScope: currentScope,
            recoveryScope: currentScope,
            payload: { threadId, projectId: input.projectId, backend: input.backend, instanceId: input.instanceId, clientUserMessageId: clientMessageId },
            draft: draftSnapshot,
            time: this.deps.now(),
          };
          try {
            await activeRecoveryStore.activate(currentScope, { replace: false });
            if (this.deps.receiptStore.getState().authEpoch !== authEpoch) {
              throw Object.assign(new Error("设备授权已更换，操作未提交。"), { notSubmitted: true });
            }
            await activeRecoveryStore.put(currentScope, [
              { kind: "pending", id: receiptId, value: persistRecord },
              { kind: "active", id: receiptId, value: { id: receiptId } },
            ]);
            recoveryRef = receiptId;
            if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
              this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { recoveryRef }, authEpoch);
            }
            timing.markStage("receiptPersistMs", Math.max(0, timingNow() - persistStartedAt));
          } catch (error) {
            if ((error as { readonly notSubmitted?: boolean })?.notSubmitted === true || this.deps.receiptStore.getState().authEpoch !== authEpoch) {
              if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
                this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
              }
              recoveryStageError = error;
              hasRecoveryStageError = true;
            } else if ((error as { readonly name?: string })?.name === "RecoveryAuthorizationError") {
              // 对齐 6072e9be6 基线（pending.js:167）：RecoveryAuthorizationError 表示跨页面授权已更换而非本地存储损坏，
              // 必须阻断过期授权页面提交，绝不误报“浏览器本地草稿存储不可用”并继续发请求。
              this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
              const wrapped = error instanceof Error ? error : new Error(String(error));
              recoveryStageError = Object.assign(new Error(recoveryStorageMessage(wrapped, true)), {
                name: "RecoveryAuthorizationError",
                notSubmitted: true,
              });
              hasRecoveryStageError = true;
            } else if (!smallInputStorageRecord(persistRecord)) {
              this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
              const wrapped = error instanceof Error ? error : new Error(String(error));
              recoveryStageError = Object.assign(new Error(recoveryStorageMessage(wrapped, true)), { notSubmitted: true });
              hasRecoveryStageError = true;
            } else {
              this.reportNotice("浏览器本地草稿存储不可用；本次回执将保存在会话存储，未发送草稿仅保留在本页。", true);
            }
          }
        }
        if (hasRecoveryStageError) {
          timing.setContext({ outcome: "failed" });
          return buildRecoveryStageFailedOutcome(this.outcomeBase(ctx), recoveryStageError, this.runtimeHooks.onAuthorizationChanged);
        }
        timing.markStage("precheckMs", Math.max(0, timingNow() - precheckStartedAt));
        if (typeof input.prepareAsync === "function" && !(await input.prepareAsync())) {
          reportSendSubmitBlocked({
            action: ctx.action,
            backend: effectiveInput.backend,
            stage: "submit_controller",
            reasonCode: "prepare_async_cancelled",
            requestId: ctx.receiptId,
            creating: effectiveInput.creating,
            instanceId: effectiveInput.instanceId || undefined,
            threadId,
            silent: true,
          });
          this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
          return { ...this.outcomeBase(ctx), status: "cancelled" };
        }
        if (this.deps.receiptStore.getState().authEpoch !== authEpoch) {
          reportSendSubmitBlocked({
            action: ctx.action,
            backend: effectiveInput.backend,
            stage: "submit_controller",
            reasonCode: "auth_epoch_changed",
            requestId: ctx.receiptId,
            creating: effectiveInput.creating,
            instanceId: effectiveInput.instanceId || undefined,
            threadId,
            targetChanged: true,
            silent: true,
          });
          return { ...this.outcomeBase(ctx), status: "cancelled" };
        }
        ctx.disposition = this.resolveDispositionAfterPrepare(ctx);
        const payload = buildSubmitPayload(effectiveInput, ctx.disposition, clientMessageId, null);
        // 按 6072e9be6 恢复（LP-0177）：提交时将原草稿快照登记到 submittedDrafts（显式权限仅记原草稿显式值，不含发送阶段补齐的默认权限），供回执结案 matchingDraft 校验。
        submittedDrafts.set(payload, {
          ...draftSnapshot,
          permissionMode: effectiveInput.draft.explicitPermissionMode ?? undefined,
        });
        ctx.submittedPayload = payload;
        const { imageCount, fileCount } = countDraftTimingAttachments(effectiveInput.draft);
        timing.setContext({
          requestId: ctx.receiptId,
          action: ctx.action,
          backend: effectiveInput.backend,
          instanceId: effectiveInput.instanceId || "",
          threadId: effectiveInput.creating ? "" : threadId || "",
          model: effectiveInput.draft.model || "",
          reasoningEffort: effectiveInput.draft.reasoningEffort || "",
          permissionMode: effectiveInput.draft.permissionMode || "",
          clientUserMessageId: clientMessageId,
          promptChars: typeof payload.prompt === "string" ? payload.prompt.length : (input.draft.text ?? "").length,
          imageCount,
          fileCount,
        });
        const canChallengeTrust = input.creating === true && input.backend === "claude" && input.requireClaudeProjectTrust !== false;
        let trustChallengeHandled = false;
        let env: ReceiptEnvelope<SendResultPayload>;
        try {
          const requestStartedAt = timingNow();
          env = await runSubmitActionWithReceiptProbe<SendResultPayload>({
            action: ctx.action,
            payload,
            receiptId: ctx.receiptId,
            isSidePanel: input.isSidePanel,
            abandonmentEnabled: this.isReceiptAbandonmentEnabled(input.capabilities),
            inFlightReceiptIds: this.inFlightSubmitReceiptIds,
            callJson: this.deps.callJson,
            timingNow,
            setTimer: this.setTimerFn,
            clearTimer: this.clearTimerFn,
          });
          timing.markStage("requestMs", Math.max(0, timingNow() - requestStartedAt));
        } catch (firstError) {
          const thrownChallenge = canChallengeTrust ? extractClaudeUntrustedChallenge(firstError) : null;
          if (!thrownChallenge) throw firstError;
          trustChallengeHandled = true;
          const retried = await this.confirmAndRetryUntrustedClaudeCreate({
            ctx,
            input,
            effectiveInput,
            draftSnapshot,
            deviceId,
            selectionToken,
            isCreateStillCurrent,
            timing,
            timingNow,
            syncEntry,
            challenge: thrownChallenge,
          });
          if (retried.kind === "outcome") return retried.outcome;
          env = retried.env;
        }
        if (this.deps.receiptStore.getState().authEpoch !== authEpoch) {
          timing.setContext({ outcome: "aborted" });
          return { ...this.outcomeBase(ctx), status: "cancelled" };
        }
        if (!trustChallengeHandled && canChallengeTrust && normalizeReceiptEnvelopeState(env) === "failed") {
          const envChallenge = extractClaudeUntrustedChallenge(env.result);
          if (envChallenge) {
            const retried = await this.confirmAndRetryUntrustedClaudeCreate({
              ctx,
              input,
              effectiveInput,
              draftSnapshot,
              deviceId,
              selectionToken,
              isCreateStillCurrent,
              timing,
              timingNow,
              syncEntry,
              challenge: envChallenge,
            });
            if (retried.kind === "outcome") return retried.outcome;
            env = retried.env;
            if (this.deps.receiptStore.getState().authEpoch !== authEpoch) {
              timing.setContext({ outcome: "aborted" });
              return { ...this.outcomeBase(ctx), status: "cancelled" };
            }
          }
        }
        return await this.settleActionEnvelope(ctx, env, timing, timingNow, syncEntry);
      } catch (rawError) {
        if (hasRecoveryStageError) {
          throw rawError;
        }
        const err = toApiError(rawError, "消息发送失败");
        const rawObj = rawError as { readonly pendingFeedback?: boolean; readonly deliveryPending?: boolean; readonly code?: number } | null | undefined;
        const errCode =
          Number.isSafeInteger(rawObj?.code) && (rawObj?.code ?? 0) > 0
            ? rawObj?.code
            : Number.isSafeInteger(err.code) && (err.code ?? 0) > 0
              ? err.code
              : undefined;
        if (this.deps.receiptStore.getState().authEpoch !== authEpoch) {
          timing.setContext({ outcome: "aborted" });
          return { ...this.outcomeBase(ctx), status: "cancelled" };
        }
        timing.setContext({
          outcome: rawObj?.pendingFeedback || rawObj?.deliveryPending ? "pending" : classifyOperationErrorState(err) === "failed" ? "failed" : "unknown",
          ...(errCode !== undefined ? { errorCode: errCode } : {}),
        });
        if (rawObj?.pendingFeedback === true) {
          const msg = err.message || "操作结果待确认";
          if (!this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, ctx.receiptId)) {
            this.reportNotice(msg, true);
            return { ...this.outcomeBase(ctx), status: "pending", error: msg };
          }
          return await this.settleIncompleteSend(ctx, "pending", msg, rawError, syncEntry);
        }
        const incomplete = await this.settleIncompleteSend(
          ctx,
          classifyOperationErrorState(err) === "failed" ? "failed" : "unknown",
          err.message,
          rawError,
          syncEntry,
        );
        // 客户端传输超时（含 20s 分级超时或 5s 旁路双次 404 半开死连接快切）转入 unknown 后，
        // 当场触发首轮回执核对与未受理墓碑封口，无需额外干等 5s 轮询定时器即可立即接续已受理结果或安全解锁输入框。
        if (
          incomplete.status === "unknown" &&
          this.isReceiptAbandonmentEnabled(input.capabilities) &&
          (rawError as { readonly actionTimedOut?: boolean } | null | undefined)?.actionTimedOut === true
        ) {
          const immediate = await this.pollPendingReceipt(ownerKey, ctx.receiptId, {
            threadId: ctx.threadId,
            clientUserMessageId: ctx.clientMessageId,
            text: ctx.input.draft.text,
          });
          if (immediate.state === "completed" || immediate.state === "queued") {
            timing.setContext({ outcome: immediate.state === "queued" ? "queued" : "completed" });
            return { ...this.outcomeBase(ctx), status: immediate.state };
          }
          if (immediate.state === "pending") {
            timing.setContext({ outcome: "pending" });
            return { ...this.outcomeBase(ctx), status: "pending" };
          }
          if (immediate.state === "failed") {
            timing.setContext({ outcome: "failed" });
            return { ...this.outcomeBase(ctx), status: "failed", error: immediate.message ?? incomplete.error };
          }
        }
        return incomplete;
      } finally {
        const pendingNow = this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, ctx.receiptId);
        if (!pendingNow || pendingNow.receiptId !== ctx.receiptId) {
          this.preSendDraftBaselines.delete(ctx.receiptId);
        }
        timing.flush();
        this.sendSyncTracker.finalizeSubmit(submitLockKey, syncEntry);
      }
    } finally {
      this.inFlightSubmitOwners.delete(submitLockKey);
    }
  };

  recoverPendingSends = async (verifySteer: (ownerKey: ReceiptOwnerKey, threadId: string, clientId: string, receiptId: string) => Promise<unknown>) => {
    const initialState = this.deps.receiptStore.getState();
    const { authEpoch } = initialState;
    for (const { ownerKey, entry: pending } of initialState.listPendingEntries()) {
      const current = this.deps.receiptStore.getState();
      if (current.authEpoch !== authEpoch) return;
      // HTTP 仍在途的原生 sending 跳过不抢查；已进入 8s Fast-Ack 后台轮询（retryTimers 登记）的 sending 回执在断线重连后立即唤醒核对。
      if (!pending.receiptId || pending.invalid) continue;
      if (pending.state === "sending" && !this.retryTimers.has(pending.receiptId)) continue;
      if (this.retryTimers.has(pending.receiptId)) this.cancelPendingRetry(pending.receiptId);
      if (current.findPendingByReceiptId(ownerKey, pending.receiptId) !== pending) continue;
      if (pending.action === "steerQueued" && pending.threadId) {
        await verifySteer(ownerKey, pending.threadId, pending.clientMessageId, pending.receiptId);
      } else {
        await this.pollPendingReceipt(ownerKey, pending.receiptId);
      }
    }
  };

  // 按 6072e9be6 恢复（LP-0313）：旧位置 assets/harness/features/conversation/pending-state.js:59-103
  // 原生接受事件已到达时立即收敛回执，不再被慢速或未返回的查询挡住；仅承认稳定轮次下真实用户消息，排除发送占位与等待准入。
  private findAcceptedNativeMessage(threadId: string, clientMessageId: string): { readonly messageId: string | null } | null {
    if (!threadId || !/^[a-zA-Z0-9_-]{1,120}$/.test(clientMessageId)) return null;
    const slice = this.deps.liveStore.getState().byThreadId[threadId];
    if (!slice || !Array.isArray(slice.turns)) return null;
    for (const turn of slice.turns) {
      const turnRec = turn as unknown as {
        readonly id?: string | null;
        readonly turnId?: string | null;
        readonly pendingUserMessageAdmission?: boolean;
        readonly items?: readonly Record<string, unknown>[];
      };
      if (!(turnRec?.id || turnRec?.turnId) || turnRec.pendingUserMessageAdmission === true) continue;
      if (!Array.isArray(turnRec.items)) continue;
      for (const item of turnRec.items) {
        if (!item || typeof item !== "object") continue;
        const type = item.type;
        const isAcceptedUser = type === "userMessage" || (type === "steeringUserMessage" && item.status === "accepted");
        if (!isAcceptedUser || item.remotePendingInput === true || item.remoteCompactionInput === true) continue;
        if (item.clientId === clientMessageId || item.clientUserMessageId === clientMessageId) {
          const serverId = typeof item.serverUserMessageId === "string" && item.serverUserMessageId ? item.serverUserMessageId : null;
          const itemId = typeof item.id === "string" && item.id ? item.id : null;
          return { messageId: serverId ?? itemId };
        }
      }
    }
    return null;
  }

  private async recoverPendingDraftOrThrow(
    pending: PendingReceiptEntry | null | undefined,
    receiptId: string,
    threadId: string | null,
    reason?: string,
  ): Promise<void> {
    if (!pending) return;
    const action = pending.action ?? "send";
    if (!["send", "create", "editMessage"].includes(action) || pending.goalMode === true) return;
    // 按 6072e9be6 恢复（LP-0492）：旧位置 assets/harness/features/composer/draft-restore.js:385-392
    if (pending.recoveryRef && !pending.draft) {
      throw new Error(MISSING_RECOVERY_DRAFT_MESSAGE);
    }
    if (!isOrdinaryInputPendingRecord(pending) || !pending.draft) return;
    if (action === "editMessage" && threadId) {
      const draftText = typeof pending.draft.text === "string" ? pending.draft.text : "";
      const draftQuotes = Array.isArray(pending.draft.quotes) ? (pending.draft.quotes as TopQuoteCard[]) : [];
      if (draftText.trim().length > 0 || draftQuotes.length > 0) {
        await this.persistFailedRecovery({
          id: receiptId,
          key: threadId,
          scope: this.scope(),
          action: "editMessage",
          reason,
          draft: {
            text: draftText,
            fileMentions: [],
            skills: [],
            inlineQuotes: [],
            quotes: draftQuotes,
            attachments: [],
            goalMode: false,
            scheduledAtMs: null,
          },
        });
      }
      return;
    }
    const recoveryDraft = normalizeDraft(pending.draft as ComposerSubmitDraft);
    if (!isComposerDraftEmpty(recoveryDraft)) {
      const targetKey = action === "create" ? NEW_CHAT_DRAFT_KEY : (threadId ?? NEW_CHAT_DRAFT_KEY);
      const effectiveScope = this.scope();
      const saved = await this.persistFailedRecovery({
        id: receiptId,
        key: targetKey,
        scope: effectiveScope,
        action: "sendMessage",
        reason,
        draft: recoveryDraft,
      });
      // 按 6072e9be6 恢复（LP-0521 / LP-0572）：旧位置 assets/harness/features/composer/draft-restore.js:440-486
      // 若宿主允许直接回填当前空/同内容输入框且非编辑态，或宿主尚未挂载/未打开该会话且磁盘槽位为空或同内容，
      // 均同步落盘草稿并移除冗余失败恢复条（sessionRecovery 保留到成功发送）；仅当前会话编辑态或已有不同草稿时保留恢复条。
      const targetThreadId = action === "create" ? null : threadId;
      let shouldPersistAndClean = false;
      if (typeof this.runtimeHooks.onAutoRestoreDraft === "function") {
        const result = await this.runtimeHooks.onAutoRestoreDraft(targetThreadId, recoveryDraft, saved);
        if (result === true || result === "applied") {
          shouldPersistAndClean = true;
        } else if (result === "inactive") {
          const existingDisk = await this.draftAdapter.loadDraft(effectiveScope, targetThreadId).catch(() => null);
          shouldPersistAndClean =
            !existingDisk ||
            isComposerDraftEmpty(existingDisk) ||
            matchingDraft(existingDisk as unknown as Record<string, unknown>, recoveryDraft as unknown as Record<string, unknown>);
        }
      } else {
        const existingDisk = await this.draftAdapter.loadDraft(effectiveScope, targetThreadId).catch(() => null);
        shouldPersistAndClean =
          !existingDisk ||
          isComposerDraftEmpty(existingDisk) ||
          matchingDraft(existingDisk as unknown as Record<string, unknown>, recoveryDraft as unknown as Record<string, unknown>);
      }
      if (shouldPersistAndClean) {
        await this.draftAdapter.saveDraft(effectiveScope, targetThreadId, recoveryDraft);
        if (!saved.sessionRecovery) {
          await this.draftAdapter.removeFailedRecovery(effectiveScope, saved.id).catch(() => {});
          const recoveryStore = this.resolveRecoveryStore();
          if (recoveryStore) {
            void Promise.resolve(recoveryStore.remove(effectiveScope, "failed", saved.id)).catch(() => {});
          }
          this.notifyFailedRecoveries();
        }
      }
    }
  }

  private async settleQueueActionReceipt(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    pending: PendingReceiptEntry,
    receiptId: string,
    state: "completed" | "failed" | "pending" | "unknown",
    result: SendResultPayload | undefined,
  ): Promise<{ readonly state: "completed" | "queued" | "pending" | "unknown" | "failed"; readonly confirmed?: boolean; readonly message?: string }> {
    const action = pending.action ?? "";
    const threadId = pending.threadId ?? "";
    const clientMessageId = pending.clientMessageId;
    const expectedMessageId = pending.messageId ?? clientMessageId;
    const queueHooks = this.runtimeHooks.queueHooks;
    const isQueueAction = QUEUE_RECEIPT_ACTIONS.has(action);

    if (state === "pending") {
      this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
      this.schedulePendingRetry(ownerKey, receiptId, 2000, { threadId, clientUserMessageId: clientMessageId });
      return { state: "pending", message: result?.message };
    }
    if (state === "unknown") {
      this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
      if (queuedEditActions.has(action)) {
        const editId = pending.editId ?? "";
        if (threadId && editId && typeof queueHooks?.checkQueuedMessageEdit === "function") {
          const checkState = await queueHooks.checkQueuedMessageEdit(threadId, editId);
          if (checkState?.operationPending) {
            this.schedulePendingRetry(ownerKey, receiptId, 2000, { threadId, clientUserMessageId: clientMessageId });
          }
        } else {
          this.reportNotice("队列编辑结果尚未确认，请更新远程服务后核对；不会重复保存或恢复消息。", true);
        }
      } else if (isQueueAction) {
        this.schedulePendingRetry(ownerKey, receiptId, 5000, { threadId, clientUserMessageId: clientMessageId });
      }
      return { state: "unknown", message: result?.message };
    }

    // 按 6072e9be6 恢复（LP-0570）：旧位置 assets/harness/features/conversation/pending.js:586-704
    if (isQueueAction) {
      if (state === "completed") {
        const sameThread = result?.threadId === threadId;
        const sameMessage = result?.messageId === expectedMessageId;
        const legacySnapshotCompatible = action !== "steerQueued" && result?.messageId === undefined && Array.isArray(result?.queuedMessages);
        if (!sameThread || (!sameMessage && !legacySnapshotCompatible)) {
          this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
          this.reportNotice("队列操作回执的会话或消息不匹配，原请求标识已保留，请继续核对原回执。", true);
          return { state: "unknown" };
        }
        this.cancelPendingRetry(receiptId);
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        if (threadId && Array.isArray(result?.queuedMessages)) {
          syncQueueSnapshot(this.deps.liveStore, threadId, result, { authoritative: false, updatedAt: this.deps.now() });
        }
        if (action === "steerQueued" && threadId && expectedMessageId) {
          if (typeof queueHooks?.confirmQueuedSteerDisplay === "function") {
            queueHooks.confirmQueuedSteerDisplay(threadId, expectedMessageId, result, ownerKey);
          } else {
            this.deps.receiptStore
              .getState()
              .recordConfirmedMessage(
                ownerKey,
                { clientMessageId, threadId, turnId: result?.turnId ?? null, messageId: expectedMessageId, status: "confirmed" },
                authEpoch,
              );
          }
          this.clearThreadUnreadOnSend(threadId, this.scope());
        }
        if (action === "removeQueued" && pending.returnDraft === true && threadId) {
          queueHooks?.applyWithdrawnQueuedMessageDraft?.(
            threadId,
            { ...(result ?? {}), messageId: expectedMessageId },
            { fallbackDraft: pending.draft ?? null, interactive: false },
          );
        }
        await this.emitReceiptEvent(threadId, { kind: "queue_completed", action, payload: { threadId, messageId: expectedMessageId }, result });
        // 按 6072e9be6 恢复（LP-0055）：旧位置 assets/harness/features/conversation/conversation-pane.js:425-431,2759-2774
        // queue_completed 结案后：steerQueued 触发线程重读；pauseQueued/resumeQueued/removeQueued 统一触发 /api/read/queue 权威重读。
        if (threadId) {
          if (action === "steerQueued") {
            await Promise.resolve(this.runtimeHooks.onReloadThread?.(threadId)).catch(() => {});
          } else {
            await Promise.resolve(queueHooks?.reloadQueue?.(threadId)).catch(() => {});
          }
        }
        return { state: "completed", confirmed: true };
      }
      this.cancelPendingRetry(receiptId);
      this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
      const errMsg = result?.message || "队列操作未完成，请核对原消息";
      this.reportNotice(errMsg, true);
      await this.emitReceiptEvent(threadId, { kind: "queue_failed", action, payload: { threadId, messageId: expectedMessageId }, result });
      // 按 6072e9be6 恢复（LP-0055）：旧位置 assets/harness/features/conversation/conversation-pane.js:2775-2782
      // pauseQueued / resumeQueued 回执失败（如 409）后主动重刷权威队列，清除滞留的过期排队项。
      if (threadId && (action === "pauseQueued" || action === "resumeQueued")) {
        await Promise.resolve(queueHooks?.reloadQueue?.(threadId)).catch(() => {});
      }
      return { state: "failed", confirmed: false, message: errMsg };
    }

    if (action === "reorderQueued") {
      this.cancelPendingRetry(receiptId);
      this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
      if (state === "completed") {
        if (threadId) {
          if (queueHooks?.applyQueueReorderResult) queueHooks.applyQueueReorderResult(threadId, result);
          else if (Array.isArray(result?.queuedMessages))
            syncQueueSnapshot(this.deps.liveStore, threadId, result, { authoritative: false, updatedAt: this.deps.now() });
        }
        return { state: "completed", confirmed: true };
      }
      if (threadId) void queueHooks?.reloadQueue?.(threadId).catch(() => {});
      const errMsg = result?.message || "队列排序未完成，请重新核对顺序";
      this.reportNotice(errMsg, true);
      return { state: "failed", confirmed: false, message: errMsg };
    }

    if (queuedEditActions.has(action)) {
      this.cancelPendingRetry(receiptId);
      this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
      const editId = pending.editId ?? "";
      if (state === "completed") {
        queueHooks?.completeQueuedEditAction?.(action, { threadId, editId }, result);
        return { state: "completed", confirmed: true };
      }
      if (action === "beginQueuedEdit" && threadId && editId) {
        const target = queuedEditById(threadId, editId) ?? { threadId, editId };
        queueHooks?.finishQueuedMessageEdit?.(target);
      }
      const errMsg = result?.message || "队列编辑操作未完成，草稿已保留";
      this.reportNotice(errMsg, true);
      return { state: "failed", confirmed: false, message: errMsg };
    }

    return { state };
  }

  private async verifySteerQueuedAfter404(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    pending: PendingReceiptEntry,
    stale: () => boolean,
  ): Promise<{ readonly state: "completed" | "unknown"; readonly confirmed?: boolean }> {
    const threadId = pending.threadId ?? "";
    const messageId = pending.messageId ?? pending.clientMessageId;
    const action = pending.action ?? "";
    // 按 6072e9be6 恢复（LP-0571）：旧位置 assets/harness/features/conversation/pending.js:800-845
    // 仅 steerQueued 且 Claude/AGY 会话才走 queue + history 双源原生核对；pauseQueued/resumeQueued/removeQueued 绝不误判为引导成功。
    if (action === "steerQueued" && threadId && (claudeThreadId(threadId) || antigravityThreadId(threadId))) {
      const queue = await this.deps.callJson<QueueSnapshotFields & { readonly threadId?: string }>("/api/read/queue", { threadId }).catch(() => null);
      if (stale()) return { state: "unknown" };
      if (
        queue?.threadId === threadId &&
        Array.isArray(queue.queuedMessages) &&
        !queue.queuedMessages.some(message => (message as { readonly id?: string })?.id === messageId)
      ) {
        const history = await this.deps
          .callJson<{ readonly threadId?: string; readonly data?: readonly { readonly items?: readonly Record<string, unknown>[] }[] }>("/api/read/history", {
            threadId,
          })
          .catch(() => null);
        if (stale()) return { state: "unknown" };
        const matchedItem =
          history?.threadId === threadId && Array.isArray(history.data)
            ? history.data
                .flatMap(turn => (Array.isArray(turn?.items) ? turn.items : []))
                .find(
                  (item: Record<string, unknown>) =>
                    item?.type === "userMessage" &&
                    (item.clientId === messageId || item.clientId === pending.clientMessageId) &&
                    item.remotePendingInput !== true,
                )
            : null;
        if (matchedItem) {
          this.cancelPendingRetry(pending.receiptId ?? pending.clientMessageId);
          this.deps.receiptStore.getState().clearPending(ownerKey, pending.clientMessageId);
          // 按 6072e9be6 恢复（LP-0055）：旧位置 assets/harness/features/conversation/conversation-pane.js:2854-2860
          // 先确认引导正文展示并按 /api/read/queue 权威同步剩余队列，再触发线程重读保证主/侧正文与队列严格一致。
          if (typeof this.runtimeHooks.queueHooks?.confirmQueuedSteerDisplay === "function") {
            this.runtimeHooks.queueHooks.confirmQueuedSteerDisplay(threadId, messageId, { ok: true, threadId, messageId }, ownerKey);
          } else {
            const steeredText = typeof matchedItem.text === "string" ? matchedItem.text : undefined;
            this.deps.receiptStore
              .getState()
              .recordConfirmedMessage(
                ownerKey,
                { clientMessageId: pending.clientMessageId, threadId, turnId: null, messageId, status: "confirmed", text: steeredText },
                authEpoch,
              );
          }
          syncQueueSnapshot(this.deps.liveStore, threadId, queue, { authoritative: true, updatedAt: this.deps.now() });
          this.clearThreadUnreadOnSend(threadId, this.scope());
          await this.emitReceiptEvent(threadId, { kind: "steer_404_confirmed", action, payload: { threadId, messageId }, result: queue });
          await Promise.resolve(this.runtimeHooks.onReloadThread?.(threadId)).catch(() => {});
          return { state: "completed", confirmed: true };
        }
      }
    }
    if (!stale()) this.markPendingUnknown(ownerKey, pending.clientMessageId, authEpoch, undefined, true);
    return { state: "unknown" };
  }

  private clearOwnerConfirmedDisplays(ownerKey: ReceiptOwnerKey, threadId: string): void {
    const store = this.deps.receiptStore.getState();
    const ids = store.getConfirmedMessagesForThread(ownerKey, threadId).map(record => record.clientMessageId);
    if (ids.length > 0) {
      store.removeConfirmedMessages(ownerKey, ids);
    }
  }

  // 按 6072e9be6 恢复（LP-0056）：旧位置 assets/harness/features/conversation/session-model.js:applyPaneQueueSnapshotOrReload
  // 回执结算同步非权威队列快照时，跨 epoch 触发 needsReload 或服务端标记 queueSyncPending:true 均须补读权威队列。
  private syncQueueAndReloadIfNeeded(threadId: string, payload: (QueueSnapshotFields & { readonly queueSyncPending?: boolean }) | null | undefined): void {
    const synced = syncQueueSnapshot(this.deps.liveStore, threadId, payload, { authoritative: false, updatedAt: this.deps.now() });
    if (synced?.outcome.decision === "needsReload" || payload?.queueSyncPending === true) {
      void Promise.resolve(this.runtimeHooks.queueHooks?.reloadQueue?.(threadId)).catch(() => {});
    }
  }

  private isQueueSendRecoveryEnabled(): boolean {
    return (protocolSession?.capabilities as Record<string, boolean | undefined> | undefined)?.queueSendRecovery !== false;
  }

  private isReceiptAbandonmentEnabled(explicitCaps?: Readonly<Record<string, boolean | undefined>> | null): boolean {
    if (isReceiptAbandonmentCapabilityEnabled(explicitCaps)) return true;
    if (isReceiptAbandonmentCapabilityEnabled(this.lastObservedCapabilities)) return true;
    return isReceiptAbandonmentCapabilityEnabled(protocolSession?.capabilities);
  }

  private async recoverAndClearNotDeliveredPending(params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly currentScope: ReturnType<ComposerControllerRuntime["scope"]>;
    readonly pending: PendingReceiptEntry | null | undefined;
    readonly receiptId: string;
    readonly threadId: string | null;
    readonly clientMessageId: string;
    readonly message: string;
    readonly fallbackErrorMessage?: string;
    readonly stale: () => boolean;
    readonly text?: string;
    readonly clearPreSendBaseline?: boolean;
    readonly afterCleared?: () => Promise<void>;
  }): Promise<{ readonly state: "failed" | "unknown"; readonly confirmed?: boolean; readonly message?: string }> {
    const {
      ownerKey,
      currentScope,
      pending,
      receiptId,
      threadId,
      clientMessageId,
      message,
      fallbackErrorMessage,
      stale,
      text,
      clearPreSendBaseline,
      afterCleared,
    } = params;
    try {
      await this.recoverPendingDraftOrThrow(pending, receiptId, threadId, message);
    } catch (failure) {
      const errMsg = failure instanceof Error && failure.message ? failure.message : (fallbackErrorMessage ?? "输入恢复失败，原请求回执已保留，请勿重新发送。");
      this.reportNotice(errMsg, true);
      this.schedulePendingRetry(ownerKey, receiptId, 5000, { threadId, clientUserMessageId: clientMessageId, text });
      return { state: "failed", confirmed: false, message: errMsg };
    }
    if (stale()) return { state: "unknown" };
    if (clearPreSendBaseline) {
      this.preSendDraftBaselines.delete(receiptId);
    }
    this.cancelPendingRetry(receiptId);
    this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
    this.cleanupRecoveryReceipt(currentScope, receiptId);
    this.reportNotice(message, true);
    if (afterCleared) {
      await afterCleared();
    }
    return { state: "failed", confirmed: false, message };
  }

  private async settleAbandonedOrAdmittedAfter404(params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly authEpoch: number;
    readonly pending: PendingReceiptEntry | null | undefined;
    readonly receiptId: string;
    readonly threadId: string | null;
    readonly clientMessageId: string;
    readonly action: string;
    readonly stale: () => boolean;
    readonly text?: string;
  }): Promise<{
    readonly state: "completed" | "queued" | "pending" | "unknown" | "failed";
    readonly confirmed?: boolean;
    readonly messageId?: string | null;
    readonly message?: string;
  } | null> {
    const { ownerKey, authEpoch, pending, receiptId, threadId, clientMessageId, action, stale, text } = params;
    const outcome = await requestAbandonUnadmittedReceipt<SendResultPayload>({
      receiptId,
      action,
      createdAtMs: pending?.createdAt,
      nowMs: this.deps.now(),
      abandonmentEnabled: this.isReceiptAbandonmentEnabled(),
      inFlightReceiptIds: this.inFlightSubmitReceiptIds,
      nextIdempotencyKey: () => createIdempotencyKey(this.deps.transport),
      callJson: this.deps.callJson,
      defaultNotDeliveredMessage: NOT_DELIVERED_RECOVERY_MESSAGE,
    });
    if (stale() || outcome.kind === "unavailable") return null;
    const currentScope = this.scope();
    if (outcome.kind === "abandoned") {
      if (action === "editMessage" && threadId) {
        noteLocalMessageEditFailed(threadId, clientMessageId);
        this.runtimeHooks.onCancelMessageEdit?.(threadId);
      }
      return await this.recoverAndClearNotDeliveredPending({
        ownerKey,
        currentScope,
        pending,
        receiptId,
        threadId,
        clientMessageId,
        message: outcome.message,
        stale,
        text,
        clearPreSendBaseline: true,
        afterCleared: threadId
          ? async () => {
              await this.emitReceiptEvent(threadId, {
                kind: "send_settled",
                action,
                completed: false,
                queued: false,
                result: outcome.resultPayload,
              });
            }
          : undefined,
      });
    }
    const targetState = normalizeReceiptEnvelopeState(outcome.targetReceipt);
    if (targetState === "completed") {
      return await this.settlePolledCompletedReceipt({
        ownerKey,
        authEpoch,
        currentScope,
        receiptId,
        clientMessageId,
        threadId,
        action,
        pending,
        resultPayload: outcome.targetReceipt.result,
        fallbackText: text,
      });
    }
    if (targetState === "pending") {
      this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { state: "sending" }, authEpoch);
      this.schedulePendingRetry(ownerKey, receiptId, 2000, { threadId, clientUserMessageId: clientMessageId, text });
      return { state: "pending", message: outcome.targetReceipt.result?.message };
    }
    return null;
  }

  // 按 6072e9be6 恢复（LP-0290）：旧位置 assets/harness/features/conversation/pending-state.js:68-135
  // 对 send / editMessage 的 pending / unknown / 404 回执只读核对本地原生消息或 /api/read/sendState（旧服务回退 queue+history）。
  private async confirmPendingSendViaServer(
    threadId: string,
    clientMessageId: string,
    isEdit: boolean,
    resultHint?: { readonly threadId?: string; readonly clientUserMessageId?: string } | null,
  ): Promise<Record<string, unknown> | null> {
    if (!threadId || !/^[a-zA-Z0-9_-]{1,120}$/.test(clientMessageId)) return null;
    if (resultHint?.threadId && resultHint.threadId !== threadId) return null;
    if (resultHint?.clientUserMessageId && resultHint.clientUserMessageId !== clientMessageId) return null;
    const nativeMatch = this.findAcceptedNativeMessage(threadId, clientMessageId);
    if (nativeMatch) {
      return {
        ok: true,
        confirmed: true,
        deliveryState: "accepted",
        threadId,
        clientUserMessageId: clientMessageId,
        messageId: nativeMatch.messageId,
      };
    }
    if (this.isQueueSendRecoveryEnabled()) {
      const st = await this.deps.callJson<Record<string, unknown>>(
        "/api/read/sendState",
        { threadId, clientUserMessageId: clientMessageId },
        { resourcePriority: "background" },
      );
      if (st?.threadId !== threadId || st.clientUserMessageId !== clientMessageId) return null;
      // AGY 首次观察超时后原生仍可能明确拒绝；这是失败终态而非已送达，错误必须保留原文。
      if (st.deliveryState === "failed" && st.confirmed === false && antigravityThreadId(threadId) && typeof st.message === "string") {
        return { ...st, ok: false };
      }
      const confirmedAccepted =
        st.confirmed === true && (isEdit ? st.deliveryState === "accepted" : st.deliveryState === "accepted" || st.deliveryState === "queued");
      return confirmedAccepted ? st : null;
    }
    const queue = await this.deps.callJson<{ readonly threadId?: string; readonly queuedMessages?: readonly Record<string, unknown>[] }>(
      "/api/read/queue",
      { threadId },
      { resourcePriority: "background" },
    );
    const queued =
      queue?.threadId === threadId && Array.isArray(queue.queuedMessages)
        ? queue.queuedMessages.find(m => (m.clientUserMessageId ?? m.clientId ?? m.id) === clientMessageId)
        : null;
    if (queued && !isEdit) {
      return { ...queue, ok: true, confirmed: true, deliveryState: "queued", clientUserMessageId: clientMessageId, messageId: queued.id };
    }
    const history = await this.deps.callJson<{
      readonly threadId?: string;
      readonly data?: readonly { readonly items?: readonly Record<string, unknown>[] }[];
    }>("/api/read/history", { threadId, cursor: null }, { resourcePriority: "background" });
    const items = history?.threadId === threadId && Array.isArray(history.data) ? history.data.flatMap(t => t.items ?? []) : [];
    const delivered = items.find(
      item =>
        (item.type === "userMessage" || (item.type === "steeringUserMessage" && item.status === "accepted")) &&
        item.remotePendingInput !== true &&
        item.remoteCompactionInput !== true &&
        (item.clientId === clientMessageId || item.clientUserMessageId === clientMessageId),
    );
    return delivered ? { ok: true, confirmed: true, deliveryState: "accepted", threadId, clientUserMessageId: clientMessageId, messageId: delivered.id } : null;
  }

  // 按 6072e9be6 恢复（LP-0290）：旧位置 assets/harness/features/conversation/pending-state.js:137-158
  // 仅接受 Claude 同一消息明确未派发的证据（notDelivered + notSent:true + !confirmed + !outcomeUnknown）；旧服务仅按时间超时仍保持未知。
  private async checkClaudeSendNotDelivered(threadId: string, clientMessageId: string): Promise<boolean> {
    if (!threadId || !clientMessageId || !claudeThreadId(threadId) || !this.isQueueSendRecoveryEnabled()) return false;
    const st = await this.deps.callJson<Record<string, unknown>>(
      "/api/read/sendState",
      { threadId, clientUserMessageId: clientMessageId },
      { resourcePriority: "background" },
    );
    return (
      st?.threadId === threadId &&
      st.clientUserMessageId === clientMessageId &&
      st.deliveryState === "notDelivered" &&
      st.notSent === true &&
      st.confirmed !== true &&
      st.outcomeUnknown !== true
    );
  }

  private captureTargetReceipt(ownerKey: ReceiptOwnerKey, receiptId: string) {
    return this.deps.captureReceipt(ownerKey, receiptId);
  }

  private shouldSelectCreatedThreadInView(pending: PendingReceiptEntry | null | undefined): boolean {
    if (typeof this.runtimeHooks.isCreationTargetInView === "function") {
      return this.runtimeHooks.isCreationTargetInView({
        projectId: pending?.projectId ?? null,
        backend: pending?.backend ?? null,
        instanceId: pending?.instanceId ?? null,
      });
    }
    if (this.deps.sessionStore.getState().selectedThreadId) return false;
    if (readMainSessionState().selectedId) return false;
    return true;
  }

  private notifyClearSubmittedDraft(
    ownerKey: ReceiptOwnerKey,
    action: string,
    threadId: string | null,
    creating: boolean,
    pending: PendingReceiptEntry | null | undefined,
    preSendDraftBaseline?: DraftPersistenceBaseline | null,
  ): void {
    // 仅主/侧边输入区的 send / create 提交允许清理编辑区草稿，防止无草稿快照的队列/其他动作误触发清稿。
    if (action !== "send" && action !== "create") return;
    const targetDraftKey = creating ? NEW_CHAT_DRAFT_KEY : threadId;
    const stalePreSendDraft =
      preSendDraftBaseline &&
      preSendDraftBaseline.storedRecord &&
      this.draftAdapter.isDraftBaselineUntouched?.(preSendDraftBaseline.scope, targetDraftKey, preSendDraftBaseline)
        ? preSendDraftBaseline.storedRecord
        : null;
    this.sendSyncTracker.notifySubmittedDraftClear(
      {
        ownerKey,
        action,
        threadId,
        creating,
        submittedDraft: pending?.draft as Partial<ComposerDraftPayload> | null | undefined,
        ...(stalePreSendDraft ? { stalePreSendDraft } : {}),
      },
      this.runtimeHooks.onClearSubmittedDraft,
    );
  }

  private async settlePolledNativeMatchedReceipt(params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly authEpoch: number;
    readonly currentScope: string;
    readonly receiptId: string;
    readonly clientMessageId: string;
    readonly threadId: string;
    readonly action: string;
    readonly pending: PendingReceiptEntry | null | undefined;
    readonly nativeMessageId: string | null;
    readonly fallbackText?: string;
  }): Promise<{
    readonly state: "completed" | "queued";
    readonly confirmed: true;
    readonly messageId: string | null;
  }> {
    const { ownerKey, authEpoch, currentScope, receiptId, clientMessageId, threadId, action, pending, nativeMessageId, fallbackText } = params;
    const claimedBaseline = this.takePreSendDraftBaseline(receiptId, pending);
    const claimedSync = this.sendSyncTracker.claimPendingEntry(ownerKey, receiptId);
    try {
      this.cancelPendingRetry(receiptId);
      this.clearThreadUnreadOnSend(threadId, currentScope);
      const syntheticResult: SendResultPayload = {
        deliveryState: "accepted",
        threadId,
        ...(nativeMessageId ? { messageId: nativeMessageId } : {}),
      };
      if (action === "editMessage") {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        this.cleanupRecoveryReceipt(currentScope, receiptId);
        const editHandoff = this.runtimeHooks.onApplyAcceptedMessageEdit?.({
          threadId,
          turnId: pending?.editPayload?.turnId ?? pending?.turnId ?? null,
          messageId: pending?.editPayload?.messageId ?? null,
          prompt: pending?.draft?.text ?? fallbackText ?? "",
          quotes: pending?.draft?.quotes ?? null,
          clientUserMessageId: clientMessageId,
          result: syntheticResult,
        });
        if (!editHandoff) {
          this.clearOwnerConfirmedDisplays(ownerKey, threadId);
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        } else if (!editHandoff.applied && !editHandoff.needsFullSelect) {
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        }
        await this.emitReceiptEvent(threadId, { kind: "send_settled", action, completed: true, queued: false, result: syntheticResult, editHandoff });
        return { state: "completed", confirmed: true, messageId: nativeMessageId };
      }
      const state = this.confirmDirectOrQueued(ownerKey, authEpoch, threadId, clientMessageId, {
        isQueued: false,
        messageId: nativeMessageId ?? undefined,
        text: fallbackText ?? pending?.draft?.text,
        content: buildConfirmedUserContent(pending?.draft, fallbackText),
      });
      if (action === "send") {
        this.notifyClearSubmittedDraft(ownerKey, action, threadId, false, pending, claimedBaseline);
      }
      this.cleanupRecoveryReceipt(currentScope, receiptId);
      await this.cleanupSubmittedDraftAndSessionRecoveries(threadId);
      await this.emitReceiptEvent(threadId, { kind: "send_settled", action, completed: true, queued: false, result: syntheticResult });
      return { state, confirmed: true, messageId: nativeMessageId };
    } finally {
      this.sendSyncTracker.releaseEntry(claimedSync);
    }
  }

  private async settlePolledCompletedReceipt(params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly authEpoch: number;
    readonly currentScope: string;
    readonly receiptId: string;
    readonly clientMessageId: string;
    readonly threadId: string | null;
    readonly action: string;
    readonly pending: PendingReceiptEntry | null | undefined;
    readonly resultPayload: SendResultPayload | undefined;
    readonly fallbackText?: string;
  }): Promise<{
    readonly state: "completed" | "queued" | "unknown";
    readonly confirmed?: boolean;
    readonly messageId?: string | null;
    readonly message?: string;
  }> {
    const { ownerKey, authEpoch, currentScope, receiptId, clientMessageId, threadId, action, pending, resultPayload: r, fallbackText } = params;
    const resultThreadId = (r?.threadId ?? r?.conversationId ?? "").trim() || null;
    if (action === "send" && threadId && resultThreadId && resultThreadId !== threadId) {
      this.markPendingUnknown(ownerKey, clientMessageId, authEpoch, "回执会话标识与目标会话不一致");
      return { state: "unknown", confirmed: false, message: "回执会话标识与目标会话不一致" };
    }
    const resolvedThreadId = resultThreadId ?? threadId;
    const isQueued = action === "send" && isQueuedSendResult(r);
    const claimedBaseline = this.takePreSendDraftBaseline(receiptId, pending);
    const claimedSync = this.sendSyncTracker.claimPendingEntry(ownerKey, receiptId);
    const finishCreatedHandover = action === "create" ? this.sendSyncTracker.beginCreatedTargetHandover(claimedSync, resolvedThreadId) : () => {};
    try {
      this.cancelPendingRetry(receiptId);
      if (resolvedThreadId && ["send", "editMessage", "steerQueued", "setGoal", "retryTurn"].includes(action)) {
        this.clearThreadUnreadOnSend(resolvedThreadId, currentScope);
      }
      if (action === "editMessage" && resolvedThreadId) {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        this.cleanupRecoveryReceipt(currentScope, receiptId);
        // 用户要求（2026-12-03）：回执核对确认编辑送达后同样执行原位原子接替，不走 selectThread(force: true) 清屏。（LP-0571 按 6072e9be6 恢复）
        const editHandoff = this.runtimeHooks.onApplyAcceptedMessageEdit?.({
          threadId: resolvedThreadId,
          turnId: pending?.editPayload?.turnId ?? pending?.turnId ?? null,
          messageId: pending?.editPayload?.messageId ?? null,
          prompt: pending?.draft?.text ?? fallbackText ?? "",
          quotes: pending?.draft?.quotes ?? null,
          clientUserMessageId: clientMessageId,
          result: r,
        });
        if (!editHandoff) {
          this.clearOwnerConfirmedDisplays(ownerKey, resolvedThreadId);
          this.runtimeHooks.onCancelMessageEdit?.(resolvedThreadId);
          await this.runtimeHooks.onReloadThread?.(resolvedThreadId, { force: true });
        } else if (!editHandoff.applied && !editHandoff.needsFullSelect) {
          this.runtimeHooks.onCancelMessageEdit?.(resolvedThreadId);
        } else if (editHandoff.needsFullSelect === true) {
          await this.runtimeHooks.onReloadThread?.(resolvedThreadId, { force: true });
        }
        await this.emitReceiptEvent(resolvedThreadId, { kind: "send_settled", action, completed: true, queued: false, result: r, editHandoff });
        return { state: "completed", confirmed: true, messageId: r?.messageId ?? null };
      }
      if (action === "create") {
        this.confirmAcceptedSubmission(ownerKey, authEpoch, action, pending?.goalMode === true, resolvedThreadId, clientMessageId, r, {
          isQueued: false,
          turnId: r?.turnId,
          messageId: r?.messageId,
          text: fallbackText ?? pending?.draft?.text,
          content: buildConfirmedUserContent(pending?.draft, fallbackText),
        });
        this.notifyClearSubmittedDraft(ownerKey, action, resolvedThreadId, true, pending, claimedBaseline);
        this.cleanupRecoveryReceipt(currentScope, receiptId);
        // 先核对并清理已提交的 $new 草稿，再执行 selectCreatedThread（仅当用户在等待期间将 $new 改写为新未发草稿时才迁移至新会话），
        // 防止冷启动 202 慢创建结案时把刚发出的 $new 草稿反向拷入新会话或误删用户切去其他项目新写的未发草稿。
        // 若磁盘仍停留在发送前未改动的防抖旧快照，一并视为已提交草稿清理。
        const storedNewDraft = await this.draftAdapter.loadDraft(currentScope, null).catch(() => null);
        if (
          !storedNewDraft ||
          Boolean(pending?.draft && isMatchingSubmittedPendingDraft(storedNewDraft, pending.draft as Partial<ComposerDraftPayload>)) ||
          Boolean(claimedBaseline && this.draftAdapter.matchesUntouchedDraftBaseline?.(currentScope, NEW_CHAT_DRAFT_KEY, storedNewDraft, claimedBaseline))
        ) {
          await this.cleanupSubmittedDraftAndSessionRecoveries(NEW_CHAT_DRAFT_KEY);
        }
        // 按 6072e9be6 恢复（LP-0258）：慢创建回执完成时仅当当前视图仍停留或切回原新建目标才自动切入新会话；切到其他项目或会话时不误强切。
        const shouldSelect = Boolean(resolvedThreadId && this.shouldSelectCreatedThreadInView(pending));
        const selectTask = shouldSelect && resolvedThreadId ? this.runtimeHooks.onSelectCreatedThread?.(resolvedThreadId) : undefined;
        finishCreatedHandover();
        if (shouldSelect && resolvedThreadId) {
          await this.sendSyncTracker.syncAfterAccepted({
            entry: claimedSync,
            action,
            threadId: resolvedThreadId,
            turnId: r?.turnId ?? null,
            isQueued: false,
            authEpoch,
            syncTask: selectTask,
            reloadThread: this.runtimeHooks.onReloadThread,
          });
          await Promise.resolve(selectTask);
        }
        await this.emitReceiptEvent(resolvedThreadId, { kind: "send_settled", action, completed: true, queued: false, result: r });
        return { state: "completed", confirmed: true, messageId: r?.messageId ?? null };
      }
      if (resolvedThreadId) {
        this.syncQueueAndReloadIfNeeded(resolvedThreadId, r);
      }
      const opts = {
        isQueued,
        turnId: r?.turnId,
        messageId: r?.messageId,
        text: fallbackText ?? pending?.draft?.text,
        content: buildConfirmedUserContent(pending?.draft, fallbackText),
      };
      const settledState = this.confirmDirectOrQueued(ownerKey, authEpoch, resolvedThreadId, clientMessageId, opts);
      // 先同步清空编辑区仍匹配的草稿，再执行异步恢复清理与会话重读，杜绝释放期间暴露未发送上箭头。
      this.notifyClearSubmittedDraft(ownerKey, action, resolvedThreadId, false, pending, claimedBaseline);
      this.cleanupRecoveryReceipt(currentScope, receiptId);
      await this.cleanupSubmittedDraftAndSessionRecoveries(resolvedThreadId);
      await this.emitReceiptEvent(resolvedThreadId, { kind: "send_settled", action, completed: true, queued: isQueued, result: r });
      // 按 6072e9be6 恢复（LP-0055）：send 成功回执结案（非排队）后主/侧面板统一补读 /api/read/thread，使原生轮次接替并去重展示 1 次。
      if (resolvedThreadId && !isQueued) {
        const reloadTask = this.runtimeHooks.onReloadThread?.(resolvedThreadId);
        await this.sendSyncTracker.syncAfterAccepted({
          entry: claimedSync,
          action,
          threadId: resolvedThreadId,
          turnId: r?.turnId ?? null,
          isQueued: false,
          authEpoch,
          syncTask: reloadTask,
        });
        this.sendSyncTracker.releaseEntry(claimedSync);
        await Promise.resolve(reloadTask).catch(() => {});
      }
      return { state: settledState, confirmed: true, messageId: r?.messageId ?? null };
    } finally {
      finishCreatedHandover();
      this.sendSyncTracker.releaseEntry(claimedSync);
    }
  }

  pollPendingReceipt = async (
    ownerKey: ReceiptOwnerKey,
    receiptId: string,
    context: { readonly threadId?: string | null; readonly clientUserMessageId?: string; readonly text?: string } = {},
  ): Promise<{
    readonly state: "completed" | "queued" | "pending" | "unknown" | "failed";
    readonly confirmed?: boolean;
    readonly messageId?: string | null;
    readonly message?: string;
    readonly errorCode?: string;
    readonly onboardingCommand?: string;
    readonly instanceLabel?: string;
    readonly retainedAgyOnboarding?: boolean;
  }> => {
    const { authEpoch, pending, stale } = this.captureTargetReceipt(ownerKey, receiptId);
    if (stale()) return { state: "unknown" };
    if (context.threadId && pending?.threadId && context.threadId !== pending.threadId) return { state: "unknown" };
    if (context.clientUserMessageId && pending?.clientMessageId && context.clientUserMessageId !== pending.clientMessageId) return { state: "unknown" };
    const clientMessageId = context.clientUserMessageId ?? pending?.clientMessageId ?? receiptId;
    const threadId = context.threadId ?? pending?.threadId ?? null;
    const action = pending?.action ?? "send";
    const isGoalAction = action === "setGoal" || (action === "create" && pending?.goalMode === true);
    const isQueueOrEditAction = QUEUE_RECEIPT_ACTIONS.has(action) || action === "reorderQueued" || queuedEditActions.has(action);
    const currentScope = this.scope();
    const scopeMatched = !pending?.scope || pending.scope === "default" || currentScope === "default" || pending.scope === currentScope;
    const canConfirmNative = Boolean(pending && pending.receiptId === receiptId) && scopeMatched && (action === "send" || action === "editMessage");
    if (canConfirmNative && threadId && clientMessageId) {
      const nativeMatch = this.findAcceptedNativeMessage(threadId, clientMessageId);
      if (nativeMatch) {
        return await this.settlePolledNativeMatchedReceipt({
          ownerKey,
          authEpoch,
          currentScope,
          receiptId,
          clientMessageId,
          threadId,
          action,
          pending,
          nativeMessageId: nativeMatch.messageId,
          fallbackText: context.text,
        });
      }
    }
    try {
      const url = `/api/receipts/${encodeURIComponent(receiptId)}`;
      const env = await this.deps.callJson<ReceiptEnvelope<SendResultPayload>>(url, undefined, { resourcePriority: "background" });
      if (stale()) return { state: "unknown" };
      let state = normalizeReceiptEnvelopeState(env);
      let resultPayload: SendResultPayload | undefined = env.result;
      if (typeof pending?.agySending === "boolean") {
        this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { agySending: state === "pending" }, authEpoch);
      }
      if (isGoalAction && pending) {
        // 按 6072e9be6 恢复（LP-0571）：旧位置 assets/harness/features/conversation/pending.js:506-510
        const outcome = await this.runtimeHooks.onApplyGoalComposerReceipt?.(pending, { state, result: resultPayload }, { allowSelection: true });
        if (outcome === "pending") {
          this.schedulePendingRetry(ownerKey, receiptId, 2000, context);
          return { state: "pending" };
        }
        if (outcome === "succeeded") {
          this.cancelPendingRetry(receiptId);
          this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
          this.cleanupRecoveryReceipt(currentScope, receiptId);
          return { state: "completed", confirmed: true };
        }
        if (outcome === "failed") {
          this.cancelPendingRetry(receiptId);
          this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
          this.cleanupRecoveryReceipt(currentScope, receiptId);
          return { state: "failed", confirmed: false, message: resultPayload?.message };
        }
        if (state === "pending") {
          this.schedulePendingRetry(ownerKey, receiptId, 2000, context);
          return { state: "pending" };
        }
        return { state };
      }
      if (isQueueOrEditAction && pending) {
        return await this.settleQueueActionReceipt(ownerKey, authEpoch, pending, receiptId, state, resultPayload);
      }
      // 按 6072e9be6 恢复（LP-0290）：旧位置 assets/harness/features/conversation/pending.js:511-532
      // 仅对当前授权仍持有的 send / editMessage 待确认回执执行 /api/read/sendState 自动核对；unknown 且未命中时对 Claude 再查一次未派发结案判定。
      if (canConfirmNative && (state === "pending" || state === "unknown") && threadId) {
        const resultHint = resultPayload as { readonly threadId?: string; readonly clientUserMessageId?: string } | undefined;
        const effectiveClientId =
          typeof resultHint?.clientUserMessageId === "string" && resultHint.clientUserMessageId ? resultHint.clientUserMessageId : clientMessageId;
        const confirmed = effectiveClientId
          ? await this.confirmPendingSendViaServer(threadId, effectiveClientId, action === "editMessage", resultHint).catch(() => null)
          : null;
        if (stale()) return { state: "unknown" };
        if (confirmed) {
          state = confirmed.ok === false ? "failed" : "completed";
          resultPayload = confirmed as SendResultPayload;
        } else if (state === "unknown") {
          const abandoned = effectiveClientId ? await this.checkClaudeSendNotDelivered(threadId, effectiveClientId).catch(() => false) : false;
          if (stale()) return { state: "unknown" };
          if (abandoned) {
            state = "failed";
            resultPayload = { message: NOT_DELIVERED_RECOVERY_MESSAGE } as SendResultPayload;
          } else {
            this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
            if (typeof effectiveClientId === "string" && effectiveClientId) {
              this.schedulePendingRetry(ownerKey, receiptId, 5000, context);
            } else {
              this.reportNotice("回执缺少客户端消息标识，无法自动核对。请在会话中确认后再解除锁定。", true);
            }
            return { state: "unknown", message: resultPayload?.message };
          }
        }
      }
      if (state === "completed") {
        return await this.settlePolledCompletedReceipt({
          ownerKey,
          authEpoch,
          currentScope,
          receiptId,
          clientMessageId,
          threadId,
          action,
          pending,
          resultPayload,
          fallbackText: context.text,
        });
      }
      if (state === "failed") {
        const res = resultPayload;
        const message = typeof res?.message === "string" ? res.message : undefined;
        const errorCode = typeof res?.errorCode === "string" ? res.errorCode : undefined;
        const onboardingCommand = typeof res?.onboardingCommand === "string" ? res.onboardingCommand : undefined;
        const instanceLabel = typeof res?.instanceLabel === "string" ? res.instanceLabel : undefined;
        let retainedAgyOnboarding = false;
        let editFailedAfterRevert = false;
        this.deps.receiptStore
          .getState()
          .updatePendingState(ownerKey, clientMessageId, { state: "failed", agySending: false, error: message ?? null }, authEpoch);
        if (action === "editMessage" && threadId) {
          const revertRecorded = noteLocalMessageEditFailed(threadId, clientMessageId);
          editFailedAfterRevert = revertRecorded === true || /历史已回退/.test(String(message ?? ""));
          // 断线转入待核对回执后确认因首次 CLI 引导失败且原行内编辑器仍在：
          // 先保留原编辑框且不写入冗余失败恢复横幅，待下方 clearPending 清除 pending 后再当场挂载引导区并解锁编辑器。（LP-0001 按 6072e9be6 恢复）
          if (!editFailedAfterRevert && errorCode === "agyOnboardingRequired") {
            this.cancelPendingRetry(receiptId);
            this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
            this.cleanupRecoveryReceipt(currentScope, receiptId);
            const applied = this.agyOnboardingFailureHandler?.(threadId, {
              message: message ?? "",
              onboardingCommand: onboardingCommand ?? "",
              instanceLabel: instanceLabel ?? "",
            });
            retainedAgyOnboarding = applied !== false;
            return {
              state: "failed",
              confirmed: false,
              message,
              errorCode,
              onboardingCommand,
              instanceLabel,
              retainedAgyOnboarding,
            };
          }
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        }
        try {
          await this.recoverPendingDraftOrThrow(pending, receiptId, threadId, message);
        } catch (restoreError) {
          const errMsg = restoreError instanceof Error && restoreError.message ? restoreError.message : "输入恢复失败，原请求回执已保留，请勿重新发送。";
          // 按 6072e9be6 恢复（LP-0037 C2-0603）：发送已明确失败后恢复草稿出错时，须立即将回执状态推进为 failed，避免 UI 残留送达未知横幅。
          this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { state: "failed", error: errMsg });
          this.reportNotice(errMsg, true);
          this.schedulePendingRetry(ownerKey, receiptId, 5000, context);
          return { state: "failed", confirmed: false, message: errMsg };
        }
        this.preSendDraftBaselines.delete(receiptId);
        this.cancelPendingRetry(receiptId);
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        this.cleanupRecoveryReceipt(currentScope, receiptId);
        if (!retainedAgyOnboarding) {
          this.reportNotice(message || "上一条消息未发送", true);
        }
        if (action === "create" && res?.threadId && this.shouldSelectCreatedThreadInView(pending)) {
          await this.runtimeHooks.onSelectCreatedThread?.(res.threadId);
        }
        if (threadId) {
          await this.emitReceiptEvent(threadId, { kind: "send_settled", action, completed: false, queued: false, result: res, editFailedAfterRevert });
          if (action === "editMessage" && editFailedAfterRevert) {
            await this.runtimeHooks.onReloadThread?.(threadId, { force: true });
          }
        }
        return {
          state: "failed",
          confirmed: false,
          message,
          errorCode,
          onboardingCommand,
          instanceLabel,
          retainedAgyOnboarding,
        };
      }
      // 按 6072e9be6 恢复（LP-0290）：旧位置 assets/harness/features/conversation/pending.js:533-538
      // 正常 pending 轮询绝不能误改为 unknown（保持 sending 态，避免 Claude/AGY 正常等待期间提前露出待确认横幅）。
      if (state === "pending") {
        this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { state: "sending" }, authEpoch);
        this.schedulePendingRetry(ownerKey, receiptId, 2000, context);
        return { state: "pending", message: resultPayload?.message };
      }
      this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
      if (action === "send" || action === "editMessage") {
        this.schedulePendingRetry(ownerKey, receiptId, 5000, context);
      }
      return { state, message: resultPayload?.message };
    } catch (rawError) {
      const err = toApiError(rawError);
      if (stale()) return { state: "unknown" };
      if (err.code === 404) {
        if (isGoalAction) {
          this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
          this.reportNotice("未找到原目标回执。草稿和原请求标识已保留，请在本机核对；不会自动重复设置或重发首条。", true);
          return { state: "unknown", message: "未找到原目标回执。" };
        }
        if (QUEUE_RECEIPT_ACTIONS.has(action) && pending) {
          return await this.verifySteerQueuedAfter404(ownerKey, authEpoch, pending, stale);
        }
        if (queuedEditActions.has(action) && pending?.editId && threadId) {
          await this.runtimeHooks.queueHooks?.checkQueuedMessageEdit?.(threadId, pending.editId);
          return { state: "unknown" };
        }
        if ((action === "send" || action === "editMessage") && threadId && clientMessageId) {
          return await this.verifySendStateAfter404(ownerKey, authEpoch, pending, receiptId, threadId, clientMessageId, stale, context.text);
        }
        if (action === "create" && clientMessageId) {
          const createSettled = await this.settleAbandonedOrAdmittedAfter404({
            ownerKey,
            authEpoch,
            pending,
            receiptId,
            threadId,
            clientMessageId,
            action,
            stale,
            text: context.text,
          });
          if (createSettled) return createSettled;
          if (stale()) return { state: "unknown" };
        }
        this.reportNotice("未找到上一条消息的回执。不会自动重发；请先检查会话。", true);
        this.markPendingUnknown(ownerKey, clientMessageId, authEpoch, undefined, true);
        return { state: "unknown" };
      }
      this.schedulePendingRetry(ownerKey, receiptId, 5000, context);
      return { state: "unknown", message: err.message };
    }
  };

  private async verifySendStateAfter404(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    pending: PendingReceiptEntry | null | undefined,
    receiptId: string,
    threadId: string,
    clientMessageId: string,
    stale: () => boolean,
    text?: string,
  ) {
    const isEdit = pending?.action === "editMessage";
    const currentScope = this.scope();
    const confirmed = await this.confirmPendingSendViaServer(threadId, clientMessageId, isEdit).catch(() => null);
    // 同一条消息可对应不同操作回执。二次补证期间换回执时，不能确认或清除新操作。
    if (stale()) return { state: "unknown" as const };
    if (confirmed?.ok === false && typeof confirmed.message === "string") {
      // 按 6072e9be6 恢复（LP-0572 / LP-0290）：旧位置 assets/harness/features/conversation/pending.js:860-884
      let revertedBeforeFail = false;
      if (isEdit) {
        const revertRecorded = noteLocalMessageEditFailed(threadId, clientMessageId);
        revertedBeforeFail = revertRecorded === true || /历史已回退/.test(confirmed.message);
        this.runtimeHooks.onCancelMessageEdit?.(threadId);
      }
      return await this.recoverAndClearNotDeliveredPending({
        ownerKey,
        currentScope,
        pending,
        receiptId,
        threadId,
        clientMessageId,
        message: confirmed.message,
        fallbackErrorMessage: MISSING_RECOVERY_DRAFT_MESSAGE,
        stale,
        text,
        afterCleared: revertedBeforeFail
          ? async () => {
              await this.runtimeHooks.onReloadThread?.(threadId, { force: true });
            }
          : undefined,
      });
    }
    if (confirmed) {
      const messageId = typeof confirmed.messageId === "string" ? confirmed.messageId : null;
      this.cancelPendingRetry(receiptId);
      this.clearThreadUnreadOnSend(threadId, currentScope);
      if (isEdit) {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        this.cleanupRecoveryReceipt(currentScope, receiptId);
        const editHandoff = this.runtimeHooks.onApplyAcceptedMessageEdit?.({
          threadId,
          turnId: pending?.editPayload?.turnId ?? pending?.turnId ?? null,
          messageId: pending?.editPayload?.messageId ?? null,
          prompt: pending?.draft?.text ?? text ?? "",
          quotes: pending?.draft?.quotes ?? null,
          clientUserMessageId: clientMessageId,
          result: confirmed,
        });
        if (!editHandoff) {
          // 按 6072e9be6 恢复（LP-0290）：旧位置 assets/harness/features/conversation/pending.js:898-901
          this.clearOwnerConfirmedDisplays(ownerKey, threadId);
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        } else if (!editHandoff.applied && !editHandoff.needsFullSelect) {
          this.runtimeHooks.onCancelMessageEdit?.(threadId);
        }
        await this.runtimeHooks.onReloadThread?.(threadId, { force: !editHandoff || editHandoff.needsFullSelect === true });
        return { state: "completed" as const, confirmed: true, messageId };
      }
      this.syncQueueAndReloadIfNeeded(threadId, confirmed as QueueSnapshotFields & { readonly queueSyncPending?: boolean });
      const opts = {
        isQueued: confirmed.deliveryState === "queued",
        turnId: typeof confirmed.turnId === "string" ? confirmed.turnId : null,
        messageId,
        text: text ?? pending?.draft?.text,
        content: buildConfirmedUserContent(pending?.draft, text),
      };
      const settledState = this.confirmDirectOrQueued(ownerKey, authEpoch, threadId, clientMessageId, opts);
      this.cleanupRecoveryReceipt(currentScope, receiptId);
      await this.cleanupSubmittedDraftAndSessionRecoveries(threadId);
      await this.emitReceiptEvent(threadId, {
        kind: "send_404_confirmed",
        action: pending?.action ?? "send",
        deliveryState: String(confirmed.deliveryState),
        confirmed,
      });
      // 按 6072e9be6 恢复（LP-0089）：旧位置 assets/harness/features/conversation/conversation-pane.js:2861-2868
      // send 回执 404 经 /api/read/sendState 确认送达后，主/侧面板统一触发线程重读（/api/read/thread），使原生轮次接替并去重展示 1 次。
      await Promise.resolve(this.runtimeHooks.onReloadThread?.(threadId)).catch(() => {});
      return { state: settledState, confirmed: true, messageId };
    }
    // 3) 回执丢失时同样仅认 Claude 服务端按原生证据的未派发结案；否则继续 5s 只读核对。（LP-0290 / LP-0572 按 6072e9be6 恢复）
    if ((await this.checkClaudeSendNotDelivered(threadId, clientMessageId).catch(() => false)) && !stale()) {
      if (isEdit) {
        noteLocalMessageEditFailed(threadId, clientMessageId);
        this.runtimeHooks.onCancelMessageEdit?.(threadId);
      }
      return await this.recoverAndClearNotDeliveredPending({
        ownerKey,
        currentScope,
        pending,
        receiptId,
        threadId,
        clientMessageId,
        message: NOT_DELIVERED_RECOVERY_MESSAGE,
        stale,
        text,
      });
    }
    // 4) 新版服务端支持未达请求作废墓碑（receiptAbandonment:true）时，原子封口服务端从未受理的 404 请求并安全解锁输入框（绝不自动重发）。
    const tombstoneSettled = await this.settleAbandonedOrAdmittedAfter404({
      ownerKey,
      authEpoch,
      pending,
      receiptId,
      threadId,
      clientMessageId,
      action: pending?.action ?? "send",
      stale,
      text,
    });
    if (tombstoneSettled) return tombstoneSettled;
    if (!stale()) {
      this.markPendingUnknown(ownerKey, clientMessageId, authEpoch, undefined, true);
      this.schedulePendingRetry(ownerKey, receiptId, 5000, { threadId, clientUserMessageId: clientMessageId, text });
    }
    return { state: "unknown" as const };
  }

  // 按 6072e9be6 恢复（LP-0520）：旧位置 assets/harness/features/composer/session-aux-controller.js:522-563
  // 非 Claude/AGY 不可用/未知/404 回执的「已人工确认」/「已人工核对」：弹二次危险确认框，校验回执/作用域/代次未变后清回执，在线时重刷队列或会话。
  manualConfirmPendingReceipt = async (ownerKey: ReceiptOwnerKey, options: ManualConfirmPendingReceiptOptions = {}): Promise<boolean> => {
    const store = this.deps.receiptStore.getState();
    const pending = this.resolveTargetPending(store, ownerKey, options);
    if (!pending) return false;
    const expectedId = options.expectedReceiptId?.trim();
    if (expectedId && pending.receiptId !== expectedId && pending.clientMessageId !== expectedId) return false;
    const pendingLookupId = pending.receiptId || pending.clientMessageId;
    const startAuthEpoch = store.authEpoch;
    const startScope = this.scope();
    const startGeneration = options.getRecoveryGeneration?.() ?? 0;
    const action = pending.action ?? "send";
    const pendingQueueItem = QUEUE_RECEIPT_ACTIONS.has(action);
    const isGoalMode = pending.goalMode === true;
    const pendingGoal = Boolean(isGoalMode || goalComposerAction(action, { threadId: pending.threadId ?? undefined, goalMode: isGoalMode }));
    const title = pendingQueueItem ? "解除队列操作锁定" : pendingGoal ? "核对目标提交" : "解除发送锁定";
    const body = pendingQueueItem
      ? "请先检查本机或网页会话中的队列状态。解除锁定不会重复提交该队列操作；仅在已核对结果后继续。"
      : pendingGoal
        ? "请先检查本机或网页会话中的目标状态。解除锁定不会重复提交该目标；仅在已核对结果后继续。"
        : "请先检查本机或网页会话。解除锁定不会重发，但再次发送可能重复执行；仅在已核对结果后继续。";
    const confirmFn = options.confirm ?? confirmAction;
    if (!(await confirmFn(title, body, "已核对，解除锁定", true))) return false;
    const curState = this.deps.receiptStore.getState();
    if (
      this.disposed ||
      curState.findPendingByReceiptId(ownerKey, pendingLookupId) !== pending ||
      curState.authEpoch !== startAuthEpoch ||
      this.scope() !== startScope ||
      (options.getRecoveryGeneration?.() ?? 0) !== startGeneration
    ) {
      return false;
    }
    this.cancelPendingRetry(pending.receiptId ?? pending.clientMessageId);
    if (action === "editMessage") {
      // 人工解除 editMessage 锁定前先退出对应会话的行内编辑态，防止紧随其后的 onReloadThread 读回已变更历史后误报缺失退出。
      this.runtimeHooks.onCancelMessageEdit?.(pending.threadId ?? undefined);
    }
    curState.clearPending(ownerKey, pending.clientMessageId);
    this.cleanupRecoveryReceipt(startScope, pending.receiptId);
    options.onAfterUnlock?.();
    const paneOnlineNow = options.isOnline ? options.isOnline() : this.deps.sessionStore.getState().connected !== false;
    const currentTid = options.getCurrentThreadId ? options.getCurrentThreadId() : this.deps.sessionStore.getState().selectedThreadId;
    const targetTid = pending.threadId ?? null;
    if (pendingQueueItem && paneOnlineNow && targetTid && currentTid === targetTid) {
      void Promise.resolve(this.runtimeHooks.queueHooks?.reloadQueue?.(targetTid)).catch(() => {});
    } else if (paneOnlineNow && currentTid) {
      void Promise.resolve(this.runtimeHooks.onReloadThread?.(currentTid)).catch(() => {});
    }
    return true;
  };

  // 按 6072e9be6 恢复（LP-0520 / LP-0521）：旧位置 assets/harness/features/composer/session-aux-controller.js:564-598
  // 仅对 Claude/AGY 发送或编辑回执且等待满 180 秒开放「放弃等待」：弹「放弃等待送达结果」/「放弃并恢复输入」确认，
  // 先恢复原输入（编辑态先退编辑并在恢复失败时还原），恢复失败保留原回执并报错，恢复成功后才清除回执。
  giveUpPendingReceipt = async (ownerKey: ReceiptOwnerKey, options: GiveUpPendingReceiptOptions = {}): Promise<boolean> => {
    const store = this.deps.receiptStore.getState();
    const pending = this.resolveTargetPending(store, ownerKey, options);
    if (!pending) return false;
    const expectedId = options.expectedReceiptId?.trim();
    if (expectedId && pending.receiptId !== expectedId && pending.clientMessageId !== expectedId) return false;
    const pendingLookupId = pending.receiptId || pending.clientMessageId;
    const action = pending.action ?? "send";
    const isClaudeOrAgyMessage =
      pending.invalid !== true &&
      pending.recoveryUnavailable !== true &&
      (action === "send" || action === "editMessage") &&
      (pending.backend === "claude" ||
        pending.backend === "antigravity" ||
        Boolean(claudeThreadId(pending.threadId)) ||
        Boolean(antigravityThreadId(pending.threadId)));
    if (!isClaudeOrAgyMessage || !Number.isFinite(pending.createdAt) || this.deps.now() - pending.createdAt < CLAUDE_GIVE_UP_DELAY_MS) {
      return false;
    }
    const startAuthEpoch = store.authEpoch;
    const startScope = this.scope();
    const confirmFn = options.confirm ?? confirmAction;
    const confirmed = await confirmFn(
      "放弃等待送达结果",
      "等待较久仍无法确认这条消息是否送达。放弃后内容会恢复到输入框，不会自动重发；如果它其实已经送达，再次发送会重复。",
      "放弃并恢复输入",
      true,
    );
    if (
      !confirmed ||
      this.disposed ||
      this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, pendingLookupId) !== pending ||
      this.deps.receiptStore.getState().authEpoch !== startAuthEpoch
    ) {
      return false;
    }
    const isEditForSameThread =
      options.allowEdit !== false && action === "editMessage" && Boolean(pending.threadId) && options.editingThreadId === pending.threadId;
    const previousEdit = isEditForSameThread ? options.onClearEditingMessage?.() : null;
    try {
      if (typeof options.onRecoverDraft === "function") {
        await options.onRecoverDraft(pending);
      } else {
        await this.recoverPendingDraftOrThrow(pending, pending.receiptId || pending.clientMessageId, pending.threadId ?? null, "已放弃等待送达结果");
      }
    } catch (error) {
      if (isEditForSameThread && previousEdit !== null && previousEdit !== undefined) {
        options.onRestoreEditingMessage?.(previousEdit);
      }
      const msg = error instanceof Error && error.message ? error.message : "输入恢复失败，原请求回执已保留，请勿重新发送。";
      this.reportNotice(msg, true);
      return false;
    }
    if (isEditForSameThread) options.onAfterEditCleared?.();
    const finalState = this.deps.receiptStore.getState();
    if (finalState.findPendingByReceiptId(ownerKey, pendingLookupId) === pending && finalState.authEpoch === startAuthEpoch) {
      this.cancelPendingRetry(pending.receiptId ?? pending.clientMessageId);
      finalState.clearPending(ownerKey, pending.clientMessageId);
      this.cleanupRecoveryReceipt(startScope, pending.receiptId);
      options.onAfterAbandon?.();
    }
    return true;
  };

  abandonPendingReceipt = (
    ownerKey: ReceiptOwnerKey,
    options?: { readonly expectedReceiptId?: string | null; readonly threadId?: string | null; readonly targetKey?: string | null },
  ): boolean => {
    const store = this.deps.receiptStore.getState();
    const pending = this.resolveTargetPending(store, ownerKey, options);
    const cleared = isPendingReceiptAbandonable(pending, this.deps.now()) ? store.clearPending(ownerKey, pending?.clientMessageId) : false;
    if (cleared && pending?.receiptId) {
      this.cancelPendingRetry(pending.receiptId);
      this.preSendDraftBaselines.delete(pending.receiptId);
    }
    return cleared;
  };

  stopGeneration = async (ownerKey: ReceiptOwnerKey, threadId: string, options: StopGenerationOptions = {}): Promise<boolean> => {
    const id = threadId.trim();
    // 按 6072e9be6 恢复（LP-0542 / LP-0405）：旧位置 assets/harness/features/composer/session-send-controller.js:2235-2250 & core/action-guards.js:975
    // 停止前统一经 core/action-guards.js::canStopTurn 校验只读/离线/删除锁/外部占用/stopping 重入及编辑态冲突，并先 flushStreamPacer。
    const stopGuard = canStopTurn(
      buildComposerGuardSnapshot({
        threadId: id || null,
        connected: options.connected !== false,
        readOnly: options.readOnly === true || this.deps.transport.isReadOnly?.(id) === true,
        deleting: options.deleting === true,
        ownedElsewhere: options.ownedElsewhere === true,
        closed: options.closed === true,
        creating: false,
        hasThread: Boolean(id),
        running: true,
        busyStopping: this.deps.receiptStore.getState().getActivityForTarget(ownerKey, buildReceiptTargetKey({ threadId: id })).stopping === true,
      }),
    );
    if (!stopGuard.allowed || options.compacting === true || options.editingMessage === true || options.editingQueued === true) {
      return false;
    }
    options.onFlushStreamPacer?.();
    const stopTargetKey = buildReceiptTargetKey({ threadId: id });
    const stopBucketKey = `${ownerKey}::${stopTargetKey}`;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const startEpoch = options.bindingEpoch ?? options.getBindingEpoch?.() ?? null;
    const stopToken = ++this.stopTokenSeq;
    this.activeStopTokens.set(stopBucketKey, stopToken);
    this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: true }, authEpoch, stopTargetKey);
    const isScopeValid = () => this.deps.receiptStore.getState().authEpoch === authEpoch;
    const isSameBinding = () => this.activeStopTokens.get(stopBucketKey) === stopToken && (startEpoch === null || options.getBindingEpoch?.() === startEpoch);
    try {
      const raw = await this.deps.callJson<
        Record<string, unknown> & {
          readonly result?: { readonly cleanupPending?: boolean; readonly message?: string; readonly forced?: boolean; readonly stopped?: boolean };
          readonly cleanupPending?: boolean;
          readonly message?: string;
          readonly forced?: boolean;
          readonly stopped?: boolean;
        }
      >("/api/action/stop", { threadId: id }, { idempotencyKey: createIdempotencyKey(this.deps.transport) });
      const result = raw && typeof raw === "object" && raw.result && typeof raw.result === "object" ? raw.result : raw;
      if (isScopeValid()) {
        // 用户要求 AGY 停止只按真实回执提示：取消通知写入仅表示已请求，不能提前显示“已停止”。
        // Claude 沿用既有强制结束及清理回执，AGY 的轮次结束等待原生事件。（LP-0288 按 6072e9be6 恢复）
        const backend = options.backend ?? (/^claude[-:]/.test(id) ? "claude" : /^(?:antigravity|agy)[-:]/.test(id) ? "antigravity" : "codex");
        const claude = backend === "claude";
        const agy = backend === "antigravity";
        const noticeText = result?.cleanupPending
          ? (typeof result.message === "string" && result.message) || "会话已停止，后台终端清理尚未确认"
          : result?.forced
            ? `${agy ? "Antigravity" : "Claude"} 没有响应停止请求，已强制结束它的进程；会话已保留，可以继续发送。`
            : agy
              ? result?.stopped
                ? "本轮已结束"
                : "已请求停止"
              : claude
                ? "已停止"
                : "已请求停止并清理此会话的后台终端";
        options.onNotice?.(noticeText, false);
        if (isSameBinding() && (!options.getCurrentThreadId || options.getCurrentThreadId() === id)) {
          // 用户要求（UI-023）：服务端明确返回 stopped=true（会话本已空闲/停止）时，立即复位前端本地活跃态与被动唤醒残留，避免重读跳过或合并时界面继续卡在停止按钮。
          if (result?.stopped === true) {
            const nowMs = this.deps.now();
            const live = this.deps.liveStore.getState();
            live.ingestThreadMeta(id, { passiveActiveTurnId: null, passiveStartedAtMs: null, updatedAt: nowMs });
            live.ingestStatus(id, { status: { type: "idle" }, updatedAt: nowMs });
          }
          await options.reloadThread?.(id).catch(() => {});
        }
      }
      return true;
    } catch (rawError) {
      const err = toApiError(rawError, "停止失败");
      if (isScopeValid() && typeof options.onNotice === "function") {
        options.onNotice(err.message || "停止失败", true);
        return false;
      }
      throw rawError;
    } finally {
      const sameBinding = isSameBinding();
      // UI-026：无论停止在途期间用户是否切走进入新建会话（bindingEpoch 变化），均必须按 stopTargetKey 释放本次停止令牌与活动态，严禁遗留永久 stopping: true。
      if (this.activeStopTokens.get(stopBucketKey) === stopToken) {
        this.activeStopTokens.delete(stopBucketKey);
      }
      this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: false }, authEpoch, stopTargetKey);
      // 用户要求（AGY-003）：点击停止后的最后一条消息必须仍可编辑。
      // `await reloadThread()` 期间全局 `stopping` 为 true，会暂禁编辑按钮；
      // 停止收尾解除 `stopping` 门禁后补调 `onAfterStop`（等价旧版 `scheduleMessages`），避免正文停留在无编辑按钮的旧状态。（LP-0288 按 6072e9be6 恢复）
      if (sameBinding && (!options.getCurrentThreadId || options.getCurrentThreadId() === id)) {
        options.onAfterStop?.(id);
      }
    }
  };

  // 按 6072e9be6 恢复（LP-0543）：旧位置 assets/harness/features/composer/session-send-controller.js:2328-2381
  // 完整校验在线/实例启用/只读/删除锁/重入锁/活动锁/待确认回执/压缩/运行中门控，捕获异常提示「重试失败」，成功后清未读并重载当前会话。
  retryFailedTurn = async (threadId: string, expectedFailedTurnId: string, options: RetryFailedTurnOptions = {}): Promise<boolean> => {
    const id = threadId.trim();
    const turnId = expectedFailedTurnId.trim();
    const ownerKey = options.ownerKey ?? MAIN_RECEIPT_OWNER_KEY;
    const sessionState = this.deps.sessionStore.getState();
    const online = options.online !== undefined ? options.online : sessionState.connected !== false;
    const readOnly = options.readOnly === true || sessionState.readOnly === true || this.deps.transport.isReadOnly?.(id) === true;
    const retryTargetKey = buildReceiptTargetKey({ threadId: id });
    const receiptState = this.deps.receiptStore.getState();
    const activity = receiptState.getActivityForTarget(ownerKey, retryTargetKey);
    const targetPending = receiptState.getPendingForTarget(ownerKey, retryTargetKey);
    const hasPending = Boolean(targetPending && targetPending.state !== "failed");
    const slice = this.deps.liveStore.getState().byThreadId[id];
    const activeThread = options.activeThread !== undefined ? options.activeThread : Boolean(slice && isThreadSliceActive(slice));
    const compacting = options.compactionLocked === true || Boolean(slice?.compaction?.active && !slice?.compaction?.completed);
    const hasActiveRetry = [...this.retryingTurnKeys].some(key => key.startsWith(`${id}:`));
    if (
      !id ||
      !turnId ||
      !online ||
      options.instanceReady === false ||
      hasActiveRetry ||
      readOnly ||
      options.deletionLocked === true ||
      options.deleted === true ||
      activity?.sending === true ||
      activity?.stopping === true ||
      activity?.busy === true ||
      options.fastSaving === true ||
      hasPending ||
      compacting ||
      activeThread
    ) {
      return false;
    }
    const key = `${id}:${turnId}`;
    const startAuthEpoch = this.deps.receiptStore.getState().authEpoch;
    const startScope = this.scope();
    const startEpoch = options.bindingEpoch ?? options.getBindingEpoch?.() ?? null;
    this.retryingTurnKeys.add(key);
    clearThreadInlineError(id);
    options.onClearInlineError?.(id);
    // 使用目标级令牌而非直接覆盖 owner.activities，避免与并发发送/写操作释放互相清零。
    const releaseActivity = this.deps.receiptStore.getState().beginTargetActivity(ownerKey, buildReceiptTargetKey({ threadId: id }), "write", startAuthEpoch);
    try {
      await this.deps.callJson(
        "/api/action/retryTurn",
        { threadId: id, expectedFailedTurnId: turnId },
        { idempotencyKey: createIdempotencyKey(this.deps.transport) },
      );
      this.clearThreadUnreadOnSend(id, startScope);
      const sameScope = !this.disposed && this.deps.receiptStore.getState().authEpoch === startAuthEpoch && this.scope() === startScope;
      const sameEpoch = startEpoch === null || options.getBindingEpoch?.() === startEpoch;
      const currentTid = options.getCurrentThreadId ? options.getCurrentThreadId() : this.deps.sessionStore.getState().selectedThreadId;
      if (sameScope && sameEpoch && currentTid === id) {
        const reloadFn = options.reloadThread ?? this.runtimeHooks.onReloadThread;
        void Promise.resolve(reloadFn?.(id)).catch(() => {});
      }
      return true;
    } catch (rawError) {
      const err = toApiError(rawError, "重试失败");
      const pendingFeedback = Boolean((rawError as { readonly pendingFeedback?: boolean } | null | undefined)?.pendingFeedback);
      const sameScope = !this.disposed && this.deps.receiptStore.getState().authEpoch === startAuthEpoch && this.scope() === startScope;
      if (sameScope && !pendingFeedback) {
        const msg = err.message || "重试失败";
        if (typeof options.onNotice === "function") options.onNotice(msg, true);
        else this.reportNotice(msg, true);
      }
      return false;
    } finally {
      this.retryingTurnKeys.delete(key);
      releaseActivity();
      if (!this.disposed) options.onAfterRetry?.(id);
    }
  };

  setFastMode = async (threadId: string, enabled: boolean, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const key = threadId.trim();
    if (key) {
      bumpSavingCounter(this.fastSavingCounts, key, 1);
      bumpSavingCounter(activeFastSavingCounts, key, 1);
      notifyComposerSavingState();
    }
    try {
      const body = { threadId, fastMode: enabled, ...extra };
      const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/setFast", body, {
        idempotencyKey: createIdempotencyKey(this.deps.transport),
      });
      return env.result ?? {};
    } finally {
      if (key) {
        bumpSavingCounter(this.fastSavingCounts, key, -1);
        bumpSavingCounter(activeFastSavingCounts, key, -1);
        notifyComposerSavingState();
      }
    }
  };

  private trackDraftKey(scope: string, key: string): void {
    const bucketKey = scope || "default";
    let set = this.trackedDraftKeys.get(bucketKey);
    if (!set) {
      set = new Set();
      this.trackedDraftKeys.set(bucketKey, set);
    }
    set.add(key);
  }

  saveDraft = (threadId: string | null | undefined, draft: ComposerDraftPayload, options?: { readonly force?: boolean }) => {
    const scope = this.scope();
    this.trackDraftKey(scope, this.draftAdapter.resolveDraftKey(threadId));
    return this.draftAdapter.saveDraft(scope, threadId, draft, options);
  };
  peekDraftSync = (threadId: string | null | undefined) => {
    const scope = this.scope();
    this.trackDraftKey(scope, this.draftAdapter.resolveDraftKey(threadId));
    return this.draftAdapter.peekDraftSync?.(scope, threadId) ?? { hit: false, record: null };
  };
  loadDraft = (threadId: string | null | undefined) => {
    const scope = this.scope();
    this.trackDraftKey(scope, this.draftAdapter.resolveDraftKey(threadId));
    return this.draftAdapter.loadDraft(scope, threadId);
  };
  deleteDraft = (threadId: string | null | undefined) => this.draftAdapter.deleteDraft(this.scope(), threadId);
  switchNewChatProject = adaptDraftForProjectSwitch;
  switchNewChatInstance = adaptDraftForInstanceSwitch;
  listFailedRecoveries = async (threadId?: string | null): Promise<ExtendedFailedInputRecoveryRecord[]> => {
    const scope = this.scope();
    const adapterList = (await this.draftAdapter.listFailedRecoveries(scope, threadId)) as ExtendedFailedInputRecoveryRecord[];
    const legacyList = readSmallInputRecoveriesFromStorage(this.getSessionStorage(), scope, this.currentDeviceId());
    if (legacyList.length === 0) return adapterList.filter(item => item.recoveryReason !== "queue-edit-ended");
    const targetKey = threadId === undefined ? undefined : this.draftAdapter.resolveDraftKey(threadId);
    const merged: ExtendedFailedInputRecoveryRecord[] = adapterList.filter(item => item.recoveryReason !== "queue-edit-ended");
    const seen = new Set(merged.map(item => item.id));
    for (const item of legacyList) {
      if (seen.has(item.id) || item.recoveryReason === "queue-edit-ended") continue;
      if (targetKey !== undefined && item.key !== targetKey) continue;
      seen.add(item.id);
      merged.push(item);
    }
    return merged;
  };
  removeFailedRecovery = async (recoveryId: string): Promise<void> => {
    const scope = this.scope();
    removeSmallInputRecoveryFromStorage(this.getSessionStorage(), recoveryId);
    await this.draftAdapter.removeFailedRecovery(scope, recoveryId);
    this.notifyFailedRecoveries();
  };
  // 按 6072e9be6 恢复（LP-0522 / LP-0261）：旧位置 assets/harness/features/composer/session-aux-controller.js:666-690
  // 主会话非空草稿时禁止直接覆盖；侧边会话非空且草稿不一致时弹「覆盖当前草稿」确认；非 sessionRecovery 恢复后落盘草稿并删恢复记录，sessionRecovery 保留至发送成功。
  restoreFailedRecoveryToDraft = async (input: RestoreFailedRecoveryInput): Promise<RestoreFailedRecoveryOutcome> => {
    const { record, currentDraft, allowCreating, onApplyDraft, onError } = input;
    if (!isComposerDraftEmpty(currentDraft) && !isMatchingRecoveryDraft(currentDraft, record.draft)) {
      if (allowCreating) return { status: "blocked_non_empty" };
      const confirmed = await confirmAction("覆盖当前草稿", "恢复上次失败的输入将替换当前输入框内容，是否继续？", "恢复输入", true);
      if (!confirmed) return { status: "cancelled" };
    }
    onApplyDraft(record.draft);
    // sessionRecovery 为 IndexedDB 不可用时的唯一 sessionStorage 备份，恢复到输入框后须继续保留直至成功发送。（LP-0522 按 6072e9be6 恢复）
    if (!record.sessionRecovery) {
      try {
        const draftTargetId = record.key === NEW_CHAT_DRAFT_KEY ? null : record.key;
        await this.saveDraft(draftTargetId, record.draft);
        await this.removeFailedRecovery(record.id);
      } catch (error) {
        onError?.(error instanceof Error && error.message ? error.message : "草稿存储不可用，已保留恢复记录。");
      }
    }
    return { status: "restored" };
  };
  // 按 6072e9be6 恢复（LP-0286）：旧位置 assets/harness/features/messages/message-edit.js:78-115
  // 当空闲行内编辑因外部新轮次、压缩或历史裁剪退出时，若存在未提交修改则持久化到失败输入恢复横幅（id 前缀 aborted-edit-）。
  saveAbortedMessageEditRecovery = async (input: SaveAbortedMessageEditInput): Promise<FailedInputRecoveryRecord | null> => {
    const threadId = input.threadId.trim();
    if (!threadId) return null;
    const editQuotes = Array.isArray(input.quotes) ? input.quotes : [];
    const origQuotes = Array.isArray(input.originalQuotes) ? input.originalQuotes : [];
    const quotesChanged = JSON.stringify(editQuotes) !== JSON.stringify(origQuotes);
    const hasUnsaved = (input.text !== input.originalText || quotesChanged) && (input.text.trim().length > 0 || editQuotes.length > 0);
    if (!hasUnsaved) return null;
    const rawSkills = Array.isArray(input.skills) ? (input.skills as SkillChip[]) : [];
    const rawFiles = Array.isArray(input.fileMentions) ? (input.fileMentions as FileMentionChip[]) : [];
    const rawInlineQuotes = Array.isArray(input.inlineQuotes) ? (input.inlineQuotes as InlineQuoteChip[]) : [];
    const hasAbsoluteFileMention = rawFiles.some(entry => entry?.isAbsolute === true);
    const preserveRichDraft =
      typeof input.draftText === "string" && !hasAbsoluteFileMention && (rawSkills.length > 0 || rawFiles.length > 0 || rawInlineQuotes.length > 0);
    return this.persistFailedRecovery({
      id: `aborted-edit-${createIdempotencyKey(this.deps.transport)}`,
      key: threadId,
      scope: this.scope(),
      action: "editMessage",
      reason: input.reason,
      draft: {
        text: preserveRichDraft ? input.draftText! : input.text,
        fileMentions: preserveRichDraft ? rawFiles.map(entry => ({ ...entry })) : [],
        skills: preserveRichDraft ? rawSkills.map(entry => ({ ...entry })) : [],
        inlineQuotes: preserveRichDraft ? rawInlineQuotes.map(entry => ({ ...entry })) : [],
        quotes: editQuotes.map(entry => ({ ...(entry as Record<string, unknown>) })) as unknown as TopQuoteCard[],
        attachments: [],
        goalMode: false,
        scheduledAtMs: null,
      },
    });
  };
  // 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/sidebar/thread-deletion.js:94-103
  clearFailedRecoveriesForThread = async (threadId: string): Promise<number> => {
    const trimmed = typeof threadId === "string" ? threadId.trim() : "";
    if (!trimmed) return 0;
    const targetKey = buildReceiptTargetKey({ threadId: trimmed });
    for (const [receiptId, entry] of this.retryTimers.entries()) {
      if (entry.targetKey === targetKey) {
        this.cancelPendingRetry(receiptId);
      }
    }
    const list = await this.listFailedRecoveries(trimmed);
    for (const item of list) {
      await this.removeFailedRecovery(item.id);
    }
    return list.length;
  };

  // 以下目录、定时、目标、提示词优化与额度方法统一委托至 composerCatalogController.ts
  get loadModels() {
    return this.catalog.loadModels;
  }
  get readCachedModelsForInstance() {
    return this.catalog.readCachedModelsForInstance;
  }
  get invalidateModelCatalog() {
    return this.catalog.invalidateModelCatalog;
  }
  get getModelLoadError() {
    return this.catalog.getModelLoadError;
  }
  get clearModelCatalogBackoff() {
    return this.catalog.clearModelCatalogBackoff;
  }
  get subscribeModelCatalog() {
    return this.catalog.subscribeModelCatalog;
  }
  get resolveReasoningEfforts() {
    return this.catalog.resolveReasoningEfforts;
  }
  // 按 6072e9be6 恢复（LP-0177 / C2-0656）：同授权域、同实例在途权限读取复用同一请求，避免新建发送重复发 /api/settings/permissions。
  loadPermissions = (instanceId: string, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    const safeId = instanceId.trim();
    const key = `${this.scope()}::${safeId}`;
    const existing = !signal?.aborted ? this.inFlightPermissionLoads.get(key) : undefined;
    if (existing) return existing;
    const req = this.catalog.loadPermissions(safeId, signal);
    if (!signal?.aborted) {
      this.inFlightPermissionLoads.set(key, req);
      void req.finally(() => {
        if (this.inFlightPermissionLoads.get(key) === req) {
          this.inFlightPermissionLoads.delete(key);
        }
      });
    }
    return req;
  };
  setThreadPermissionMode = async (threadId: string, instanceId: string, permissionMode: string): Promise<PermissionUpdateResult> => {
    const key = threadId.trim();
    if (key) {
      bumpSavingCounter(this.permissionSavingCounts, key, 1);
      bumpSavingCounter(activePermissionSavingCounts, key, 1);
      notifyComposerSavingState();
    }
    try {
      return await this.catalog.setThreadPermissionMode(threadId, instanceId, permissionMode);
    } finally {
      if (key) {
        bumpSavingCounter(this.permissionSavingCounts, key, -1);
        bumpSavingCounter(activePermissionSavingCounts, key, -1);
        notifyComposerSavingState();
      }
    }
  };
  get loadSkills() {
    return this.catalog.loadSkills;
  }
  get searchFileMentions() {
    return this.catalog.searchFileMentions;
  }
  get loadScheduledMessages() {
    return this.catalog.loadScheduledMessages;
  }
  get cancelScheduledMessage() {
    return this.catalog.cancelScheduledMessage;
  }
  get withdrawScheduledMessage() {
    return this.catalog.withdrawScheduledMessage;
  }
  get updateGoal() {
    return this.catalog.updateGoal;
  }
  // 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/composer/prompt-optimization-state.js:128-149
  // 后台未打开面板的会话也可能存在在途提示词优化，按 threadId 追踪并在删除会话时统一取消并清理。
  optimizePrompt = async (params: {
    readonly input: string;
    readonly recentContext?: unknown;
    readonly requestId?: string;
    readonly signal?: AbortSignal;
    readonly threadId?: string | null;
    readonly onCancel?: () => void;
  }) => {
    const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
    const bucketKey = threadId ?? NEW_CHAT_DRAFT_KEY;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (params.signal) {
      if (params.signal.aborted) controller.abort();
      else params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const entry: ActivePromptOptimizationEntry = { controller, requestId: params.requestId, onCancel: params.onCancel, cancelled: false };
    let bucket = this.activePromptOptimizations.get(bucketKey);
    if (!bucket) {
      bucket = new Set();
      this.activePromptOptimizations.set(bucketKey, bucket);
    }
    bucket.add(entry);
    try {
      const outcome = await this.catalog.optimizePrompt({
        input: params.input,
        recentContext: params.recentContext,
        requestId: params.requestId,
        signal: controller.signal,
      });
      entry.requestId = outcome.requestId;
      if (entry.cancelled && outcome.requestId) {
        void this.catalog.cancelPromptOptimization(outcome.requestId);
      }
      return entry.cancelled ? { status: "cancelled" as const, requestId: outcome.requestId } : outcome;
    } finally {
      if (params.signal) params.signal.removeEventListener("abort", onExternalAbort);
      bucket.delete(entry);
      if (bucket.size === 0) this.activePromptOptimizations.delete(bucketKey);
    }
  };
  cancelPromptOptimizationsForThread = (threadId: string, opts: { readonly notifyServer?: boolean } = {}): number => {
    const trimmed = typeof threadId === "string" ? threadId.trim() : "";
    if (!trimmed) return 0;
    let count = 0;
    const bucket = this.activePromptOptimizations.get(trimmed);
    if (bucket && bucket.size > 0) {
      for (const entry of [...bucket]) {
        entry.cancelled = true;
        entry.controller.abort();
        if (opts.notifyServer !== false && entry.requestId) {
          void this.catalog.cancelPromptOptimization(entry.requestId);
        }
        if (typeof entry.onCancel === "function") entry.onCancel();
        bucket.delete(entry);
        count += 1;
      }
      this.activePromptOptimizations.delete(trimmed);
    }
    // 按 6072e9be6 恢复（LP-0507）：旧位置 assets/harness/features/composer/prompt-optimization-state.js:128-149；
    // 联动清理独立作用域注册表中的在途与已优化记录，防止删会话后后台写回或残余恢复态。
    count += cancelRegistryPromptOptimizationsForThread(trimmed, opts);
    return count;
  };
  get cancelPromptOptimization() {
    return this.catalog.cancelPromptOptimization;
  }
  get loadQuotaUsage() {
    return this.catalog.loadQuotaUsage;
  }
  get getCachedQuotaUsage() {
    return this.catalog.getCachedQuotaUsage;
  }
  // 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/draft-restore.js:103-194 & scripts/conversation-pane-parity-lifecycle.test.mjs:401-480；
  // 远程未授权或主动登出时本地丢弃全部在途与已完成提示词优化（不得携新/失效凭据通知服务端），清空目录缓存，
  // 并在 persisted !== false 时清除该授权域下全部持久化草稿（含主/侧会话与 $new）及失败输入恢复记录。
  clearPrivateInputs = async (opts: { readonly persisted?: boolean; readonly scope?: string | null } = {}): Promise<void> => {
    const persisted = opts.persisted !== false;
    const rawScope = typeof opts.scope === "string" && opts.scope.trim() ? opts.scope.trim() : this.scope();
    const targetScope = rawScope || "default";
    for (const bucketKey of [...this.activePromptOptimizations.keys()]) {
      this.cancelPromptOptimizationsForThread(bucketKey, { notifyServer: false });
    }
    clearRegistryPromptOptimizations({ notifyServer: false });
    this.catalog.clearCaches();
    if (!persisted) return;

    const keysToDelete = new Set<string>(this.trackedDraftKeys.get(targetScope) ?? []);
    keysToDelete.add(NEW_CHAT_DRAFT_KEY);
    const draftPrefix = `elves:drafts:v2:draft:${targetScope}:`;
    const backingKeys = typeof this.draftBacking.listKeys === "function" ? this.draftBacking.listKeys() : [];
    for (const fullKey of backingKeys) {
      if (fullKey.startsWith(draftPrefix)) {
        const suffix = fullKey.slice(draftPrefix.length);
        if (suffix) keysToDelete.add(suffix);
      }
    }
    for (const draftKey of keysToDelete) {
      await this.draftAdapter.deleteDraft(targetScope, draftKey);
    }
    this.trackedDraftKeys.delete(targetScope);
    await this.draftBacking.remove(`elves:drafts:v2:recoveries:${targetScope}`);
    const existingRecoveries = await this.draftAdapter.listFailedRecoveries(targetScope);
    for (const item of existingRecoveries) {
      await this.draftAdapter.removeFailedRecovery(targetScope, item.id);
    }
    const sessionSt = this.getSessionStorage();
    try {
      sessionSt?.removeItem?.("elves-failed-inputs");
    } catch {}
    const recoveryStore = this.resolveRecoveryStore() as
      | (ComposerRecoveryStoreLike & { readonly clear?: (scope?: string | null) => Promise<unknown> | unknown })
      | null;
    if (recoveryStore && typeof recoveryStore.clear === "function") {
      await Promise.resolve(recoveryStore.clear(targetScope));
    }
    this.notifyFailedRecoveries();
  };

  /**
   * 清理草稿主存储中不属于 activeScope 的历史旧设备孤儿草稿分桶（供本机单身份客户端启动切换新本机会话 scope 时回收孤儿空间）。
   */
  pruneStaleDraftScopes = (activeScope?: string | null): number => {
    const keepScope = (typeof activeScope === "string" && activeScope.trim() ? activeScope.trim() : this.scope()).trim();
    if (!keepScope || keepScope === "default") return 0;
    const nsPrefix = "elves:drafts:v2:";
    const keepDraftPrefix = `elves:drafts:v2:draft:${keepScope}:`;
    const keepRecoveriesKey = `elves:drafts:v2:recoveries:${keepScope}`;
    const backingKeys = typeof this.draftBacking.listKeys === "function" ? this.draftBacking.listKeys() : [];
    let removed = 0;
    for (const fullKey of backingKeys) {
      if (!fullKey.startsWith(nsPrefix)) continue;
      if (fullKey.startsWith(keepDraftPrefix) || fullKey === keepRecoveriesKey) continue;
      try {
        void this.draftBacking.remove(fullKey);
        removed += 1;
      } catch {}
    }
    for (const trackedScope of [...this.trackedDraftKeys.keys()]) {
      if (trackedScope !== keepScope) {
        this.trackedDraftKeys.delete(trackedScope);
      }
    }
    return removed;
  };

  clearCaches = (): void => {
    this.catalog.clearCaches();
  };
  dispose = (): void => {
    this.disposed = true;
    this.storageEventTarget?.removeEventListener("storage", this.handleExternalStorageEvent);
    this.externalDraftChangeListeners.clear();
    this.preSendDraftBaselines.clear();
    this.sendSyncTracker.dispose();
    for (const receiptId of [...this.retryTimers.keys()]) {
      this.cancelPendingRetry(receiptId);
    }
    for (const threadId of [...this.activePromptOptimizations.keys()]) {
      this.cancelPromptOptimizationsForThread(threadId, { notifyServer: false });
    }
    clearRegistryPromptOptimizations({ notifyServer: false });
    this.warmedAt.clear();
    this.warmedAuthEpoch = null;
    this.catalog.dispose();
  };
}

export type ComposerController = ComposerControllerRuntime;

export function createComposerController(options: ComposerControllerOptions): ComposerController {
  return new ComposerControllerRuntime(options);
}
