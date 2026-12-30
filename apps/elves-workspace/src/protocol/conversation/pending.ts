import { recoveryStorageMessage } from "../../../../../assets/harness/recovery-store.js";
import { applyQueuedSendResult, reloadThread, renderSidebar, scheduleMessages, selectThread, updateComposer } from "../core/actions";
import {
  dispatchToSubscribedPanes,
  getConversationPanesForThread,
  getMainConversationPane,
  getSubscribedConversationPanes,
  reportPaneHandlerError,
  readMainSessionState,
} from "../core/pane-registry";
import { getBusy, getConnected, getStopping, session } from "../core/state";
import { recoveryStore } from "../core/stores";
import { randomId } from "../core/util";
import { notice as protocolNotice } from "../ui/host-hooks";
import { api, operationErrorState, receiptResultState } from "../api";
import { compactionLocked } from "./compaction";
import { confirmPendingSend, pending, sendNotDelivered } from "./pending-state";
import { installReceipt, receiptById, reserveReceipt, retryReceipt } from "./receipt-registry";
import { beginReceiptActivity, captureReceiptOwner, goalReceiptStorageKey, receiptInView, receiptNotice, receiptSurface } from "./receipt-context";
import { goalComposerStorageRecord, savePending, validGoalComposerDraft } from "./pending-store";
import { isVersionedQueueSnapshot, visibleQueueMessageKey } from "./session-model";
import {
  goalComposerAction,
  goalComposerReceiptMessage,
  goalComposerRecoveries,
  goalReceiptOutcome,
  goalRecordThreadId,
  goalSubmissionState,
  hydrateGoalComposerRecord,
  unfinishedGoal,
} from "../goal/state";
import { editingMessage, noteLocalMessageEditFailed, setEditingMessage } from "../messages/message-edit";
import {
  clearSentMessageDisplays,
  confirmSendDisplay,
  queuedMessageConfirmedItem,
  queuedMessageSendPayload,
  rememberSendDisplay,
  sentMessageDisplayFor,
} from "../queue/sent-display";
import {
  editingQueuedMessage,
  pendingSteer,
  queueMessageDisplayPrompt,
  queuedEditActions,
  queuedEditById,
  queuedEditChecks,
  queuedEdits,
  restoreQueuedEdits,
  sanitizeQueuedEdit,
  setEditingQueuedMessage,
  setPendingSteer,
  validQueuedMessageEdit,
} from "../queue/state";
import {
  isDraftContentEmpty,
  persistSmallInputRecoveriesToStorage,
  readRawLegacyFailedInputsFromStorage,
  smallInputStorageRecord as modelSmallInputStorageRecord,
} from "../../workspace/conversation/composerModel";
import { antigravityCommandSupported, claudeCommandSupported } from "../session/action-capabilities";
import {
  antigravityThreadId,
  claudeThreadId,
  isActiveThread,
  isAntigravity,
  isClaude,
  privateInputScope,
  temporarySideThread,
  threadActionReadOnly,
  threadReadOnly,
  threadReadOnlyMessage,
  validRelatedThreadId,
} from "../session/capabilities";
import { threadEphemeralState } from "../session/thread-cache";
import { clearThreadUnreadAfterSend } from "../sidebar/list-state";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state";

// 按 6072e9be6 恢复（LP-0009 / LP-0010）：旧位置 assets/harness/features/composer/drafts.js:73,86,371 & draft-restore.js:195,385,572 & new-chat-settings.js:72 & fork.js:52,62 & goal/composer-submission.js:37,45 & message-edit.js:385,703 & queue/queue.js:170,429,482 & queued-edit-recovery.js:35 & queued-edit.js:431,690,746
export const PENDING_REQUIRED_HOST_HOOKS = Object.freeze([
  "getRecoveryGeneration",
  "setRecoveryScope",
  "smallInputStorageRecord",
  "snapshotDraft",
  "clearSubmittedDraft",
  "recoverFailedInput",
  "restorePrivateInputs",
  "openForkResult",
  "validForkResult",
  "selectCreatedThread",
  "applyGoalComposerReceipt",
  "updateGoalComposerPending",
  "applyAcceptedMessageEdit",
  "applyAgyOnboardingFailure",
  "cancelMessageEdit",
  "applyQueueReorderResult",
  "confirmQueuedSteerDisplay",
  "reloadQueue",
  "checkQueuedMessageEdit",
  "applyWithdrawnQueuedMessageDraft",
  "completeQueuedEditAction",
  "finishQueuedMessageEdit",
  "applyScheduledMessageWithdrawal",
] as const);

export interface GoalComposerReasonInput {
  readonly submitting?: boolean;
  readonly session?: any;
  readonly creating?: boolean;
  readonly selectedThreadId?: string | null;
  readonly thread?: any;
  readonly backend?: string;
  readonly connected?: boolean;
  readonly busy?: boolean;
  readonly stopping?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyMessage?: string;
  readonly temporarySide?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly deletionLocked?: boolean;
  readonly threadDeleted?: boolean;
  readonly compactionLocked?: boolean;
  readonly activeThread?: boolean;
  readonly hasPending?: boolean;
  readonly unknownGoalRecovery?: boolean;
  readonly claudeGoalSupported?: boolean;
  readonly antigravityGoalSupported?: boolean;
}

// 按 6072e9be6 恢复（LP-0600 / LP-0128）：旧位置 assets/harness/features/goal/composer.js:78-101；
// 统一单源目标模式阻断原因判定（13 条规则与精确文案），供 React 工作区主输入区、+ 菜单与协议层共用。
export function goalComposerReason(input: GoalComposerReasonInput = {}): string {
  const submitting = input.submitting === true;
  const main = readMainSessionState();
  const activeSession = input.session !== undefined ? input.session : session;
  const creating = input.creating !== undefined ? input.creating : Boolean(main?.creating);
  const selectedId = input.selectedThreadId !== undefined ? input.selectedThreadId : (main?.selectedId ?? null);
  const thread = input.thread !== undefined ? input.thread : (main?.thread ?? null);
  const backend = typeof input.backend === "string" && input.backend ? input.backend : "";
  const claude = backend ? backend === "claude" : Boolean(isClaude());
  const antigravity = backend ? backend === "antigravity" : Boolean(isAntigravity());
  const claudeSupported = input.claudeGoalSupported !== undefined ? input.claudeGoalSupported : Boolean(claudeCommandSupported("goal"));
  const agySupported = input.antigravityGoalSupported !== undefined ? input.antigravityGoalSupported : Boolean(antigravityCommandSupported("goal"));

  if (claude && !claudeSupported) return "当前 Claude 实例尚未确认原生目标能力";
  if (antigravity && !agySupported) return "当前 Antigravity 实例尚未确认原生目标能力";
  if (!activeSession || (!creating && (!selectedId || thread?.id !== selectedId))) return "请先打开会话或新建会话";
  const isReadOnly = input.readOnly !== undefined ? input.readOnly : Boolean(threadReadOnly(selectedId));
  if (isReadOnly) return input.readOnlyMessage || String(threadReadOnlyMessage(thread) || "当前只读");
  const isTempSide = input.temporarySide !== undefined ? input.temporarySide : Boolean(temporarySideThread());
  if (isTempSide) return "临时侧边会话不创建持续目标，请返回主会话设置";
  if (!creating && thread?.capabilities?.goalComposer === false) return "当前会话不支持目标模式";
  if (!claude && !antigravity && activeSession.capabilities?.goalComposer !== true) return "当前服务尚不支持创建目标，请更新远程服务；目标草稿会保留";
  const isEditingMsg = input.editingMessage !== undefined ? input.editingMessage : Boolean(editingMessage);
  const isEditingQueued = input.editingQueued !== undefined ? input.editingQueued : Boolean(editingQueuedMessage);
  if (isEditingMsg || isEditingQueued) return "请先完成消息或队列编辑";
  const isDelLocked = input.deletionLocked !== undefined ? input.deletionLocked : Boolean(threadDeletionLocked(selectedId));
  const isDeleted = input.threadDeleted !== undefined ? input.threadDeleted : Boolean(threadDeleted(selectedId));
  if (isDelLocked || isDeleted) return "会话正在删除或已删除，请先核对删除结果";
  const isCompactionLocked = input.compactionLocked !== undefined ? input.compactionLocked : Boolean(compactionLocked(selectedId));
  if (!claude && !antigravity && submitting && isCompactionLocked) return "可继续编辑目标，压缩完成后再创建";
  const isActive = input.activeThread !== undefined ? input.activeThread : Boolean(isActiveThread());
  if (antigravity && !creating && (isActive || isCompactionLocked)) return "请等待 Antigravity 结束当前执行后再创建目标";
  if (!creating && unfinishedGoal(thread?.goal)) {
    return antigravity ? "当前轮次正在执行原生目标，请等待结束或先点击停止" : "此会话已有未完成目标，请通过上方目标栏编辑";
  }
  const connected = input.connected !== undefined ? input.connected : Boolean(getConnected());
  if (!connected) return "连接恢复后可创建目标";
  const busy = input.busy !== undefined ? input.busy : Boolean(getBusy());
  const stopping = input.stopping !== undefined ? input.stopping : Boolean(getStopping());
  if (busy || stopping) return "请等待当前提交完成";
  const hasPending = input.hasPending !== undefined ? input.hasPending : Boolean(pending);
  if (hasPending) return "请先核对上次提交回执，勿重复创建目标";
  const unknownRec =
    input.unknownGoalRecovery !== undefined
      ? input.unknownGoalRecovery
      : Boolean(selectedId && goalComposerRecoveries.get(selectedId)?.recoveryState === "unknown");
  if (unknownRec) return "目标设置结果未知，请先查回执或在本机核对";
  return "";
}

// 按 6072e9be6 恢复（LP-0600）：旧位置 assets/harness/features/goal/composer.js:55-77,102-159；
// 统一目标恢复记录的 sessionStorage 持久化（过滤 pending 重叠 unknown + goalImageIndex 去重）、重载恢复与安全关闭。
export function persistGoalComposerRecoveries(
  required = false,
  opts: {
    readonly storage?: Pick<Storage, "setItem" | "removeItem"> | null;
    readonly activePendingId?: string | null;
    readonly onNotice?: (message: string, isError?: boolean) => void;
  } = {},
): boolean {
  const storage = opts.storage !== undefined ? opts.storage : typeof sessionStorage !== "undefined" ? sessionStorage : null;
  const activePendingId = opts.activePendingId !== undefined ? opts.activePendingId : (pending?.id ?? null);
  const reportNotice = opts.onNotice ?? ((msg: string, err?: boolean) => protocolNotice(msg, err));
  try {
    if (!storage) {
      if (required) throw new Error("storage unavailable");
      return true;
    }
    if (goalComposerRecoveries.size) {
      const payload = [...goalComposerRecoveries.values()]
        .filter((record: any) => record?.recoveryState !== "unknown" || activePendingId !== record?.id)
        .map((record: any) => goalComposerStorageRecord(record));
      storage.setItem(goalReceiptStorageKey, JSON.stringify(payload));
    } else {
      storage.removeItem(goalReceiptStorageKey);
    }
    return true;
  } catch {
    if (required) throw new Error("无法保存已创建会话的目标草稿，请保留页面并核对回执。");
    reportNotice("无法保存目标恢复草稿，请保留页面并完成核对。", true);
    return false;
  }
}

export function restoreGoalComposerRecoveries(opts: { readonly storage?: Pick<Storage, "getItem"> | null } = {}): number {
  const storage = opts.storage !== undefined ? opts.storage : typeof sessionStorage !== "undefined" ? sessionStorage : null;
  if (!storage) return 0;
  let restored = 0;
  try {
    const stored = JSON.parse(storage.getItem(goalReceiptStorageKey) || "[]");
    if (Array.isArray(stored)) {
      for (const saved of stored) {
        const record = hydrateGoalComposerRecord(saved);
        const state = goalSubmissionState(record?.goalSubmission, record?.action);
        if (
          record?.invalid ||
          typeof record?.deviceId !== "string" ||
          typeof record.id !== "string" ||
          !/^[a-zA-Z0-9-]{1,100}$/.test(record.id) ||
          !state?.threadId ||
          record.action !== "create" ||
          (!validGoalComposerDraft(record.draft) && typeof record.recoveryRef !== "string") ||
          !["failed", "unknown"].includes(record.recoveryState) ||
          (!state.firstTurnAccepted && record.manuallyVerified !== true && record.confirmedCreated !== true)
        ) {
          continue;
        }
        goalComposerRecoveries.set(state.threadId, record);
        restored += 1;
      }
    }
  } catch {}
  return restored;
}

export function dismissGoalComposerRecovery(
  record: any,
  opts: {
    readonly deviceId?: string | null;
    readonly activePendingId?: string | null;
    readonly scope?: string | null;
    readonly storage?: Pick<Storage, "setItem" | "removeItem"> | null;
    readonly removeRecovery?: (scope: string, kind: string, ref: string) => Promise<unknown>;
    readonly onNotice?: (message: string, isError?: boolean) => void;
  } = {},
): boolean {
  const id = goalRecordThreadId(record);
  const currentDeviceId = opts.deviceId !== undefined ? opts.deviceId : session?.device?.id;
  const activePendingId = opts.activePendingId !== undefined ? opts.activePendingId : (pending?.id ?? null);
  if (
    !id ||
    (currentDeviceId && record?.deviceId !== currentDeviceId) ||
    record?.recoveryState !== "failed" ||
    goalComposerRecoveries.get(id) !== record ||
    (activePendingId && activePendingId === record.id)
  ) {
    return false;
  }
  goalComposerRecoveries.delete(id);
  const scope = opts.scope !== undefined ? opts.scope : privateInputScope(session);
  const removeFn = opts.removeRecovery ?? ((s: string, k: string, ref: string) => recoveryStore.remove(s, k, ref));
  if (persistGoalComposerRecoveries(false, opts) && record.recoveryRef && scope) {
    void removeFn(scope, "pending", record.recoveryRef).catch(() => {});
  }
  updateComposer();
  return true;
}

export function restoreGoalComposerDrafts(
  opts: {
    readonly deviceId?: string | null;
    readonly activePending?: any;
    readonly storeDraft?: (key: string, draft: any) => void;
    readonly hasDraft?: (key: string) => boolean;
    readonly newDraftKey?: (projectId?: any, backend?: any, instanceId?: any) => string;
  } = {},
): number {
  const currentDeviceId = opts.deviceId !== undefined ? opts.deviceId : session?.device?.id;
  const submitted = getSubmittedDrafts();
  let restored = 0;
  const restoreOne = (record: any, key: string) => {
    if (!record || !key) return;
    if (currentDeviceId && record.deviceId && record.deviceId !== currentDeviceId) return;
    if (!validGoalComposerDraft(record.draft)) return;
    if (record.payload && submitted?.set) submitted.set(record.payload, record.draft);
    if (!opts.hasDraft?.(key)) {
      opts.storeDraft?.(key, record.draft);
      restored += 1;
    }
  };
  for (const [id, record] of goalComposerRecoveries) restoreOne(record, id);
  const activePending = opts.activePending !== undefined ? opts.activePending : pending;
  if (!activePending || !goalComposerAction(activePending.action, activePending.payload)) return restored;
  const state = goalSubmissionState(activePending.goalSubmission, activePending.action);
  if (activePending.invalid || (activePending.goalSubmission && !state) || (activePending.manuallyVerified && !state?.threadId)) {
    activePending.invalid = true;
    return restored;
  }
  const makeNewKey =
    opts.newDraftKey ?? ((projectId?: any, backend?: any, instanceId?: any) => `new:${projectId || ""}:${backend || "codex"}:${instanceId || ""}`);
  const key =
    activePending.action === "create" &&
    (state?.firstTurnAccepted || activePending.manuallyVerified || activePending.confirmedCreated || activePending.result?.status === "created")
      ? state?.threadId
      : activePending.payload?.threadId || makeNewKey(activePending.payload?.projectId, activePending.payload?.backend, activePending.payload?.instanceId);
  if (key) restoreOne(activePending, key);
  return restored;
}

// 按 6072e9be6 恢复（LP-0057）：旧位置 assets/harness/features/composer/drafts.js & cross-device-recovery-audit.test.mjs:1077-1158；
// 删除时间标签但保留正文时保留 scheduledMessage 撤回元数据；清空全部可见内容时同步清除 scheduledMessageDrafts 并剥离陈旧元数据。
export const scheduledMessageDrafts = new Map<string, Record<string, unknown>>();

function draftHasVisibleContent(draft: Record<string, unknown> | null | undefined): boolean {
  if (!draft || typeof draft !== "object") return false;
  if (typeof draft.text === "string" && draft.text.length > 0) return true;
  if (Array.isArray(draft.skills) && draft.skills.length > 0) return true;
  if (Array.isArray(draft.fileMentions) && draft.fileMentions.length > 0) return true;
  if (Array.isArray(draft.inlineQuotes) && draft.inlineQuotes.length > 0) return true;
  if (Array.isArray(draft.attachments) && draft.attachments.length > 0) return true;
  if (Array.isArray(draft.quotes) && draft.quotes.length > 0) return true;
  if (draft.goalMode) return true;
  if (draft.compactMode) return true;
  if (typeof draft.scheduledAtMs === "number" && Number.isSafeInteger(draft.scheduledAtMs) && draft.scheduledAtMs > 0) return true;
  return false;
}

export function syncScheduledMessageDraft<T extends Record<string, unknown>>(key: string | null | undefined, draft: T): T {
  const targetKey = typeof key === "string" && key.trim() ? key.trim() : "";
  const hasVisible = draftHasVisibleContent(draft);
  const rawMeta = draft?.scheduledMessage;
  if (hasVisible) {
    if (rawMeta && typeof rawMeta === "object") {
      if (targetKey) scheduledMessageDrafts.set(targetKey, { ...(rawMeta as Record<string, unknown>) });
    } else if (targetKey && scheduledMessageDrafts.has(targetKey)) {
      return { ...draft, scheduledMessage: { ...scheduledMessageDrafts.get(targetKey)! } };
    }
    return draft;
  }
  if (targetKey) scheduledMessageDrafts.delete(targetKey);
  if ("scheduledMessage" in draft && draft.scheduledMessage !== undefined) {
    const next = { ...draft };
    delete (next as Record<string, unknown>).scheduledMessage;
    return next;
  }
  return draft;
}

export function smallInputStorageRecord(record?: any): string | null {
  return modelSmallInputStorageRecord(record);
}

export function validForkResult(result?: any, sourceId?: any): boolean {
  return (
    result?.ok === true &&
    result.status === "created" &&
    result.sourceThreadId === sourceId &&
    validRelatedThreadId(result.threadId) &&
    result.threadId !== sourceId &&
    result.conversationId === result.threadId
  );
}

let pendingHostHooks: any = {
  recoveryGeneration: 0,
  submittedDrafts: new Map<any, any>(),
  smallInputStorageRecord,
  validForkResult,
};
export function registerPendingHostHooks(hooks: any = {}): void {
  pendingHostHooks = { ...pendingHostHooks, ...hooks };
}
export function getPendingHostHooks(): Readonly<Record<string, any>> {
  return pendingHostHooks;
}
const getRecoveryGeneration = () => pendingHostHooks.getRecoveryGeneration?.() ?? pendingHostHooks.recoveryGeneration ?? 0;
const setRecoveryScope = (...args: any[]) => pendingHostHooks.setRecoveryScope?.(...args);
const resolveSmallInputStorageRecord = (draft?: any) =>
  typeof pendingHostHooks.smallInputStorageRecord === "function" ? pendingHostHooks.smallInputStorageRecord(draft) : smallInputStorageRecord(draft);
const snapshotDraft = (draft?: any) => pendingHostHooks.snapshotDraft?.(draft) ?? draft;
const getSubmittedDrafts = () => pendingHostHooks.submittedDrafts;
const clearSubmittedDraft = (...args: any[]) => pendingHostHooks.clearSubmittedDraft?.(...args);
const recoverFailedInput = (...args: any[]) => pendingHostHooks.recoverFailedInput?.(...args) ?? Promise.resolve();
const restorePrivateInputs = (...args: any[]) => pendingHostHooks.restorePrivateInputs?.(...args) ?? Promise.resolve();
const openForkResult = (...args: any[]) => pendingHostHooks.openForkResult?.(...args);
const resolveValidForkResult = (result?: any, threadId?: any) =>
  typeof pendingHostHooks.validForkResult === "function" ? pendingHostHooks.validForkResult(result, threadId) : validForkResult(result, threadId);
const selectCreatedThread = (...args: any[]) => pendingHostHooks.selectCreatedThread?.(...args);
const applyScheduledMessageWithdrawal = (...args: any[]) => pendingHostHooks.applyScheduledMessageWithdrawal?.(...args);
const reloadScheduledMessages = (...args: any[]) => pendingHostHooks.reloadScheduledMessages?.(...args) ?? Promise.resolve();
const applyGoalComposerReceipt = (...args: any[]) => pendingHostHooks.applyGoalComposerReceipt?.(...args);
const updateGoalComposerPending = (...args: any[]) => pendingHostHooks.updateGoalComposerPending?.(...args);
const applyAcceptedMessageEdit = (...args: any[]) => pendingHostHooks.applyAcceptedMessageEdit?.(...args);
const applyAgyOnboardingFailure = (...args: any[]) => pendingHostHooks.applyAgyOnboardingFailure?.(...args);
const cancelMessageEdit = (...args: any[]) => pendingHostHooks.cancelMessageEdit?.(...args);
const applyQueueReorderResult = (...args: any[]) => pendingHostHooks.applyQueueReorderResult?.(...args);
const confirmQueuedSteerDisplay = (...args: any[]) => pendingHostHooks.confirmQueuedSteerDisplay?.(...args);
const reloadQueue = (...args: any[]) => pendingHostHooks.reloadQueue?.(...args) ?? Promise.resolve();
const checkQueuedMessageEdit = (...args: any[]) => pendingHostHooks.checkQueuedMessageEdit?.(...args);
const applyWithdrawnQueuedMessageDraft = (...args: any[]) => pendingHostHooks.applyWithdrawnQueuedMessageDraft?.(...args);
const completeQueuedEditAction = (...args: any[]) => pendingHostHooks.completeQueuedEditAction?.(...args);
const finishQueuedMessageEdit = (...args: any[]) => pendingHostHooks.finishQueuedMessageEdit?.(...args);
// 按 6072e9be6 恢复（LP-0060）：旧位置 assets/harness/features/conversation/pending.js:886
// 协议层结案清除待确认回执时同步清理 receiptStore 与持久化存储，防止 editMessage 404 经 sendState 确认后残留 unknown。
function finishPendingRecord(record?: any): void {
  savePending(null, record);
  pendingHostHooks.clearStorePending?.(record);
}

export interface WorkspacePendingHostDeps {
  readonly auth: {
    readonly getState: () => {
      readonly authEpoch?: number;
      readonly deviceId?: string;
      readonly authScope?: string;
      readonly authenticated?: boolean;
      readonly readOnly?: boolean;
    };
  };
  readonly conversation: {
    readonly selectAndLoadThread: (threadId: string) => Promise<unknown>;
    readonly reloadThread: (threadId?: string | null) => Promise<unknown>;
    readonly reportThreadRead?: (threadId: string, opts?: any) => Promise<unknown>;
    readonly applyAcceptedMessageEdit?: (params: any) => any;
  };
  readonly composer: {
    readonly saveDraft: (threadId: string | null | undefined, draft: any) => Promise<unknown>;
    readonly loadDraft: (threadId: string | null | undefined) => Promise<any>;
    readonly deleteDraft: (threadId: string | null | undefined) => Promise<unknown>;
    readonly getCurrentDraftSnapshot?: (key?: string) => any;
    readonly clearSubmittedDraftInput?: (key: string, payload?: any) => void;
    readonly saveAbortedMessageEditRecovery: (input: any) => Promise<any>;
    readonly cancelPromptOptimizationsForThread: (threadId: string, opts?: { readonly notifyServer?: boolean }) => number;
    readonly notifyFailedRecoveries?: () => void;
  };
  readonly approval: {
    readonly reloadQueue: (threadId: string) => Promise<unknown>;
    readonly checkQueuedMessageEdit?: (threadId: string, editId: string) => Promise<any>;
  };
  readonly sidebar: {
    readonly loadSidebar: (opts?: { readonly fresh?: boolean }) => Promise<unknown>;
  };
  readonly transport: {
    readonly request: (path: string, opts?: { readonly method?: "GET" | "POST" | "DELETE"; readonly body?: unknown }) => Promise<any>;
  };
  readonly messageEditBridge: {
    readonly applyAgyOnboardingFailure: (threadId: string, detail?: any) => boolean;
    readonly cancelMessageEdit: (threadId?: string) => void;
  };
  readonly stores: {
    readonly threadLive: { getState: () => any };
    readonly receipt: { getState: () => any };
    readonly streamPacer: { clearThreadPacerEntries: (id: string) => number; clearAllPacerEntries: () => void };
  };
  readonly getSelectedThreadId: () => string | null;
  readonly getSelectionToken?: () => string;
  readonly focusPromptEditor?: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly getRecoveryScope?: () => string | null;
  readonly setRecoveryScope?: (scope: string | null) => void;
  readonly onScheduledMessageWithdrawalApplied?: (
    threadId: string,
    draft: Record<string, unknown>,
    options: { readonly interactive: boolean; readonly restore: boolean },
  ) => void;
}

export const ELVES_CLEAR_SUBMITTED_DRAFT_EVENT = "elves:clear-submitted-draft";

function readSyncDraftSnapshot(scope: string, key: string): any {
  const empty = {
    text: "",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: [],
    quotes: [],
    goalMode: null,
    scheduledAtMs: null,
    permissionMode: undefined,
    permissionBackend: undefined,
  };
  if (typeof localStorage === "undefined") return empty;
  try {
    const raw = localStorage.getItem(`elves:drafts:v2:draft:${scope || "default"}:${key || "$new"}`);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.text !== "string") return empty;
    return {
      text: parsed.text,
      skills: Array.isArray(parsed.skills) ? parsed.skills : [],
      fileMentions: Array.isArray(parsed.fileMentions) ? parsed.fileMentions : [],
      inlineQuotes: Array.isArray(parsed.inlineQuotes) ? parsed.inlineQuotes : [],
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
      quotes: Array.isArray(parsed.quotes) ? parsed.quotes : [],
      goalMode: parsed.goalMode ?? null,
      scheduledAtMs: typeof parsed.scheduledAtMs === "number" && parsed.scheduledAtMs > 0 ? parsed.scheduledAtMs : null,
      ...(typeof parsed.permissionMode === "string" && parsed.permissionMode ? { permissionMode: parsed.permissionMode } : {}),
      ...(typeof parsed.permissionBackend === "string" && parsed.permissionBackend ? { permissionBackend: parsed.permissionBackend } : {}),
    };
  } catch {
    return empty;
  }
}

// 按 6072e9be6 恢复（LP-0179）：旧位置 assets/harness/features/composer/draft-restore.js:572-635 & 09-claude-codex-history-models.case.mjs:5568-5715
// 快/慢回执清理前先固定当前草稿快照并与已提交快照逐字段核对：匹配时可靠清空编辑框与显式权限草稿，发后已修改正文或权限时完整保留新编辑。
function matchingSubmittedDraftSnapshot(current: any, submitted: any, payload?: any): boolean {
  if (!current || typeof current !== "object") return false;
  const expectedText = typeof submitted?.text === "string" ? submitted.text : typeof payload?.prompt === "string" ? payload.prompt : "";
  const actualText = typeof current.text === "string" ? current.text : "";
  if (actualText !== expectedText && actualText.trim() !== expectedText.trim()) return false;
  const expectedPerm =
    typeof submitted?.permissionMode === "string" ? submitted.permissionMode : typeof payload?.permissionMode === "string" ? payload.permissionMode : "";
  const actualPerm = typeof current.permissionMode === "string" ? current.permissionMode : "";
  if (actualPerm !== expectedPerm) return false;
  if (Boolean(current.goalMode) !== Boolean(submitted?.goalMode)) return false;
  const expectedSched = typeof submitted?.scheduledAtMs === "number" && submitted.scheduledAtMs > 0 ? submitted.scheduledAtMs : null;
  const actualSched = typeof current.scheduledAtMs === "number" && current.scheduledAtMs > 0 ? current.scheduledAtMs : null;
  if (actualSched !== expectedSched) return false;
  const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  if (
    count(current.skills) !== count(submitted?.skills) ||
    count(current.fileMentions) !== count(submitted?.fileMentions) ||
    count(current.inlineQuotes) !== count(submitted?.inlineQuotes) ||
    count(current.attachments) !== count(submitted?.attachments) ||
    count(current.quotes) !== count(submitted?.quotes)
  ) {
    return false;
  }
  return true;
}

function createDraftRecoveryHostHooks(
  deps: WorkspacePendingHostDeps,
  scopeApi: { readonly get: () => string | null; readonly set: (scope: string | null) => void },
) {
  const getRecoveryGen = () => deps.auth.getState().authEpoch ?? deps.stores.receipt.getState().authEpoch ?? 0;
  const resolveScope = () => scopeApi.get() || privateInputScope(session) || deps.auth.getState().authScope || deps.auth.getState().deviceId || "";
  const resolveDeviceId = () => deps.auth.getState().deviceId || session?.device?.id || "";

  const snapshotDraftHook = (overrideKey?: string) => {
    const key = overrideKey || deps.getSelectedThreadId() || "$new";
    if (typeof deps.composer.getCurrentDraftSnapshot === "function") {
      const live = deps.composer.getCurrentDraftSnapshot(key);
      if (live && typeof live === "object") return live;
    }
    return readSyncDraftSnapshot(resolveScope(), key);
  };

  const clearSubmittedDraftHook = (payload?: any, current = true) => {
    const key = typeof payload?.threadId === "string" && payload.threadId ? payload.threadId : "$new";
    const submittedMap = getSubmittedDrafts();
    const submitted = payload && submittedMap?.get ? submittedMap.get(payload) : null;
    if (payload && submittedMap?.delete) submittedMap.delete(payload);
    // 新建与已有会话清理前先固定当前草稿快照；发后若用户已修改正文/权限/附件，不得误清或删掉用户新草稿。（LP-0179 按 6072e9be6 恢复）
    const currentDraft = current ? snapshotDraftHook(key) : null;
    if (current && submitted && currentDraft && !matchingSubmittedDraftSnapshot(currentDraft, submitted, payload)) {
      return;
    }
    void Promise.resolve(deps.composer.deleteDraft(key)).catch(() => {});
    if (current && (!submitted || (currentDraft && matchingSubmittedDraftSnapshot(currentDraft, submitted, payload)))) {
      deps.composer.clearSubmittedDraftInput?.(key, payload);
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent(ELVES_CLEAR_SUBMITTED_DRAFT_EVENT, { detail: { key, payload } }));
      }
    }
  };

  const recoverFailedInputHook = async (record?: any) => {
    if (!record || !["send", "create", "editMessage"].includes(record.action) || goalComposerAction(record.action, record.payload)) return;
    const currentDeviceId = resolveDeviceId();
    if (record.deviceId && currentDeviceId && record.deviceId !== currentDeviceId) return;
    const currentScope = privateInputScope(session) || resolveScope();
    if (record.recoveryScope && currentScope && record.recoveryScope !== currentScope) return;
    // 按 6072e9be6 恢复（LP-0492）：旧位置 assets/harness/features/composer/draft-restore.js:385-487
    if (record.recoveryRef && !record.draft) {
      throw new Error("本地草稿暂时无法读取，原回执已保留。请恢复存储后再核对，勿重新发送。");
    }
    if (record.action === "editMessage") {
      const tid = typeof record.payload?.threadId === "string" ? record.payload.threadId : "";
      if (!tid) return;
      const text = typeof record.draft?.text === "string" ? record.draft.text : typeof record.payload?.prompt === "string" ? record.payload.prompt : "";
      const quotes = Array.isArray(record.draft?.quotes) ? record.draft.quotes : Array.isArray(record.payload?.quotes) ? record.payload.quotes : [];
      await deps.composer.saveAbortedMessageEditRecovery({
        threadId: tid,
        text,
        originalText: "",
        quotes,
        originalQuotes: [],
        reason: record.reason || record.result?.message,
      });
      deps.composer.notifyFailedRecoveries?.();
      return;
    }
    const scope = currentScope || "default";
    const expectedGen = getRecoveryGen();
    const fallbackText = typeof record.payload?.composerDraft?.text === "string" ? record.payload.composerDraft.text : record.payload?.prompt || "";
    const draft: any = record.draft
      ? {
          text: typeof record.draft.text === "string" ? record.draft.text : "",
          skills: Array.isArray(record.draft.skills) ? record.draft.skills.map((s: any) => ({ ...s })) : [],
          fileMentions: Array.isArray(record.draft.fileMentions) ? record.draft.fileMentions.map((f: any) => ({ ...f })) : [],
          inlineQuotes: Array.isArray(record.draft.inlineQuotes) ? record.draft.inlineQuotes.map((q: any) => ({ ...q })) : [],
          attachments: Array.isArray(record.draft.attachments) ? [...record.draft.attachments] : [],
          quotes: Array.isArray(record.draft.quotes) ? record.draft.quotes.map((entry: any) => ({ ...entry })) : [],
          goalMode: record.draft.goalMode === true,
          scheduledAtMs: typeof record.draft.scheduledAtMs === "number" && record.draft.scheduledAtMs > 0 ? record.draft.scheduledAtMs : null,
          ...(Array.isArray(record.draft.queueInsertBeforeIds) ? { queueInsertBeforeIds: [...record.draft.queueInsertBeforeIds] } : {}),
          ...(typeof record.draft.permissionMode === "string" && record.draft.permissionMode ? { permissionMode: record.draft.permissionMode } : {}),
          ...(typeof record.draft.permissionBackend === "string" && record.draft.permissionBackend
            ? { permissionBackend: record.draft.permissionBackend }
            : {}),
        }
      : {
          text: fallbackText,
          skills: Array.isArray(record.payload?.skills) ? record.payload.skills.map((s: any) => ({ ...s })) : [],
          fileMentions: Array.isArray(record.payload?.composerDraft?.fileMentions) ? record.payload.composerDraft.fileMentions : [],
          inlineQuotes: Array.isArray(record.payload?.composerDraft?.inlineQuotes) ? record.payload.composerDraft.inlineQuotes : [],
          attachments: [
            ...(Array.isArray(record.payload?.images)
              ? record.payload.images.map((image: any) => ({ ...image, kind: image.staged ? "staged-image" : "inline" }))
              : []),
            ...(Array.isArray(record.payload?.files) ? record.payload.files : []),
          ],
          quotes: Array.isArray(record.payload?.quotes) ? record.payload.quotes.map((entry: any) => ({ ...entry })) : [],
          goalMode: false,
          scheduledAtMs: null,
          ...(Array.isArray(record.payload?.queueInsertBeforeIds) ? { queueInsertBeforeIds: [...record.payload.queueInsertBeforeIds] } : {}),
        };
    const recovery: any = { ...record, draft, recoveryScope: scope };
    try {
      await recoveryStore.put(scope, [{ kind: "failed", id: record.id, value: recovery }]);
    } catch (error: any) {
      const serialized = smallInputStorageRecord(recovery);
      if (!serialized) throw new Error(recoveryStorageMessage(error));
      if (typeof sessionStorage === "undefined") throw new Error(recoveryStorageMessage(error));
      recovery.sessionRecovery = true;
      const existing = readRawLegacyFailedInputsFromStorage(sessionStorage).filter((item: any) => item?.id !== recovery.id);
      try {
        persistSmallInputRecoveriesToStorage(sessionStorage, [...existing, recovery]);
      } catch (storageError: any) {
        throw new Error(recoveryStorageMessage(storageError));
      }
    }
    if (expectedGen !== getRecoveryGen() || (record.deviceId && resolveDeviceId() && record.deviceId !== resolveDeviceId())) return;
    // 草稿可读且当前槽位为空（或与本次提交内容一致）时自动回填到对应会话或 $new；非空不一致时绝不覆盖，保留恢复记录。
    const targetKey = typeof record.payload?.threadId === "string" && record.payload.threadId.trim() ? record.payload.threadId.trim() : "$new";
    const existingDraft = await deps.composer.loadDraft(targetKey);
    const isExistingEmpty = !existingDraft || isDraftContentEmpty(existingDraft);
    const isSameContent = Boolean(existingDraft && existingDraft.text === draft.text);
    if ((isExistingEmpty || isSameContent) && !editingQueuedMessage && !editingMessage) {
      if (record.action === "create" && !draft.permissionMode && typeof record.payload?.permissionMode === "string") {
        draft.permissionMode = record.payload.permissionMode;
        if (typeof record.payload?.backend === "string") draft.permissionBackend = record.payload.backend;
      }
      const savedDraft = await deps.composer.saveDraft(targetKey, draft);
      if (savedDraft && !recovery.sessionRecovery) {
        await recoveryStore.remove(scope, "failed", record.id);
      }
    }
    deps.composer.notifyFailedRecoveries?.();
  };

  const restorePrivateInputsHook = async (
    value?: any,
    options?: {
      readonly replace?: boolean;
      readonly expected?: { readonly owner: string | null; readonly generation: string | null } | null;
      readonly onAuthorizedScopeReady?: () => void;
    },
  ) => {
    const scope = privateInputScope(value) || resolveScope();
    if (!scope) return;
    const expectedGen = getRecoveryGen();
    // 对齐 6072e9be6 基线（draft-restore.js:199）：授权启动或新身份恢复时允许 replace=true 接管并清理磁盘上一次会话遗留的旧 owner，
    // 防止 IndexedDB meta["owner"] 卡在旧设备作用域导致后续每次发送均抛 RecoveryAuthorizationError 误报“本地草稿存储不可用”；
    // 携带 expected 快照时同步校验 CAS，同身份运行期重连（replace: false）则拒绝覆盖其他标签页已更换的新授权。
    const hasExplicitExpected = Boolean(options && typeof options === "object" && "expected" in options);
    const replace = typeof options?.replace === "boolean" ? options.replace : hasExplicitExpected ? Boolean(options?.expected) : true;
    await recoveryStore.activate(scope, {
      replace,
      ...(hasExplicitExpected ? { expected: options?.expected ?? null } : {}),
    });
    if (expectedGen !== getRecoveryGen()) return;
    scopeApi.set(scope);
    if (typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.setItem("elves-input-owner", scope);
      } catch {}
    }
    options?.onAuthorizedScopeReady?.();
    // 用户要求（2026-12-09）：排队消息取回即为普通草稿，升级后自动清理旧版会话存储中的受限队列编辑残留。（LP-0491 按 6072e9be6 恢复）
    restoreQueuedEdits();
    const listed: any =
      typeof recoveryStore.listMany === "function"
        ? await recoveryStore.listMany(scope, ["pending", "queue-edit"])
        : await Promise.all([recoveryStore.list(scope, "pending"), recoveryStore.list(scope, "queue-edit")]);
    const [records, savedQueueEdits] = Array.isArray(listed) ? listed : [[], []];
    if (expectedGen !== getRecoveryGen()) return;
    const pendingEntries = Array.isArray(records) ? records : [];
    for (const entry of pendingEntries) {
      const rec = entry?.value ?? entry;
      if (rec && typeof rec.id === "string") installReceipt(rec);
    }
    // 用户要求（2026-12-09）：排队消息取回直接作为普通草稿，不再恢复受限排队编辑态；清理旧版残留 queue-edit 记录。（LP-0491 按 6072e9be6 恢复）
    const queueEditEntries = Array.isArray(savedQueueEdits) ? savedQueueEdits : [];
    for (const entry of queueEditEntries) {
      if (entry?.id) void Promise.resolve(recoveryStore.remove(scope, "queue-edit", entry.id)).catch(() => {});
    }
  };

  return {
    getRecoveryGeneration: getRecoveryGen,
    setRecoveryScope: (scope: string | null) => scopeApi.set(scope),
    smallInputStorageRecord,
    snapshotDraft: snapshotDraftHook,
    clearSubmittedDraft: clearSubmittedDraftHook,
    recoverFailedInput: recoverFailedInputHook,
    restorePrivateInputs: restorePrivateInputsHook,
  };
}

function createForkGoalAndEditHostHooks(deps: WorkspacePendingHostDeps, clearSubmittedDraftHook: (payload?: any) => void) {
  const resolveDeviceId = () => deps.auth.getState().deviceId || session?.device?.id || "";
  const resolveScope = () => privateInputScope(session) || deps.auth.getState().authScope || deps.auth.getState().deviceId || "";

  const selectCreatedThreadHook = async (id: string) => {
    if (!id) return;
    const newDraft = await deps.composer.loadDraft("$new");
    if (newDraft) {
      await deps.composer.saveDraft(id, newDraft);
    }
    const selection = deps.conversation.selectAndLoadThread(id);
    await deps.composer.deleteDraft("$new");
    return selection;
  };

  // 按 6072e9be6 恢复（LP-0180）：旧位置 scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:2006-2070；
  // 分支回执切入新会话前须校验 selectionToken（切换会话或授权后不强制跳转），切入后聚焦输入框且不清空源草稿。
  const openForkResultHook = async (record: any, result: any) => {
    if (!validForkResult(result, record?.payload?.threadId)) {
      throw new Error("分支回执身份不匹配，请核对原请求，不要重复创建");
    }
    const scope = resolveScope();
    const deviceId = resolveDeviceId();
    if ((record.deviceId && deviceId && record.deviceId !== deviceId) || (record.operationScope && scope && record.operationScope !== scope)) return;
    void Promise.resolve(deps.sidebar.loadSidebar({ fresh: true })).catch((error: any) => {
      if (scope === resolveScope()) deps.showNotice(`分支已创建，会话列表刷新失败：${error?.message || "未知错误"}`, true);
    });
    const selectedId = deps.getSelectedThreadId() || readMainSessionState().selectedId;
    const tokenMatches = !record.selectionToken || typeof deps.getSelectionToken !== "function" || deps.getSelectionToken() === record.selectionToken;
    if (selectedId === record.payload.threadId && tokenMatches) {
      await deps.conversation.selectAndLoadThread(result.threadId);
      if (scope === resolveScope() && (deps.getSelectedThreadId() || readMainSessionState().selectedId) === result.threadId) {
        deps.focusPromptEditor?.();
      }
    }
    if (scope === resolveScope()) {
      const warning = [result.warning, result.permissionWarning].filter((v: any) => typeof v === "string" && v).join("；");
      deps.showNotice(warning || "已分支到新聊天", Boolean(warning));
    }
  };

  const persistGoalRecoveries = (required = false) =>
    persistGoalComposerRecoveries(required, {
      onNotice: deps.showNotice,
    });

  const updateGoalComposerPendingHook = (record: any) => {
    try {
      savePending(record);
    } catch {
      installReceipt(record);
      receiptNotice(record, "目标回执已保留在当前页面，但浏览器无法更新会话存储；请保持页面打开并核对。", true);
    }
  };

  const applyGoalComposerReceiptHook = async (record: any, receipt: any, { allowSelection = false, manuallyVerified = false }: any = {}) => {
    const deviceId = resolveDeviceId();
    const scope = resolveScope();
    if (
      !record ||
      (record.deviceId && deviceId && record.deviceId !== deviceId) ||
      !goalComposerAction(record.action, record.payload) ||
      ((record.operationScope || record.recoveryScope) && scope && (record.operationScope || record.recoveryScope) !== scope)
    ) {
      return;
    }
    const result = receipt?.result || {};
    if (
      receipt?.state === "completed" &&
      result.ok === true &&
      result.backend === "claude" &&
      result.nativeCommand?.name === "goal" &&
      typeof result.nativeCommand.id === "string" &&
      validRelatedThreadId(result.threadId) &&
      (!record.payload.threadId || record.payload.threadId === result.threadId)
    ) {
      clearSubmittedDraftHook(record.payload);
      if (receiptById(record.id)) savePending(null, record);
      goalComposerRecoveries.delete(result.threadId);
      persistGoalRecoveries();
      if (record.action === "create" && allowSelection) {
        await selectCreatedThreadHook(result.threadId);
      } else if (deps.getSelectedThreadId() === result.threadId) {
        await deps.conversation.reloadThread(result.threadId);
      }
      void deps.sidebar.loadSidebar({ fresh: true }).catch(() => {});
      updateComposer();
      return "succeeded";
    }
    const state = goalSubmissionState(result.goalSubmission, record.action) || goalSubmissionState(record.goalSubmission, record.action);
    const targetThreadId = state?.threadId || record.payload.threadId;
    if (targetThreadId && threadDeleted(targetThreadId, record.deviceId)) {
      goalComposerRecoveries.delete(targetThreadId);
      persistGoalRecoveries();
      if (receiptById(record.id)) savePending(null, record);
      return "failed";
    }
    const outcome = manuallyVerified ? "failed" : goalReceiptOutcome(receipt, record.action);
    if (outcome === "pending") {
      updateGoalComposerPendingHook({ ...record, receiptState: "pending", result, ...(state ? { goalSubmission: state } : {}) });
      return "pending";
    }
    if (outcome === "succeeded") {
      clearSubmittedDraftHook(record.payload);
      if (receiptById(record.id)) savePending(null, record);
      if (targetThreadId) {
        goalComposerRecoveries.delete(targetThreadId);
        persistGoalRecoveries();
      }
      if (record.action === "create" && allowSelection && targetThreadId) {
        await selectCreatedThreadHook(targetThreadId);
      } else if (targetThreadId && deps.getSelectedThreadId() === targetThreadId) {
        await deps.conversation.reloadThread(targetThreadId);
      }
      void deps.sidebar.loadSidebar({ fresh: true }).catch(() => {});
      updateComposer();
      return "succeeded";
    }
    if (receiptById(record.id)) savePending(null, record);
    if (targetThreadId && record.action === "create") {
      goalComposerRecoveries.set(targetThreadId, {
        ...record,
        recoveryState: outcome,
        result,
        ...(state ? { goalSubmission: state } : {}),
      });
      persistGoalRecoveries();
    }
    deps.showNotice(goalComposerReceiptMessage(record, outcome), true);
    updateComposer();
    return outcome;
  };

  // 按 6072e9be6 恢复（LP-0293）：旧位置 assets/harness/features/messages/message-edit.js:385-620；
  // 删除 pending.ts 重复实现，单源委托 conversationController.applyAcceptedMessageEdit 并同步退出编辑态与刷新输入区。
  const applyAcceptedMessageEditHook = (params: any = {}) => {
    const delegate = deps.conversation.applyAcceptedMessageEdit;
    if (typeof delegate !== "function") {
      return { applied: false, rendered: false, needsFullSelect: false };
    }
    const outcome = delegate(params) ?? { applied: false, rendered: false, needsFullSelect: false };
    const threadId = typeof params?.threadId === "string" ? params.threadId : "";
    if (outcome.applied || outcome.needsFullSelect) {
      deps.messageEditBridge.cancelMessageEdit(threadId || undefined);
      if (threadId) clearSentMessageDisplays(threadId, { retire: true });
      updateComposer();
    }
    return outcome;
  };

  return {
    validForkResult,
    openForkResult: openForkResultHook,
    selectCreatedThread: selectCreatedThreadHook,
    updateGoalComposerPending: updateGoalComposerPendingHook,
    applyGoalComposerReceipt: applyGoalComposerReceiptHook,
    applyAcceptedMessageEdit: applyAcceptedMessageEditHook,
    applyAgyOnboardingFailure: (threadId: string, detail?: any) => deps.messageEditBridge.applyAgyOnboardingFailure(threadId, detail),
    cancelMessageEdit: (threadId?: string) => {
      if (editingMessage && (!threadId || editingMessage.threadId === threadId)) setEditingMessage(null);
      deps.messageEditBridge.cancelMessageEdit(threadId);
    },
  };
}

function createQueueReceiptHostHooks(deps: WorkspacePendingHostDeps, getScope: () => string | null) {
  const appliedWithdrawnKeys = new Set<string>();

  const finishQueuedMessageEditHook = (edit?: any) => {
    // 按 6072e9be6 恢复（LP-0010 / LP-0493）：旧位置 assets/harness/features/queue/queued-edit.js:690-744 & features/composer/drafts.js:518-531
    if (!edit) return;
    const head = queuedEdits.get(edit.threadId);
    const isHead = head === edit;
    let parent: any = null;
    if (!isHead && head) {
      let cursor = head;
      let steps = 0;
      while (cursor?.previousEdit && steps++ < 32) {
        if (cursor.previousEdit === edit) {
          parent = cursor;
          break;
        }
        cursor = cursor.previousEdit;
      }
    }
    const previous = validQueuedMessageEdit(edit.previousEdit) && edit.previousEdit.threadId === edit.threadId ? edit.previousEdit : null;
    if (isHead) {
      if (previous) queuedEdits.set(edit.threadId, previous);
      else queuedEdits.delete(edit.threadId);
    } else if (parent) {
      parent.previousEdit = previous;
    }
    if (typeof edit.threadId === "string" && edit.threadId) {
      deps.composer.cancelPromptOptimizationsForThread(edit.threadId);
    }
    if (editingQueuedMessage === edit) {
      setEditingQueuedMessage(null);
    }
    const scope = getScope() || privateInputScope(session) || deps.auth.getState().authScope || deps.auth.getState().deviceId || null;
    const deviceId = deps.auth.getState().deviceId || session?.device?.id || "";
    if (scope && deviceId && edit.editId && edit.deviceId === deviceId && threadEphemeralState(edit.threadId) !== true) {
      void recoveryStore.remove(scope, "queue-edit", edit.editId).catch(() => {});
    }
    try {
      const storage = typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
      if (storage) {
        const remaining = [...queuedEdits.values()].map(item => sanitizeQueuedEdit(item));
        if (remaining.length) storage.setItem("elves-queue-edits", JSON.stringify(remaining));
        else storage.removeItem("elves-queue-edits");
      }
    } catch {
      deps.showNotice("无法保存队列编辑草稿，请保持页面打开并完成发送。", true);
    }
  };

  const applyQueueReorderResultHook = (id: string, result: any, readVersion?: number) => {
    // 按 6072e9be6 恢复（LP-0010 / LP-0642）：旧位置 assets/harness/features/queue/queue.js:170-187
    if (!id) return;
    const reloadOnFailure = () => {
      void deps.approval.reloadQueue(id).catch((error: any) => {
        if (error?.name === "AbortError") return;
        deps.showNotice(`队列顺序同步失败：${error?.message || "未知错误"}`, true);
      });
    };
    const slice = deps.stores.threadLive.getState().byThreadId?.[id];
    const currentVersion = typeof slice?.queue?.version === "number" ? slice.queue.version : null;
    const versionMismatch = typeof readVersion === "number" && currentVersion != null && readVersion !== currentVersion && !isVersionedQueueSnapshot(result);
    if (!Array.isArray(result?.queuedMessages) || result?.queueSyncPending === true || versionMismatch) {
      reloadOnFailure();
      return;
    }
    const outcome = deps.stores.threadLive.getState().ingestQueueSnapshot?.(id, {
      queuedMessages: result.queuedMessages,
      queuedEdits: Array.isArray(result.queuedEdits) ? result.queuedEdits : undefined,
      queueEpoch: typeof result.queueEpoch === "string" ? result.queueEpoch : null,
      queueRevision: typeof result.queueRevision === "number" ? result.queueRevision : null,
      authoritative: false,
      updatedAt: Date.now(),
    });
    if (outcome?.decision === "needsReload") {
      reloadOnFailure();
    }
  };

  const confirmQueuedSteerDisplayHook = (id: string, messageId: string, result: any, explicitOwnerKey?: string) => {
    // 按 6072e9be6 恢复（LP-0010 / LP-0055 / LP-0645）：旧位置 assets/harness/features/queue/queue.js:482-535
    if (!id || !messageId) return;
    let record = sentMessageDisplayFor({ id: messageId }, id);
    const slice = deps.stores.threadLive.getState().byThreadId?.[id];
    const message = slice?.queue?.messages?.find((item: any) => item?.id === messageId) || null;
    // 刷新后查询原回执也不能把压缩操作恢复成一条用户消息。（LP-0010 按 6072e9be6 恢复）
    if (message?.action === "compact") return;
    const clientMessageId = (message && visibleQueueMessageKey(message)) || message?.clientUserMessageId || messageId;
    const prompt = message ? queueMessageDisplayPrompt(message) : "";
    const payload = message ? queuedMessageSendPayload(message, id) : null;
    if (!record && payload) {
      record = rememberSendDisplay(payload);
      if (record) record.messageId = messageId;
    } else if (record && !record.confirmed && payload) {
      record.payload = payload;
      record.item = null;
    }
    if (record) {
      confirmSendDisplay(record.payload, result, { steering: true });
    }
    const rawConfirmedItem = (message ? queuedMessageConfirmedItem(message, id) : null) || record?.item || null;
    const steerSentAtMs = typeof result?.sentAtMs === "number" && Number.isFinite(result.sentAtMs) && result.sentAtMs > 0 ? result.sentAtMs : undefined;
    const confirmedItem = rawConfirmedItem
      ? {
          ...rawConfirmedItem,
          ...(result?.pendingSteering === true ? { pendingSteering: true } : {}),
          ...(steerSentAtMs !== undefined ? { sentAtMs: steerSentAtMs } : {}),
        }
      : null;
    const receiptState = deps.stores.receipt.getState();
    const ownerKey =
      typeof explicitOwnerKey === "string" && explicitOwnerKey.trim() ? explicitOwnerKey.trim() : deps.getSelectedThreadId() === id ? "main" : `side:${id}`;
    const authEpoch = receiptState.authEpoch;
    receiptState.recordConfirmedMessage?.(
      ownerKey,
      {
        clientMessageId,
        threadId: id,
        turnId: result?.turnId ?? null,
        messageId,
        status: "confirmed",
        text: prompt,
        ...(steerSentAtMs !== undefined ? { sentAtMs: steerSentAtMs } : {}),
        ...(result?.pendingSteering === true ? { pendingSteering: true } : {}),
        ...(confirmedItem ? { item: confirmedItem } : {}),
      },
      authEpoch,
    );
    receiptState.clearPending?.(ownerKey, clientMessageId);
  };

  const reloadQueueHook = (pane: any = null) => {
    if (pane?.reloadQueue) return pane.reloadQueue();
    // 按 6072e9be6 恢复（LP-0055）：兼容直接传入字符串 threadId 与 pane 对象两种调用口径。
    const targetId =
      (typeof pane === "string" && pane.trim()) ||
      (typeof pane?.threadId === "string" && pane.threadId) ||
      deps.getSelectedThreadId() ||
      readMainSessionState().selectedId;
    if (!targetId) return Promise.resolve([]);
    return deps.approval.reloadQueue(targetId);
  };

  const checkQueuedMessageEditHook = async (threadId: string, editId: string) => {
    // 按 6072e9be6 恢复（LP-0010 / LP-0646）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:35-111
    if (!threadId || !editId) return null;
    if (typeof deps.approval.checkQueuedMessageEdit === "function") {
      return deps.approval.checkQueuedMessageEdit(threadId, editId);
    }
    const result = await deps.transport.request("/api/read/queueEdit", { method: "POST", body: { threadId, editId } });
    if (result?.threadId !== threadId || result?.editId !== editId) {
      throw new Error("队列编辑状态归属不一致，请重新读取");
    }
    queuedEditChecks.set(editId, { deviceId: deps.auth.getState().deviceId || session?.device?.id || "", loading: false, result, error: "" });
    if (Array.isArray(result.queuedMessages)) {
      deps.stores.threadLive.getState().ingestQueueSnapshot?.(threadId, {
        queuedMessages: result.queuedMessages,
        queuedEdits: Array.isArray(result.queuedEdits) ? result.queuedEdits : undefined,
        queueEpoch: typeof result.queueEpoch === "string" ? result.queueEpoch : null,
        queueRevision: typeof result.queueRevision === "number" ? result.queueRevision : null,
        authoritative: false,
        updatedAt: Date.now(),
      });
    }
    return result;
  };

  const applyWithdrawnQueuedMessageDraftHook = (threadId: string, result: any, { fallbackDraft = null }: any = {}) => {
    // 按 6072e9be6 恢复（LP-0010）：旧位置 assets/harness/features/queue/queued-edit.js:431-510
    if (!threadId) return false;
    const scope = getScope() || privateInputScope(session) || "";
    const messageId = typeof result?.messageId === "string" ? result.messageId : "";
    const dedupKey = messageId ? `${scope}|${threadId}|${messageId}` : "";
    if (dedupKey && appliedWithdrawnKeys.has(dedupKey)) return false;
    const rawDraft = result?.draft && typeof result.draft === "object" ? result.draft : fallbackDraft;
    if (!rawDraft || typeof rawDraft !== "object") return false;
    if (dedupKey) appliedWithdrawnKeys.add(dedupKey);
    const anchors = result?.queueInsertBeforeIds ?? result?.draft?.queueInsertBeforeIds ?? rawDraft.queueInsertBeforeIds ?? null;
    const nextDraft = {
      text: typeof rawDraft.text === "string" ? rawDraft.text : "",
      skills: Array.isArray(rawDraft.skills) ? rawDraft.skills : [],
      fileMentions: Array.isArray(rawDraft.fileMentions) ? rawDraft.fileMentions : [],
      inlineQuotes: Array.isArray(rawDraft.inlineQuotes) ? rawDraft.inlineQuotes : [],
      attachments: Array.isArray(rawDraft.attachments) ? rawDraft.attachments : [],
      quotes: Array.isArray(rawDraft.quotes) ? rawDraft.quotes : [],
      goalMode: false,
      scheduledAtMs: null,
      ...(Array.isArray(anchors) ? { queueInsertBeforeIds: anchors } : {}),
    };
    if (Array.isArray(result?.queuedMessages)) {
      deps.stores.threadLive.getState().ingestQueueSnapshot?.(threadId, {
        queuedMessages: result.queuedMessages,
        queuedEdits: Array.isArray(result.queuedEdits) ? result.queuedEdits : undefined,
        queueEpoch: typeof result.queueEpoch === "string" ? result.queueEpoch : null,
        queueRevision: typeof result.queueRevision === "number" ? result.queueRevision : null,
        authoritative: false,
        updatedAt: Date.now(),
      });
    }
    void Promise.resolve(deps.composer.saveDraft(threadId, nextDraft)).catch(() => {});
    return true;
  };

  const completeQueuedEditActionHook = (_action: any, payload: any, result: any) => {
    const edit = queuedEditById(payload?.threadId, payload?.editId);
    if (edit) finishQueuedMessageEditHook(edit);
    if (payload?.threadId && Array.isArray(result?.queuedMessages)) {
      deps.stores.threadLive.getState().ingestQueueSnapshot?.(payload.threadId, {
        queuedMessages: result.queuedMessages,
        queuedEdits: Array.isArray(result.queuedEdits) ? result.queuedEdits : undefined,
        queueEpoch: typeof result.queueEpoch === "string" ? result.queueEpoch : null,
        queueRevision: typeof result.queueRevision === "number" ? result.queueRevision : null,
        authoritative: false,
        updatedAt: Date.now(),
      });
    }
  };

  return {
    applyQueueReorderResult: applyQueueReorderResultHook,
    confirmQueuedSteerDisplay: confirmQueuedSteerDisplayHook,
    reloadQueue: reloadQueueHook,
    checkQueuedMessageEdit: checkQueuedMessageEditHook,
    applyWithdrawnQueuedMessageDraft: applyWithdrawnQueuedMessageDraftHook,
    completeQueuedEditAction: completeQueuedEditActionHook,
    finishQueuedMessageEdit: finishQueuedMessageEditHook,
  };
}

export function createWorkspacePendingHostHooks(deps: WorkspacePendingHostDeps) {
  let localScope: string | null = null;
  const scopeApi = {
    get: () => deps.getRecoveryScope?.() ?? localScope,
    set: (scope: string | null) => {
      localScope = scope;
      deps.setRecoveryScope?.(scope);
    },
  };
  const draftHooks = createDraftRecoveryHostHooks(deps, scopeApi);
  const forkGoalEditHooks = createForkGoalAndEditHostHooks(deps, draftHooks.clearSubmittedDraft);
  const queueHooks = createQueueReceiptHostHooks(deps, scopeApi.get);
  const applyingWithdrawals = new WeakMap<object, Promise<void>>();
  // 按 6072e9be6 恢复（LP-0057）：旧位置 assets/harness/features/composer/scheduled-message.js:345-465；
  // 定时消息撤回回执完成后恢复草稿并保留 scheduledMessage 元数据，且同步同会话已打开的所有侧边面板。
  const applyScheduledMessageWithdrawalHook = async (record: any, result: any, { interactive = true }: { readonly interactive?: boolean } = {}) => {
    if (!record || typeof record !== "object") return;
    const inflight = applyingWithdrawals.get(record);
    if (inflight) return inflight;
    const run = (async () => {
      const deviceId = session?.device?.id || "";
      const scope = scopeApi.get() || privateInputScope(session) || "default";
      const key = typeof result?.threadId === "string" && result.threadId ? result.threadId : record.payload?.threadId;
      if (!key || !result?.ok || !result?.draft) return;
      if (record.deviceId && deviceId && record.deviceId !== deviceId) return;
      if (record.operationScope && scope && record.operationScope !== scope) return;
      const source = result.draft || {};
      const promptText = typeof source.prompt === "string" ? source.prompt : typeof source.text === "string" ? source.text : "";
      const skills = Array.isArray(source.skills) ? source.skills : [];
      const fileMentions = Array.isArray(source.fileMentions) ? source.fileMentions : [];
      const inlineQuotes = Array.isArray(source.inlineQuotes) ? source.inlineQuotes : [];
      const shift =
        promptText.startsWith(" ") &&
        !skills.some((skill: any) => (skill?._offset || 0) === 0) &&
        !fileMentions.some((item: any) => (item?._offset || 0) === 0) &&
        !inlineQuotes.some((item: any) => (item?._offset || 0) === 0)
          ? 0
          : 1;
      const draft: Record<string, unknown> = {
        text: shift ? ` ${promptText}` : promptText,
        skills: skills.map((skill: any) => ({ ...skill, _offset: (skill?._offset || 0) + shift })),
        fileMentions: fileMentions.map((item: any) => ({ ...item, _offset: (item?._offset || 0) + shift })),
        inlineQuotes: inlineQuotes.map((item: any) => ({ ...item, _offset: (item?._offset || 0) + shift })),
        attachments: [
          ...(Array.isArray(source.images) ? source.images.map((img: any) => ({ ...img, kind: img?.staged ? "staged-image" : "inline" })) : []),
          ...(Array.isArray(source.files) ? source.files : []),
        ],
        quotes: Array.isArray(source.quotes) ? source.quotes.map((entry: any) => ({ ...entry })) : [],
        goalMode: null,
        scheduledAtMs: typeof result.sendAtMs === "number" && result.sendAtMs > 0 ? result.sendAtMs : null,
        scheduledMessage: {
          withdrawalId: record.id,
          model: source.model || "",
          reasoningEffort: source.reasoningEffort || "",
          ...(source.permissionMode ? { permissionMode: source.permissionMode } : {}),
        },
      };
      const syncSidePanesAfterWithdrawal = (restore: boolean) => {
        const sidePanes = getConversationPanesForThread(key) || [];
        for (const sidePane of sidePanes) {
          if (!sidePane || sidePane.primaryMain || sidePane.disposed) continue;
          if (restore) sidePane.composer?.restoreDraft?.(key);
          sidePane.composer?.onScheduledMessagesChanged?.();
          sidePane.composer?.onReceiptChanged?.();
          sidePane.composer?.updateComposer?.();
        }
      };
      const visible = deps.getSelectedThreadId() === key && !editingMessage && !editingQueuedMessage;
      const current = visible ? deps.composer.getCurrentDraftSnapshot?.(key) : await deps.composer.loadDraft(key).catch(() => null);
      if (current?.scheduledMessage?.withdrawalId === record.id) {
        await deps.composer.saveDraft(key, syncScheduledMessageDraft(key, current));
        return;
      }
      const recovery = {
        id: `scheduled-${record.id}`,
        action: "send",
        payload: { threadId: key },
        deviceId: record.deviceId,
        recoveryScope: scope,
        draft,
        time: Date.now(),
        recoveryReason: "scheduled-withdrawal",
      };
      await recoveryStore.put(scope, [{ kind: "failed", id: recovery.id, value: recovery }]).catch(() => {});
      const replaceable =
        !draftHasVisibleContent(current) ||
        (visible &&
          typeof deps.getSelectionToken === "function" &&
          record.selectionToken === deps.getSelectionToken() &&
          JSON.stringify(current) === JSON.stringify(record.draft));
      if (!replaceable) {
        updateComposer();
        syncSidePanesAfterWithdrawal(false);
        deps.onScheduledMessageWithdrawalApplied?.(key, draft, { interactive, restore: false });
        return;
      }
      if (draftHasVisibleContent(current)) {
        const backup = { ...recovery, id: `scheduled-backup-${record.id}`, draft: current, recoveryReason: "scheduled-edit-backup" };
        await recoveryStore.put(scope, [{ kind: "failed", id: backup.id, value: backup }]).catch(() => {});
      }
      const synced = syncScheduledMessageDraft(key, draft);
      await deps.composer.saveDraft(key, synced);
      await recoveryStore.remove(scope, "failed", recovery.id).catch(() => {});
      updateComposer();
      syncSidePanesAfterWithdrawal(true);
      deps.onScheduledMessageWithdrawalApplied?.(key, synced, { interactive, restore: true });
    })();
    applyingWithdrawals.set(record, run);
    try {
      await run;
    } finally {
      applyingWithdrawals.delete(record);
    }
  };
  return {
    ...draftHooks,
    ...forkGoalEditHooks,
    ...queueHooks,
    applyScheduledMessageWithdrawal: applyScheduledMessageWithdrawalHook,
    clearStorePending: (record?: any) => {
      if (!record || typeof record !== "object") return;
      const receiptApi = deps.stores.receipt.getState();
      const ids = [record.payload?.clientUserMessageId, record.confirmationClientUserMessageId, record.id].filter(
        (v: unknown): v is string => typeof v === "string" && v.trim().length > 0,
      );
      const threadId = typeof record.payload?.threadId === "string" ? record.payload.threadId.trim() : "";
      const owners = threadId ? ["main", `side:${threadId}`] : ["main"];
      for (const ownerKey of owners) {
        for (const targetId of ids) {
          receiptApi.clearPending?.(ownerKey, targetId);
        }
      }
    },
  };
}

function clearSettledUnread(threadId?: any, scope?: any): any {
  if (!threadId) return;
  clearThreadUnreadAfterSend(threadId, {
    scope,
    pane: getMainConversationPane(),
    onChanged: renderSidebar,
  });
}

function retainsInlineAgyOnboardingEdit(action?: any, payload?: any, errorCode?: any): any {
  return (
    action === "editMessage" &&
    errorCode === "agyOnboardingRequired" &&
    Boolean(payload?.threadId) &&
    editingMessage?.threadId === payload.threadId &&
    (!payload.turnId || editingMessage.turnId === payload.turnId) &&
    (!payload.messageId || editingMessage.messageId === payload.messageId) &&
    (!payload.clientUserMessageId || !editingMessage.clientUserMessageId || editingMessage.clientUserMessageId === payload.clientUserMessageId)
  );
}

async function dispatchReceiptEvent(threadId?: any, receiptEvent?: any): Promise<any> {
  const targetId: any = typeof threadId === "string" && threadId ? threadId : null;
  if (!targetId) return;
  const eventName = `receipt.${receiptEvent?.kind || "resolved"}`;
  const asyncTasks: any = [];
  dispatchToSubscribedPanes(
    targetId,
    (pane: any) => {
      const result: any = pane.handleReceiptResult?.(receiptEvent);
      if (result && typeof result.then === "function") {
        asyncTasks.push(
          Promise.resolve(result).catch((error: any) => {
            reportPaneHandlerError(eventName, pane, error, { async: true });
          }),
        );
      }
    },
    { includeMain: true, eventName },
  );
  if (asyncTasks.length) await Promise.all(asyncTasks);
}

async function persistReliableMutationRecord({
  id,
  action,
  payload,
  queueAction,
  goalAction,
  deviceId,
  generation,
  operationScope,
  recoveryData,
  recoveryDraft,
  timing,
  timingNow,
}: any): Promise<void> {
  const persistStartedAt: any = timingNow();
  const release: any = reserveReceipt(payload);
  if (!release)
    throw Object.assign(new Error(queueAction ? "队列操作仍待确认，请先查询原回执，不要重复提交。" : "此会话还有待确认的操作，请勿重复提交。"), {
      notSubmitted: true,
    });
  try {
    const paneBindingTokens: any = payload?.threadId
      ? Object.fromEntries(
          getSubscribedConversationPanes(payload.threadId, { includeMain: true })
            .filter((pane: any) => pane?.id && pane.state?.bindingToken)
            .map((pane: any) => [pane.id, pane.state.bindingToken]),
        )
      : null;
    const record: any = {
      id,
      action,
      payload,
      deviceId: session.device.id,
      selectionToken: readMainSessionState().selectionToken,
      ...(paneBindingTokens && Object.keys(paneBindingTokens).length ? { paneBindingTokens } : {}),
      operationScope,
      receiptSurface,
      time: Date.now(),
      // AGY 普通消息受理期间只复用发送按钮，不把“等待开始/响应”做成回执提示；传输或送达未知另行处理。
      ...(!goalAction && ((action === "send" && antigravityThreadId(payload.threadId)) || (action === "create" && payload.backend === "antigravity"))
        ? { agySending: true }
        : {}),
      ...(["send", "create", "setGoal", "editMessage", "withdrawScheduledMessage"].includes(action) ||
      (action === "removeQueued" && payload?.returnDraft === true && recoveryDraft)
        ? {
            // 历史回退事件会重新加载正文；先保存编辑文字与引用，失败或刷新后不能随旧消息节点一起丢失。
            // 排队取回（removeQueued + returnDraft）同步保存本地兜底草稿，兼容连接旧版服务端时断网恢复不丢稿。
            draft:
              action === "editMessage"
                ? {
                    text: payload.prompt,
                    skills: [],
                    attachments: [],
                    quotes: Array.isArray(payload.quotes) ? payload.quotes.map((entry: any) => ({ ...entry })) : [],
                    goalMode: null,
                  }
                : (action === "withdrawScheduledMessage" || action === "removeQueued") && recoveryDraft
                  ? recoveryDraft
                  : getSubmittedDrafts().get(payload) || snapshotDraft(),
            ...(goalAction && (!payload?.threadId || readMainSessionState().selectedId === payload.threadId)
              ? { goalReadVersion: readMainSessionState().goalVersion }
              : {}),
            ...(action === "withdrawScheduledMessage" ? { scheduledMessageData: recoveryData } : {}),
          }
        : {}),
    };
    if (record.draft) {
      const currentScope: any = privateInputScope(session);
      try {
        await recoveryStore.activate(currentScope, { replace: false });
        if (generation !== getRecoveryGeneration() || deviceId !== session?.device.id) throw new Error("设备授权已更换，操作未提交。");
        setRecoveryScope(currentScope);
        record.recoveryScope = currentScope;
        await recoveryStore.put(currentScope, [
          { kind: "pending", id, value: record },
          { kind: "active", id, value: { id } },
        ]);
        record.recoveryRef = id;
      } catch (error: any) {
        if (generation !== getRecoveryGeneration() || deviceId !== session?.device.id || error.name === "RecoveryAuthorizationError") throw error;
        record.recoveryScope = currentScope;
        // 撤回会移除服务端定时任务，完整原输入必须先可靠保存，不能降级为只保留本页。
        if (action === "withdrawScheduledMessage" || !resolveSmallInputStorageRecord(record)) throw error;
        // 大小受控的记录仍可使用会话存储回执；大图片必须先可靠存入 IndexedDB。
        receiptNotice(record, "浏览器本地草稿存储不可用；本次回执将保存在会话存储，未发送草稿仅保留在本页。", true);
      }
      if (generation !== getRecoveryGeneration() || deviceId !== session?.device.id) throw new Error("设备授权已更换，操作未提交。");
    }
    savePending(record);
  } catch (error: any) {
    error.message = recoveryStorageMessage(error, true);
    error.notSubmitted = true;
    if (goalAction)
      Object.assign(error, {
        notSubmitted: true,
        goalReceipt: {
          state: "failed",
          result: { ok: false, message: error.message, code: "receipt-storage-unavailable" },
        },
      });
    throw error;
  } finally {
    timing?.markStage?.("receiptPersistMs", timingNow() - persistStartedAt);
    release();
  }
}

async function handleMutateRequestError(
  error: any,
  { id, action, payload, reliable, goalAction, trackedOperation, currentAuthorization, own, ownsPending }: any,
): Promise<never> {
  if (!currentAuthorization()) throw error;
  const backendAuth = (source: any) => (source?.backendAuthRequired === true || source?.code === 424 ? { backendAuthRequired: true } : {});
  const failureState: any = operationErrorState(error);
  if (error.notSubmitted && failureState === "failed") {
    if (goalAction)
      Object.assign(error, {
        receiptId: id,
        goalReceipt: {
          state: "failed",
          result: {
            ok: false,
            notSent: true,
            message: error.message,
            ...(error.code ? { code: error.code } : {}),
            ...backendAuth(error),
          },
        },
      });
    if (ownsPending()) {
      await settleFailedPendingReceipt(own(), {
        own,
        action,
        payload,
        feedbackResult: {
          ok: false,
          notSent: true,
          message: error.message,
          code: error.code,
          ...backendAuth(error),
        },
        errorCode: error?.errorCode,
      });
    }
    throw error;
  }
  if (goalAction && ownsPending()) {
    const receipt: any = {
      state: failureState,
      result: { ok: false, message: error.message, code: error.code, ...backendAuth(error), outcomeUnknown: failureState === "unknown" },
    };
    Object.assign(error, {
      goalReceipt: receipt,
      receiptId: id,
      result: receipt.result,
      ...backendAuth(error),
      outcomeUnknown: failureState === "unknown",
    });
    updateGoalComposerPending({ ...own(), result: receipt.result, receiptState: receipt.state });
    throw error;
  }
  if (trackedOperation) {
    Object.assign(error, { receiptId: id, operationState: failureState, outcomeUnknown: failureState === "unknown" });
  }
  if (reliable) {
    if (failureState === "failed" && ownsPending()) {
      await settleFailedPendingReceipt(own(), {
        own,
        action,
        payload,
        feedbackResult: {
          ok: false,
          message: error.message,
          code: error.code,
          ...backendAuth(error),
        },
        errorCode: error?.errorCode,
      });
    } else {
      if (own()?.agySending) own().agySending = false;
      if (ownsPending() && error.operationState !== "failed") {
        // 先核对原结果；能够立即查明的断线不短暂显示人工核对横幅。
        markReceiptFeedback(own(), "checking");
        error.pendingFeedback = true;
      }
      if (ownsPending()) void resolvePending(own());
      if (action === "send" && failureState !== "failed") error.deliveryPending = true;
    }
  }
  throw error;
}

async function settleMutatePostResponse(
  rawResult: any,
  { id, action, payload, version, createOriginOwner, goalAction, trackedOperation, own, ownsPending }: any,
): Promise<any> {
  let result: any = { ...rawResult, state: receiptResultState(rawResult) };
  // 删除及定时撤回回执必须匹配原请求；缺字段或串回执不能当成成功清理会话或覆盖草稿。
  if (
    ["deleteThread", "withdrawScheduledMessage"].includes(action) &&
    (result?.requestId !== id || !["pending", "unknown", "failed", "completed"].includes(result?.state))
  ) {
    if (action === "withdrawScheduledMessage" && ownsPending()) {
      markReceiptFeedback(own(), "unknown");
      retryReceipt(own(), 5000, resolvePending);
    }
    throw Object.assign(
      new Error(
        action === "withdrawScheduledMessage"
          ? "撤回回执不完整或与原请求不匹配，请核对原回执，勿重复取回。"
          : "删除回执不完整或与原请求不匹配，请核对原回执，勿重复删除。",
      ),
      { receiptId: id, operationState: "unknown", outcomeUnknown: true },
    );
  }
  if (goalAction) {
    const data: any = result.result || {};
    const goalSubmission: any = goalSubmissionState(data.goalSubmission, action);
    if (ownsPending())
      updateGoalComposerPending({
        ...own(),
        result: data,
        receiptState: goalReceiptOutcome(result, action) === "unknown" ? "unknown" : result.state,
        ...(goalSubmission ? { goalSubmission } : {}),
      });
    if (goalReceiptOutcome(result, action) === "succeeded") return data;
    throw Object.assign(new Error(data.message || (result.state === "pending" ? "目标提交仍在处理，请稍后查回执" : "目标未确认完成，草稿与回执已保留")), {
      goalReceipt: result,
      receiptId: id,
      result: data,
      goalSubmission,
      code: data.code,
      ...(data.backendAuthRequired === true || data.code === 424 ? { backendAuthRequired: true } : {}),
      outcomeUnknown: ["pending", "unknown"].includes(goalReceiptOutcome(result, action)),
    });
  }
  if (result.state === "pending") {
    markReceiptFeedback(own(), "pending");
    const confirmed: any =
      (action === "send" || action === "editMessage") && ownsPending() ? await confirmPendingSend(own(), result.result).catch(() => null) : null;
    if (confirmed && ownsPending()) result = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    else {
      if (ownsPending()) void resolvePending(own());
      throw Object.assign(new Error("操作仍在处理，请稍后查看会话或回执"), {
        deliveryPending: action === "send",
        pendingFeedback: ownsPending(),
        ...(trackedOperation ? { receiptId: id, operationState: "pending", outcomeUnknown: true } : {}),
        ...(["approve", "answer"].includes(action) ? { approvalState: "pending" } : {}),
      });
    }
  }
  if (result.state === "unknown") {
    if (own()?.agySending) own().agySending = false;
    const confirmed: any =
      (action === "send" || action === "editMessage") && ownsPending() ? await confirmPendingSend(own(), result.result).catch(() => null) : null;
    if (confirmed && ownsPending()) result = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    else {
      markReceiptFeedback(own(), "checking");
      if (ownsPending()) void resolvePending(own());
      throw Object.assign(new Error(result.result?.message || "送达状态未知，请在会话中确认，勿重复发送"), {
        pendingFeedback: ownsPending(),
        ...(trackedOperation ? { receiptId: id, operationState: "unknown", outcomeUnknown: true, terminalUnknown: true } : {}),
        ...(["approve", "answer"].includes(action) ? { approvalState: "unknown" } : {}),
        deliveryPending: action === "send" && typeof (result.result?.clientUserMessageId ?? payload.clientUserMessageId) === "string",
      });
    }
  }
  if (action === "forkThread" && result.state === "completed" && !resolveValidForkResult(result.result, payload.threadId)) {
    markReceiptFeedback(own(), "unknown");
    if (ownsPending()) void resolvePending(own());
    throw Object.assign(new Error("分支回执不完整或身份不匹配，请核对原请求，不要重复创建"), { receiptId: id, outcomeUnknown: true });
  }
  if (action === "withdrawScheduledMessage" && result.state === "completed" && ownsPending()) {
    try {
      await applyScheduledMessageWithdrawal(own(), result.result);
    } catch (error: any) {
      markReceiptFeedback(own(), "checking");
      retryReceipt(own(), 5000, resolvePending);
      throw Object.assign(error, { receiptId: id, operationState: "unknown", outcomeUnknown: true });
    }
  }
  if (result.state === "failed") {
    if (ownsPending()) {
      await settleFailedPendingReceipt(own(), {
        own,
        action,
        payload,
        feedbackResult: result.result,
        errorCode: result.result?.errorCode,
      });
    }
  } else if (ownsPending()) {
    finishPendingRecord(own());
  }
  if (result.state === "failed") {
    // 切走再切回原新建页时 selectionVersion 会递增；改为按归属键 receiptInView 判定是否仍在原新建页，
    // 避免已建出 threadId 时因旧版本号跳过切入而滞留空白新建页。
    const stillOnCreateOrigin: any = createOriginOwner ? receiptInView(createOriginOwner) : readMainSessionState().selectionVersion === version;
    if (action === "create" && result.result?.threadId && readMainSessionState().creating && stillOnCreateOrigin) {
      await selectCreatedThread(result.result.threadId);
    }
    throw Object.assign(new Error(result.result?.message || "原生操作未完成"), {
      result: result.result,
      goalSubmission: result.result?.goalSubmission,
      code: result.result?.code,
      receiptId: id,
      operationState: "failed",
      ...(typeof result.result?.errorCode === "string" ? { errorCode: result.result.errorCode } : {}),
      ...(typeof result.result?.onboardingCommand === "string" ? { onboardingCommand: result.result.onboardingCommand } : {}),
      ...(typeof result.result?.instanceLabel === "string" ? { instanceLabel: result.result.instanceLabel } : {}),
      ...(result.result?.notSent === true ? { notSent: true } : {}),
      ...(result.result?.backendAuthRequired === true || result.result?.code === 424 ? { backendAuthRequired: true } : {}),
      ...(["approve", "answer"].includes(action) ? { approvalState: "failed" } : {}),
    });
  }
  return result.result;
}

export async function mutate(
  action?: any,
  payload?: any,
  { reliable = false, receiptId = null, recoveryData = null, recoveryDraft = null, timing = null }: any = {},
): Promise<any> {
  if (payload?.threadId && threadActionReadOnly(action, payload.threadId))
    throw Object.assign(new Error("此会话仅供查看，不能提交操作。"), { code: 403, notSubmitted: true });
  const queueAction: any = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(action);
  const trackedOperation: any =
    queueAction || ["deleteThread", "createSideThread", "closeSideThread", "forkThread", "stopBackgroundTask", "withdrawScheduledMessage"].includes(action);
  const version: any = readMainSessionState().selectionVersion;
  const createOriginOwner: any = action === "create" ? captureReceiptOwner(payload) : null;
  const deviceId: any = session?.device.id,
    generation: any = getRecoveryGeneration();
  const operationScope: any = privateInputScope(session);
  const currentAuthorization = () => generation === getRecoveryGeneration() && deviceId === session?.device.id && operationScope === privateInputScope(session);
  const id: any = receiptId || randomId();
  const timingNow = () => timing?.now?.() ?? globalThis.performance?.now?.() ?? Date.now();
  timing?.setContext?.({ requestId: id });
  const goalAction: any = goalComposerAction(action, payload);
  if (reliable) {
    await persistReliableMutationRecord({
      id,
      action,
      payload,
      queueAction,
      goalAction,
      deviceId,
      generation,
      operationScope,
      recoveryData,
      recoveryDraft,
      timing,
      timingNow,
    });
  }
  const own = () => (reliable && currentAuthorization() ? receiptById(id) : null);
  const ownsPending = () => !!own();
  let result: any;
  const posting: any = own();
  if (posting) postingReceipts.add(posting);
  const requestStartedAt: any = timingNow();
  try {
    result = await api(`/api/action/${action}`, payload, id);
  } catch (error: any) {
    await handleMutateRequestError(error, {
      id,
      action,
      payload,
      reliable,
      goalAction,
      trackedOperation,
      currentAuthorization,
      own,
      ownsPending,
    });
  } finally {
    timing?.markStage?.("requestMs", timingNow() - requestStartedAt);
    if (posting) postingReceipts.delete(posting);
  }
  if (!currentAuthorization()) throw Object.assign(new Error("设备授权已更换，已忽略旧回执。"), { staleAuthorization: true });
  return settleMutatePostResponse(result, {
    id,
    action,
    payload,
    version,
    createOriginOwner,
    goalAction,
    trackedOperation,
    own,
    ownsPending,
  });
}
const postingReceipts = new WeakSet<any>();
// 失败回执统一收口：先标记失败反馈，按需恢复失败草稿，并在 await 后以严格引用恒等 own() === record 守卫清除 pending；
// 恢复失败时弹回执提示并预约 5 秒后重试，返回草稿是否已完成恢复。
export async function settleFailedPendingReceipt(record?: any, { own, action, payload, feedbackResult, errorCode = null }: any = {}): Promise<any> {
  if (!record) return false;
  markReceiptFeedback(record, "failed", feedbackResult);
  try {
    if (!retainsInlineAgyOnboardingEdit(action, payload, errorCode)) {
      await recoverFailedInput(record);
    }
    if (own?.() === record) finishPendingRecord(record);
    return true;
  } catch (restoreError: any) {
    receiptNotice(record, restoreError.message, true);
    retryReceipt(record, 5000, resolvePending);
    return false;
  }
}
function markReceiptFeedback(record?: any, state?: any, result?: any): any {
  if (!record || receiptById(record.id) !== record || (record.receiptState === state && !record.receiptMissing)) return;
  if (record.receiptState === "failed" && state !== "failed") return;
  // 只记同一请求的实际查询/派发结果。保持对象身份，以免打断正在按此记录只读核对的任务。
  record.receiptState = state;
  if (state === "failed") record.result = result;
  delete record.receiptMissing;
  try {
    savePending(record);
  } catch {
    receiptNotice(record, "未能更新本地回执状态，原请求仍保留，请保持页面打开。", true);
  }
}
export async function resolvePending(current: any = pending, nativeEvidence: any = false): Promise<any> {
  if (!current || !session) return;
  if (!nativeEvidence && checkingReceipts.has(current)) return checkingReceipts.get(current);
  const check: any = checkOriginalReceipt(current);
  checkingReceipts.set(current, check);
  try {
    await check;
  } finally {
    if (checkingReceipts.get(current) === check) checkingReceipts.delete(current);
  }
}
const checkingReceipts = new WeakMap<any, any>();
interface ReceiptCheckContext {
  readonly current: any;
  readonly deviceId: any;
  readonly queueAction: boolean;
  readonly operationScope: any;
  readonly generation: any;
  readonly paneQueueReadMeta: Map<any, any>;
  readonly queueReadVersion: any;
  readonly notice: (message: any, error?: any) => any;
  readonly onRefreshError: (error: any) => void;
  readonly stillCurrent: () => boolean;
  readonly retry: (delay: any) => any;
}

function capturePaneQueueReadMeta(targetThreadId: any): Map<any, any> {
  const paneQueueReadMeta = new Map<any, any>();
  if (!targetThreadId) return paneQueueReadMeta;
  for (const pane of getSubscribedConversationPanes(targetThreadId, { includeMain: true })) {
    if (pane?.state) {
      paneQueueReadMeta.set(pane, {
        version: pane.state.queueVersion ?? 0,
        token: pane.state.bindingToken || "",
      });
    }
  }
  return paneQueueReadMeta;
}

async function resolvePendingOrUnknownSendReceipt(
  ctx: ReceiptCheckContext,
  initialReceipt: any,
): Promise<{ readonly handled: boolean; readonly receipt: any }> {
  const { current, stillCurrent, retry, notice } = ctx;
  let receipt = initialReceipt;
  if (!((current.action === "send" || current.action === "editMessage") && ["pending", "unknown"].includes(receipt.state))) {
    return { handled: false, receipt };
  }
  const confirmed: any = await confirmPendingSend(current, receipt.result);
  if (!stillCurrent()) return { handled: true, receipt };
  if (confirmed) {
    receipt = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    return { handled: false, receipt };
  }
  if (receipt.state === "unknown") {
    // 服务端已按原生证据结案为“没有送达”：与明确失败同样处理，恢复输入并解除锁定，不重发。
    const abandoned: any = await sendNotDelivered(current).catch(() => false);
    if (!stillCurrent()) return { handled: true, receipt };
    if (abandoned) {
      receipt = {
        state: "failed",
        result: { ok: false, notSent: true, code: "not-delivered", message: "消息没有送达，内容已保留，可以恢复后重新发送。" },
      };
      return { handled: false, receipt };
    }
    markReceiptFeedback(current, "unknown");
    if (typeof (receipt.result?.clientUserMessageId ?? current.payload?.clientUserMessageId) === "string") retry(5000);
    else notice("回执缺少客户端消息标识，无法自动核对。请在会话中确认后再解除锁定。", true);
    updateComposer();
    return { handled: true, receipt };
  }
  return { handled: false, receipt };
}

async function handleUnknownReceiptState(ctx: ReceiptCheckContext): Promise<void> {
  const { current, queueAction, stillCurrent, retry, notice } = ctx;
  markReceiptFeedback(current, "unknown");
  if (queuedEditActions.has(current.action)) {
    if (session.capabilities?.queueEditRecovery === true) {
      const state: any = await checkQueuedMessageEdit(current.payload.threadId, current.payload.editId);
      if (stillCurrent() && state?.operationPending) retry(2000);
    } else notice("队列编辑结果尚未确认，请更新远程服务后核对；不会重复保存或恢复消息。", true);
  } else if (queueAction || current.action === "withdrawScheduledMessage" || (current.action === "create" && typeof current.agySending === "boolean")) {
    retry(5000);
  }
  updateComposer();
}

async function handleFailedReceiptRecovery(
  ctx: ReceiptCheckContext,
  receipt: any,
): Promise<{ readonly aborted: boolean; readonly editFailedAfterRevert: boolean; readonly handledAgyOnboardingInline: boolean }> {
  const { current, notice, retry } = ctx;
  let editFailedAfterRevert = false;
  let handledAgyOnboardingInline = false;
  if (receipt.state !== "failed") {
    return { aborted: false, editFailedAfterRevert, handledAgyOnboardingInline };
  }
  markReceiptFeedback(current, "failed", receipt.result);
  if (current.action === "editMessage") {
    const revertRecorded: any = noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
    if (
      revertRecorded ||
      (editingMessage?.threadId === current.payload?.threadId && editingMessage.reverted === true) ||
      /历史已回退/.test(String(receipt.result?.message || ""))
    ) {
      current._editRevertedBeforeFail = true;
    }
    editFailedAfterRevert = current._editRevertedBeforeFail === true;
    if (!editFailedAfterRevert && retainsInlineAgyOnboardingEdit(current.action, current.payload, receipt.result?.errorCode)) {
      // 断线转入待核对回执后确认因首次 CLI 引导失败且原行内编辑器仍在：
      // 先保留原编辑框且不写入冗余失败恢复横幅，待下方 `savePending(null, current)` 清除 `pending` 后
      // 再调用 `applyAgyOnboardingFailure` 当场挂载引导区并解锁编辑器。
      handledAgyOnboardingInline = true;
    } else if (editingMessage?.threadId === current.payload?.threadId) {
      cancelMessageEdit({ focus: false });
    }
  }
  if (!handledAgyOnboardingInline) {
    try {
      await recoverFailedInput(current);
    } catch (error: any) {
      notice(error.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
      retry(5000);
      updateComposer();
      return { aborted: true, editFailedAfterRevert, handledAgyOnboardingInline };
    }
  }
  return { aborted: false, editFailedAfterRevert, handledAgyOnboardingInline };
}

async function settleQueueActionReceipt(ctx: ReceiptCheckContext, receipt: any): Promise<void> {
  const { current, paneQueueReadMeta, onRefreshError, notice } = ctx;
  const id: any = current.payload.threadId;
  if (receipt.state === "completed") {
    if (current.action === "steerQueued") confirmQueuedSteerDisplay(id, current.payload.messageId, receipt.result);
    if (current.action === "removeQueued" && current.payload?.returnDraft === true) {
      applyWithdrawnQueuedMessageDraft(
        id,
        { ...receipt.result, messageId: current.payload.messageId },
        {
          fallbackDraft: current.draft || null,
          interactive: false,
        },
      );
    }
    await dispatchReceiptEvent(id, {
      kind: "queue_completed",
      action: current.action,
      payload: current.payload,
      result: receipt.result,
      paneQueueReadMeta,
      submitSelectionToken: current.selectionToken || null,
      submitBindingTokens: current.paneBindingTokens || null,
      confirmSendDisplay: confirmSendDisplay,
      onRefreshError,
    });
  } else {
    notice(receipt.result?.message || "队列操作未完成，请核对原消息", true);
    // 暂停/恢复回执核对明确失败（如 409 项已升级为系统暂停或已离队）时同步刷新队列，避免滞留过期手动暂停按钮。
    await dispatchReceiptEvent(id, {
      kind: "queue_failed",
      action: current.action,
      payload: current.payload,
      result: receipt.result,
      paneQueueReadMeta,
      onRefreshError,
    });
  }
  updateComposer();
}

function settleReorderOrQueuedEditReceipt(ctx: ReceiptCheckContext, receipt: any): boolean {
  const { current, queueReadVersion, notice } = ctx;
  if (current.action === "reorderQueued") {
    if (receipt.state === "completed") {
      applyQueueReorderResult(
        current.payload.threadId,
        receipt.result,
        current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
      );
    } else {
      const subscribed: any = getSubscribedConversationPanes(current.payload.threadId, { includeMain: true });
      if (subscribed.length) {
        for (const targetPane of subscribed)
          void reloadQueue(targetPane).catch((error: any) => {
            if (error?.name !== "AbortError") notice(error.message, true);
          });
      } else if (readMainSessionState().selectedId === current.payload.threadId) {
        void reloadQueue().catch((error: any) => {
          if (error?.name !== "AbortError") notice(error.message, true);
        });
      }
      notice(receipt.result?.message || "队列排序未完成，请重新核对顺序", true);
    }
    updateComposer();
    return true;
  }
  if (queuedEditActions.has(current.action)) {
    if (receipt.state === "completed") {
      completeQueuedEditAction(
        current.action,
        current.payload,
        receipt.result,
        current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
      );
      // 结果已反映在队列或编辑器里，自动恢复不额外发“回执已确认”通知。
    } else {
      if (current.action === "beginQueuedEdit") {
        // 严格按 editId 精确匹配；若目标编辑已不在栈中绝不回退误杀同会话另一条正在编辑的消息。
        const target: any = queuedEditById(current.payload.threadId, current.payload.editId);
        if (target) finishQueuedMessageEdit(target);
      }
      notice(receipt.result?.message || "队列编辑操作未完成，草稿已保留", true);
    }
    updateComposer();
    return true;
  }
  return false;
}

async function settleSendOrCreateReceipt(
  ctx: ReceiptCheckContext,
  receipt: any,
  state: { readonly editFailedAfterRevert: boolean; readonly handledAgyOnboardingInline: boolean },
): Promise<void> {
  const { current, operationScope, queueReadVersion, notice } = ctx;
  const { editFailedAfterRevert, handledAgyOnboardingInline } = state;
  const queued: any =
    receipt.state === "completed" &&
    current.action === "send" &&
    applyQueuedSendResult(
      current.payload.threadId,
      receipt.result,
      current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
      current.payload,
    );
  let editHandoff: any = null;
  if (receipt.state === "completed") {
    if (["send", "editMessage", "steerQueued", "setGoal", "retryTurn"].includes(current.action)) {
      clearSettledUnread(current.payload?.threadId, operationScope);
    }
    if (current.action === "editMessage") {
      // 用户要求（2026-12-03）：回执核对确认编辑送达后同样执行原位原子接替，不走 selectThread(force: true) 清屏。
      editHandoff = applyAcceptedMessageEdit({
        threadId: current.payload.threadId,
        turnId: current.payload.turnId,
        messageId: current.payload.messageId,
        prompt: current.payload.prompt,
        quotes: current.payload.quotes ?? current.draft?.quotes ?? null,
        clientUserMessageId: current.payload.clientUserMessageId ?? current.confirmationClientUserMessageId,
        result: receipt.result,
      });
    } else {
      // 按当前视图归属（receiptInView）判定是否清空主面板输入框与新建自动跳转，
      // 使发送中切去其他会话再切回原会话/原新建页等待慢回执结案时，仍能正确清空已发草稿并自动进入新会话。
      const ownsCurrentView: any = receiptInView(current);
      clearSubmittedDraft(current.payload, ownsCurrentView);
    }
  } else if (!handledAgyOnboardingInline) {
    notice(receipt.result?.message || "上一条消息未发送", true);
  }
  const createdThreadId: any = receipt.result?.threadId || receipt.result?.conversationId || null;
  // 在途查询回执期间若用户切走又切回原新建页，bindingEpoch/selectionVersion 已自增；
  // 只要 receiptInView(current) 确认当前仍处于原新建目标，即应照常自动切入已创建会话，避免清完草稿后滞留空白新建页。
  const stillOnCreatedOrigin: any = receiptInView(current);
  if (current.action === "create" && createdThreadId && readMainSessionState().creating && stillOnCreatedOrigin) {
    // 慢回执新建完成切入会话时同样衔接“同步中…”，并支持实时回复/执行到达后提前释放。
    const finishSync: any = (() => {
      const syncSubmission: any = {
        payload: { threadId: createdThreadId },
        phase: "syncing",
        threadId: createdThreadId,
        turnId: receipt.result?.turnId || null,
        clientUserMessageId: current.payload?.clientUserMessageId || null,
        sendDisplay: null,
        release: null,
      };
      const finish: any = beginReceiptActivity(syncSubmission.payload, "send", syncSubmission);
      syncSubmission.release = finish;
      return finish;
    })();
    try {
      await selectCreatedThread(createdThreadId);
    } finally {
      finishSync?.();
      if (readMainSessionState().selectedId === createdThreadId) {
        scheduleMessages();
      }
    }
  } else if (current.payload?.threadId) {
    await dispatchReceiptEvent(current.payload.threadId, {
      kind: "send_settled",
      action: current.action,
      completed: receipt.state === "completed",
      queued,
      payload: current.payload,
      result: receipt.result,
      editHandoff,
      editFailedAfterRevert,
      confirmSendDisplay: confirmSendDisplay,
    });
  }
  updateComposer();
}

async function handleSteerQueued404Confirmation(ctx: ReceiptCheckContext): Promise<boolean> {
  const { current, paneQueueReadMeta, stillCurrent } = ctx;
  // 旧引导可能根本未派发；不能凭 404 判断成功，只在原生历史确认已接收且队列已移除后结束等待。
  // 仅 steerQueued 可按原生历史确认引导落地，pauseQueued/resumeQueued/removeQueued 不得误判为引导成功。
  if (!(current.action === "steerQueued" && (claudeThreadId(current.payload.threadId) || antigravityThreadId(current.payload.threadId)))) {
    return false;
  }
  const queue: any = await api("/api/read/queue", { threadId: current.payload.threadId }).catch(() => null);
  if (!stillCurrent()) return true;
  if (
    queue?.threadId === current.payload.threadId &&
    Array.isArray(queue.queuedMessages) &&
    !queue.queuedMessages.some((message: any) => message.id === current.payload.messageId)
  ) {
    const history: any = await api("/api/read/history", { threadId: current.payload.threadId }).catch(() => null);
    if (!stillCurrent()) return true;
    const received: any =
      history?.threadId === current.payload.threadId &&
      Array.isArray(history.data) &&
      history.data.some((turn: any) =>
        turn.items?.some((item: any) => item.type === "userMessage" && item.clientId === current.payload.messageId && !item.remotePendingInput),
      );
    if (received) {
      finishPendingRecord(current);
      confirmQueuedSteerDisplay(current.payload.threadId, current.payload.messageId, {
        ok: true,
        threadId: current.payload.threadId,
        messageId: current.payload.messageId,
      });
      if (pendingSteer?.threadId === current.payload.threadId && pendingSteer.messageId === current.payload.messageId) setPendingSteer(null);
      await dispatchReceiptEvent(current.payload.threadId, {
        kind: "steer_404_confirmed",
        action: current.action,
        payload: current.payload,
        result: queue,
        paneQueueReadMeta,
        submitSelectionToken: current.selectionToken || null,
        submitBindingTokens: current.paneBindingTokens || null,
      });
      updateComposer();
      return true;
    }
  }
  return false;
}

async function handleSendOrEdit404Confirmation(ctx: ReceiptCheckContext): Promise<boolean> {
  const { current, operationScope, queueReadVersion, stillCurrent, retry, notice } = ctx;
  const isEdit = current.action === "editMessage";
  const closeInlineEditForRecovery = () => {
    if (isEdit && editingMessage?.threadId === current.payload?.threadId) cancelMessageEdit({ focus: false });
  };
  const confirmed: any = await confirmPendingSend(current).catch(() => null);
  if (confirmed?.ok === false && stillCurrent()) {
    if (isEdit) {
      const revertRecorded: any = noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
      if (
        revertRecorded ||
        (editingMessage?.threadId === current.payload?.threadId && editingMessage.reverted === true) ||
        /历史已回退/.test(String(confirmed.message || ""))
      ) {
        current._editRevertedBeforeFail = true;
      }
    }
    const revertedBeforeFail: any = isEdit && current._editRevertedBeforeFail === true;
    closeInlineEditForRecovery();
    try {
      await recoverFailedInput(current);
    } catch (failure: any) {
      notice(failure.message, true);
      retry(5000);
      return true;
    }
    if (!stillCurrent()) return true;
    finishPendingRecord(current);
    notice(confirmed.message, true);
    if (revertedBeforeFail && readMainSessionState().selectedId === current.payload?.threadId) {
      await selectThread(readMainSessionState().selectedId, { closeSidebar: false, force: true });
    }
  } else if (confirmed && stillCurrent()) {
    finishPendingRecord(current);
    clearSettledUnread(current.payload?.threadId, operationScope);
    if (isEdit) {
      const editHandoff: any = applyAcceptedMessageEdit({
        threadId: current.payload.threadId,
        turnId: current.payload.turnId,
        messageId: current.payload.messageId,
        prompt: current.payload.prompt,
        quotes: current.payload.quotes ?? current.draft?.quotes ?? null,
        clientUserMessageId: current.payload.clientUserMessageId ?? current.confirmationClientUserMessageId,
        result: confirmed,
      });
      if (!editHandoff) {
        clearSentMessageDisplays(current.payload.threadId, { retire: true });
        if (editingMessage?.threadId === current.payload.threadId) cancelMessageEdit({ focus: false });
      }
      updateComposer();
      if (readMainSessionState().selectedId === current.payload.threadId) {
        if (!editHandoff || editHandoff.needsFullSelect) {
          await selectThread(readMainSessionState().selectedId, { closeSidebar: false, force: true });
        } else {
          await reloadThread();
        }
      }
    } else {
      applyQueuedSendResult(
        current.payload.threadId,
        confirmed,
        current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
        current.payload,
      );
      clearSubmittedDraft(current.payload, receiptInView(current));
      updateComposer();
      await dispatchReceiptEvent(current.payload?.threadId, {
        kind: "send_404_confirmed",
        action: current.action,
        deliveryState: confirmed.deliveryState,
        payload: current.payload,
        confirmed,
        confirmSendDisplay: confirmSendDisplay,
      });
    }
  } else if (stillCurrent()) {
    // 回执已丢失时同样只认服务端按原生证据的结案；否则继续只读核对。
    if ((await sendNotDelivered(current).catch(() => false)) && stillCurrent()) {
      if (isEdit) noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
      closeInlineEditForRecovery();
      try {
        await recoverFailedInput(current);
      } catch (failure: any) {
        notice(failure.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
        retry(5000);
        updateComposer();
        return true;
      }
      if (!stillCurrent()) return true;
      finishPendingRecord(current);
      notice("消息没有送达，内容已保留，可以恢复后重新发送。", true);
    } else retry(5000);
  }
  return false;
}

async function handleCheckOriginalReceiptError(ctx: ReceiptCheckContext, error: any): Promise<void> {
  const { current, queueAction, stillCurrent, retry, notice } = ctx;
  if (!stillCurrent()) return;
  // 建立写请求和只读恢复可能并行。POST 尚未返回时，读不到回执不能凭空制造“送达未知”。
  if (postingReceipts.has(current)) {
    retry(2000);
    return;
  }
  if (!current.receiptMissing) markReceiptFeedback(current, "unknown");
  if (current.agySending) {
    current.agySending = false;
    updateComposer();
  }
  if (error.code === 404) {
    if (goalComposerAction(current.action, current.payload)) {
      updateGoalComposerPending({ ...current, receiptState: "unknown" });
      notice("未找到原目标回执。草稿和原请求标识已保留，请在本机核对；不会自动重复设置或重发首条。", true);
      updateComposer();
      return;
    }
    if (queueAction) {
      if (await handleSteerQueued404Confirmation(ctx)) return;
      // 未确认的原请求继续保留为页面内提示，避免每次恢复连接都弹同一条红色错误。
      if (!current.receiptMissing) savePending({ ...current, receiptMissing: true });
      updateComposer();
      return;
    }
    if (current.action === "withdrawScheduledMessage") {
      // 定时消息撤回回执 404 无法证明原撤回是否已完成，标记 receiptMissing 以开放横幅“已人工确认”解锁入口。
      if (!current.receiptMissing) savePending({ ...current, receiptMissing: true });
      updateComposer();
      return;
    }
    if (queuedEditActions.has(current.action) && session.capabilities?.queueEditRecovery === true) {
      await checkQueuedMessageEdit(current.payload.threadId, current.payload.editId);
    } else if (["send", "editMessage"].includes(current.action) && current.payload?.clientUserMessageId) {
      if (await handleSendOrEdit404Confirmation(ctx)) return;
    } else notice("未找到上一条消息的回执。不会自动重发；请先检查会话。", true);
    updateComposer();
  } else {
    if (pending === current) updateComposer();
    retry(5000);
  }
}

async function checkOriginalReceipt(current?: any): Promise<any> {
  const notice = (message: any, error: any = false) => receiptNotice(current, message, error);
  if ((current.operationScope || current.recoveryScope) && (current.operationScope || current.recoveryScope) !== privateInputScope(session)) return;
  if (current.recoveryUnavailable) {
    try {
      await restorePrivateInputs(session);
    } catch (error: any) {
      notice(recoveryStorageMessage(error), true);
      return;
    }
    const restored: any = receiptById(current.id);
    if (!restored || restored === current || restored.recoveryUnavailable) {
      notice("本地恢复记录仍不可读取，原请求标识已保留，请先核对本机会话。", true);
      return;
    }
    return resolvePending(restored);
  }
  const deviceId: any = session.device.id;
  const queueAction = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(current.action);
  const operationScope: any = privateInputScope(session),
    generation: any = getRecoveryGeneration();
  const paneQueueReadMeta = capturePaneQueueReadMeta(current.payload?.threadId || null);
  const queueReadVersion: any = readMainSessionState().queueVersion;
  const onRefreshError = (error: any) => {
    if (
      deviceId === session?.device.id &&
      generation === getRecoveryGeneration() &&
      operationScope === privateInputScope(session) &&
      error?.name !== "AbortError"
    )
      notice(error.message, true);
  };
  if (current.invalid || (current.deviceId && current.deviceId !== deviceId)) {
    notice("回执记录损坏或属于旧设备授权。请先检查原生会话，再人工解除锁定；不会自动重发。", true);
    updateComposer();
    return;
  }
  const stillCurrent = () =>
    receiptById(current.id) === current &&
    session?.device.id === deviceId &&
    generation === getRecoveryGeneration() &&
    operationScope === privateInputScope(session);
  if (!stillCurrent()) return;
  const retry = (delay: any) => retryReceipt(current, delay, resolvePending);
  const ctx: ReceiptCheckContext = {
    current,
    deviceId,
    queueAction,
    operationScope,
    generation,
    paneQueueReadMeta,
    queueReadVersion,
    notice,
    onRefreshError,
    stillCurrent,
    retry,
  };
  try {
    // 已有明确失败结果时，只重试本地输入恢复。存储/读取失败不能把失败重新解释为“送达未知”。
    let receipt: any = current.receiptState === "failed" ? { state: "failed", result: current.result } : await api(`/api/receipts/${current.id}`);
    if (!stillCurrent()) return;
    receipt = { ...receipt, state: receiptResultState(receipt) };
    if (typeof current.agySending === "boolean") current.agySending = receipt.state === "pending";
    if (goalComposerAction(current.action, current.payload)) {
      const outcome: any = await applyGoalComposerReceipt(current, receipt, { allowSelection: true });
      if (outcome === "pending" && receiptById(current.id)) retry(2000);
      return;
    }
    const sendProbe = await resolvePendingOrUnknownSendReceipt(ctx, receipt);
    if (sendProbe.handled) return;
    receipt = sendProbe.receipt;
    if (receipt.state === "pending") {
      markReceiptFeedback(current, "pending");
      retry(2000);
      if (pending === current) updateComposer();
      return;
    }
    if (receipt.state === "unknown") {
      await handleUnknownReceiptState(ctx);
      return;
    }
    const failureState = await handleFailedReceiptRecovery(ctx, receipt);
    if (failureState.aborted || !stillCurrent()) return;
    if (queueAction && receipt.state === "completed") {
      const sameThread = receipt.result?.threadId === current.payload.threadId;
      const sameMessage = receipt.result?.messageId === current.payload.messageId;
      // 兼容升级前已落盘的无 messageId 非引导回执：仅在会话一致且包含合法队列快照时放行；
      // 新版三端后端均已返回 messageId，存在时必须严格匹配，steerQueued 始终严格校验 messageId。
      const legacySnapshotCompatible: any =
        current.action !== "steerQueued" && receipt.result?.messageId === undefined && Array.isArray(receipt.result?.queuedMessages);
      if (!sameThread || (!sameMessage && !legacySnapshotCompatible)) {
        markReceiptFeedback(current, "unknown");
        notice("队列操作回执的会话或消息不匹配，原请求标识已保留，请继续核对原回执。", true);
        updateComposer();
        return;
      }
    }
    if (current.action === "forkThread") {
      if (receipt.state === "completed" && !resolveValidForkResult(receipt.result, current.payload.threadId)) {
        markReceiptFeedback(current, "unknown");
        notice("分支回执身份不匹配，原请求已保留，不会重复创建", true);
        updateComposer();
        return;
      }
      finishPendingRecord(current);
      if (receipt.state === "completed") await openForkResult(current, receipt.result);
      else notice(receipt.result?.message || "分支未创建", true);
      updateComposer();
      return;
    }
    if (current.action === "withdrawScheduledMessage") {
      if (receipt.state === "completed") await applyScheduledMessageWithdrawal(current, receipt.result, { interactive: false });
      if (!stillCurrent()) return;
      finishPendingRecord(current);
      if (receipt.state === "failed") notice(receipt.result?.message || "定时消息未撤回", true);
      void reloadScheduledMessages(current.payload.threadId);
      updateComposer();
      return;
    }
    finishPendingRecord(current);
    if (failureState.handledAgyOnboardingInline) {
      applyAgyOnboardingFailure(current.payload.threadId, receipt.result);
    }
    if (queueAction) {
      await settleQueueActionReceipt(ctx, receipt);
      return;
    }
    if (settleReorderOrQueuedEditReceipt(ctx, receipt)) return;
    await settleSendOrCreateReceipt(ctx, receipt, failureState);
  } catch (error: any) {
    await handleCheckOriginalReceiptError(ctx, error);
  }
}
