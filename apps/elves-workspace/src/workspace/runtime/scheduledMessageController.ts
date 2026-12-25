// 聊天定时消息（scheduled_messages）前台读取、事件同步、取消与撤回编辑控制器（纯 TypeScript，零 React UI 依赖）：
// 按 6072e9be6 恢复（Wave 2：LP-0353 / LP-0101 / LP-0102 / LP-0145 / LP-0517 / LP-0566 / LP-0850 / LP-0851 / LP-0866 C5-0030）：
// - 严禁与已删除的主导航独立定时任务（scheduled_tasks）混淆，本模块仅处理聊天会话级定时发送（/api/read/scheduledMessage* 与 /api/action/*ScheduledMessage）；
// - 遵循旧版 features/composer/scheduled-message.js 权威状态机：离线/隐藏/离页/无能力跳过、同 scope 并发合流与 onlyIfNeeded 去重、
//   仅当前前台真实读取错误提示一次、退后台/断线退役读取保留列表、取消被拒显式提示原因、撤回编辑先读核验再原子撤回并保留前置空格。

import { recoveryStorageMessage } from "../../../../../assets/harness/recovery-store.js";
import { recoveryStore as defaultRecoveryStore } from "../../protocol/core/stores";
import type { ScheduledMessageItem } from "../conversation/composerAutocompleteModel";
import { queuedMessageInputDraft } from "../conversation/composerFileMentions";
import { type RawDesktopLocalInput, buildStagedImageUrl } from "../conversation/localInputsBridge";
import { type ReceiptEnvelope, classifyOperationErrorState, createIdempotencyKey, normalizeReceiptEnvelopeState, toApiError } from "./authController";

export interface ScheduledMessageSummary {
  readonly count: number;
  readonly nextSendAtMs: number | null;
}

export interface ScheduledMessageControllerSnapshot {
  readonly threadId: string | null;
  readonly scopeKey: string;
  readonly items: readonly ScheduledMessageItem[];
  readonly cancellingIds: readonly string[];
  readonly withdrawingId: string | null;
}

export interface ScheduledWithdrawalDraftResult {
  readonly text: string;
  readonly skills: readonly Record<string, unknown>[];
  readonly fileMentions: readonly Record<string, unknown>[];
  readonly inlineQuotes: readonly Record<string, unknown>[];
  readonly attachments: readonly Record<string, unknown>[];
  readonly quotes: readonly Record<string, unknown>[];
  readonly goalMode: false;
  readonly scheduledAtMs: number;
  readonly compactMode?: boolean;
  readonly scheduledMessage: {
    readonly withdrawalId: string;
    readonly model: string;
    readonly reasoningEffort: string;
    readonly permissionMode?: string;
  };
}

export interface ScheduledWithdrawalRecoveryStoreLike {
  readonly activate: (scope: string, options?: { readonly replace?: boolean }) => Promise<unknown>;
  readonly put: (scope: string, records: ReadonlyArray<{ readonly kind: string; readonly id: string; readonly value: unknown }>) => Promise<unknown>;
  readonly remove: (scope: string, kind: string, id: string) => Promise<unknown>;
}

export interface ScheduledMessageControllerDeps {
  readonly callJson: <T>(
    path: string,
    body?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly idempotencyKey?: string; readonly resourcePriority?: "foreground" | "background" },
  ) => Promise<T>;
  readonly randomId?: () => string;
  readonly now?: () => number;
  readonly isConnected: () => boolean;
  readonly isHidden: () => boolean;
  readonly isPageLeaving: () => boolean;
  readonly isSupported: () => boolean;
  readonly isWithdrawalSupported: () => boolean;
  readonly isEditingSupported?: () => boolean;
  readonly isReadOnly: (threadId?: string | null) => boolean;
  readonly isBusyOrLocked?: (threadId?: string | null) => boolean;
  readonly isEditingMessageOrQueue?: (threadId?: string | null) => boolean;
  readonly getSelectedThreadId: () => string | null;
  readonly getScopeKey: () => string;
  readonly getAuthScope?: () => string;
  readonly getDeviceId?: () => string;
  readonly getSelectionToken?: () => string | null | undefined;
  readonly getAuthConnectionKey?: () => string;
  readonly isSideThreadActive?: (threadId: string) => boolean;
  readonly getThreadRevision?: (threadId: string) => number;
  readonly recoveryStore?: ScheduledWithdrawalRecoveryStoreLike | null;
  readonly onAuthorizationChanged?: () => void;
  readonly onRegisterPendingWithdrawal?: (record: Readonly<Record<string, unknown>>) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onSummaryUpdated?: (threadId: string, summary: ScheduledMessageSummary | null, revision: number) => void;
}

type RawScheduledMessageRow = Readonly<Record<string, unknown>>;

function normalizeScheduledStatus(raw: unknown): ScheduledMessageItem["status"] {
  if (raw === "running" || raw === "error" || raw === "unknown" || raw === "pending") return raw;
  return "pending";
}

export function normalizeScheduledMessageRow(raw: unknown): ScheduledMessageItem | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as RawScheduledMessageRow;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  const rawTime = typeof row.sendAtMs === "number" ? row.sendAtMs : typeof row.scheduledAtMs === "number" ? row.scheduledAtMs : NaN;
  if (!id || !Number.isFinite(rawTime) || rawTime <= 0) return null;
  const quoteCount = typeof row.quoteCount === "number" && Number.isFinite(row.quoteCount) && row.quoteCount > 0 ? Math.floor(row.quoteCount) : 0;
  return {
    id,
    threadId: typeof row.threadId === "string" ? row.threadId : undefined,
    prompt: typeof row.prompt === "string" ? row.prompt : "",
    ...(row.compact === true ? { compact: true } : {}),
    scheduledAtMs: rawTime,
    sendAtMs: rawTime,
    status: normalizeScheduledStatus(row.status),
    canEdit: row.canEdit === true,
    canCancel: row.canCancel !== false,
    editDisabledReason: typeof row.editDisabledReason === "string" ? row.editDisabledReason : undefined,
    errorMessage: typeof row.lastError === "string" ? row.lastError : typeof row.errorMessage === "string" ? row.errorMessage : undefined,
    quoteCount,
    updatedAtMs: typeof row.updatedAtMs === "number" && Number.isFinite(row.updatedAtMs) ? row.updatedAtMs : undefined,
  };
}

export function normalizeScheduledSummary(raw: unknown): ScheduledMessageSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Readonly<Record<string, unknown>>;
  const count = Number(rec.count);
  if (!Number.isFinite(count) || count <= 0) return null;
  const nextSendAtMs = typeof rec.nextSendAtMs === "number" && Number.isFinite(rec.nextSendAtMs) ? rec.nextSendAtMs : null;
  return { count, nextSendAtMs };
}

export function isValidScheduledWithdrawalResult(payload: { readonly threadId: string; readonly messageId: string }, result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const rec = result as Readonly<Record<string, unknown>>;
  const draft = rec.draft as Readonly<Record<string, unknown>> | undefined;
  return (
    rec.ok === true &&
    rec.threadId === payload.threadId &&
    rec.messageId === payload.messageId &&
    typeof draft?.prompt === "string" &&
    draft.threadId === payload.threadId &&
    typeof rec.sendAtMs === "number" &&
    Number.isSafeInteger(rec.sendAtMs) &&
    rec.sendAtMs > 0
  );
}

/** 按 6072e9be6 恢复（LP-0145 / LP-0850）：将服务端撤回的定时消息载荷归一化为统一编辑框草稿，首部补 1 空格避免正文紧贴定时芯片。 */
export function buildScheduledWithdrawalDraft(
  result: { readonly sendAtMs: number; readonly draft: Readonly<Record<string, unknown>> },
  withdrawalId: string,
): ScheduledWithdrawalDraftResult {
  const source = result.draft;
  const rawComposerDraft = source.composerDraft && typeof source.composerDraft === "object" ? (source.composerDraft as Record<string, unknown>) : null;
  const hasTopFileMentions = Array.isArray(source.fileMentions) && source.fileMentions.length > 0;
  const hasTopInlineQuotes = Array.isArray(source.inlineQuotes) && source.inlineQuotes.length > 0;
  const fromComposerDraft =
    rawComposerDraft && !hasTopFileMentions && !hasTopInlineQuotes
      ? queuedMessageInputDraft({
          text: typeof source.prompt === "string" ? source.prompt : "",
          prompt: typeof source.prompt === "string" ? source.prompt : "",
          context: {
            prompt: typeof source.prompt === "string" ? source.prompt : "",
            skills: Array.isArray(source.skills) ? source.skills : [],
            quotes: Array.isArray(source.quotes) ? source.quotes : [],
            composerDraft: rawComposerDraft,
          },
        })
      : null;
  const rawPrompt =
    fromComposerDraft && typeof fromComposerDraft.text === "string" ? fromComposerDraft.text : typeof source.prompt === "string" ? source.prompt : "";
  const rawSkills =
    fromComposerDraft && fromComposerDraft.skills.length > 0
      ? (fromComposerDraft.skills as Record<string, unknown>[])
      : Array.isArray(source.skills)
        ? (source.skills as Record<string, unknown>[])
        : [];
  const rawMentions = hasTopFileMentions
    ? (source.fileMentions as Record<string, unknown>[])
    : fromComposerDraft
      ? (fromComposerDraft.fileMentions as Record<string, unknown>[])
      : Array.isArray(source.fileMentions)
        ? (source.fileMentions as Record<string, unknown>[])
        : [];
  const rawInlineQuotes = hasTopInlineQuotes
    ? (source.inlineQuotes as Record<string, unknown>[])
    : fromComposerDraft
      ? (fromComposerDraft.inlineQuotes as Record<string, unknown>[])
      : Array.isArray(source.inlineQuotes)
        ? (source.inlineQuotes as Record<string, unknown>[])
        : [];
  const hasLeadingTokenAtZero =
    rawSkills.some(item => Number(item._offset || 0) === 0) ||
    rawMentions.some(item => Number(item._offset || 0) === 0) ||
    rawInlineQuotes.some(item => Number(item._offset || 0) === 0);
  const shift = rawPrompt.startsWith(" ") && !hasLeadingTokenAtZero ? 0 : 1;
  const shiftList = (list: readonly Record<string, unknown>[]) =>
    list.map(item => (typeof item._offset === "number" ? { ...item, _offset: item._offset + shift } : { ...item }));
  const images = Array.isArray(source.images)
    ? (source.images as Record<string, unknown>[]).map(img => {
        const kind = img.staged ? "staged-image" : "inline";
        const legacyDesktop = img.legacyDesktop === true;
        // 与排队取回保持一致：定时撤回返回的暂存图缺 previewUrl 时通过 buildStagedImageUrl 补齐原图地址，支持立即放大查看。
        const previewUrl =
          (typeof img.previewUrl === "string" && img.previewUrl.trim()) ||
          (typeof img.url === "string" && img.url.trim()) ||
          (img.staged ? buildStagedImageUrl({ staged: img.staged as RawDesktopLocalInput["staged"], legacyDesktop }) : null) ||
          (typeof img.dataUrl === "string" && img.dataUrl.trim()) ||
          undefined;
        return { ...img, kind, ...(previewUrl ? { previewUrl } : {}), ...(legacyDesktop ? { legacyDesktop: true } : {}) };
      })
    : [];
  const files = Array.isArray(source.files) ? (source.files as Record<string, unknown>[]).map(file => ({ ...file })) : [];
  const quotes =
    fromComposerDraft && fromComposerDraft.quotes.length > 0
      ? fromComposerDraft.quotes.map(entry => ({ ...entry }))
      : Array.isArray(source.quotes)
        ? (source.quotes as Record<string, unknown>[]).map(entry => ({ ...entry }))
        : [];
  const permissionMode = typeof source.permissionMode === "string" && source.permissionMode.trim() ? source.permissionMode.trim() : undefined;
  const compactMode = source.compact === true || rawComposerDraft?.compact === true;
  return {
    text: shift ? ` ${rawPrompt}` : rawPrompt,
    skills: shiftList(rawSkills),
    fileMentions: shiftList(rawMentions),
    inlineQuotes: shiftList(rawInlineQuotes),
    attachments: [...images, ...files],
    quotes,
    goalMode: false,
    scheduledAtMs: result.sendAtMs,
    ...(compactMode ? { compactMode: true } : {}),
    scheduledMessage: {
      withdrawalId,
      model: typeof source.model === "string" ? source.model : "",
      reasoningEffort: typeof source.reasoningEffort === "string" ? source.reasoningEffort : "",
      ...(permissionMode ? { permissionMode } : {}),
    },
  };
}

interface InFlightRead {
  readonly scopeKey: string;
  readonly controller: AbortController;
  again: boolean;
  promise: Promise<readonly ScheduledMessageItem[]>;
}

interface SideScheduledEntry {
  readonly authKey: string;
  readonly items: readonly ScheduledMessageItem[];
  readonly readDone: boolean;
}

interface ScheduledWithdrawalOptions {
  readonly currentDraftEmpty?: boolean;
  readonly withdrawalId?: string;
  readonly allowNonSelectedThread?: boolean;
  readonly validateBeforeWithdraw?: (previewDraft: ScheduledWithdrawalDraftResult) => string;
  /** 撤回确认完成后、清理 recoveryStore 备份前调用，确保草稿先安全接手落盘后再移除持久化保护。 */
  readonly onDraftReady?: (nextDraft: ScheduledWithdrawalDraftResult) => void | Promise<unknown>;
}

interface ScheduledWithdrawalOutcome {
  readonly ok: boolean;
  readonly draft?: ScheduledWithdrawalDraftResult;
  readonly reason?: string;
  readonly replacedCurrent?: boolean;
}

const SCHEDULED_WITHDRAWAL_AUTH_CHANGED_NOTICE = "授权已在其他页面更换，正在同步最新连接状态，请稍后重试";

function resolveScheduledRecoveryStore(deps: ScheduledMessageControllerDeps): ScheduledWithdrawalRecoveryStoreLike | null {
  if (deps.recoveryStore !== undefined) return deps.recoveryStore;
  if (typeof globalThis.indexedDB !== "undefined") return defaultRecoveryStore as unknown as ScheduledWithdrawalRecoveryStoreLike;
  return null;
}

async function cleanupScheduledWithdrawalRecovery(store: ScheduledWithdrawalRecoveryStoreLike | null, scope: string, withdrawalId: string): Promise<void> {
  if (!store || !scope || !withdrawalId) return;
  await Promise.allSettled([Promise.resolve(store.remove(scope, "active", withdrawalId)), Promise.resolve(store.remove(scope, "pending", withdrawalId))]);
}

// 用户要求（AC-R2-05）：撤回会物理删除服务端定时任务，发起 /api/action/withdrawScheduledMessage 前必须先将完整原输入
// 写入 IndexedDB recoveryStore(pending+active)；落盘失败绝不降级无备份裸发请求，跨页换授权时同步触发重连自愈。
async function persistScheduledWithdrawalRecovery(params: {
  readonly deps: ScheduledMessageControllerDeps;
  readonly store: ScheduledWithdrawalRecoveryStoreLike | null;
  readonly withdrawalId: string;
  readonly threadId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly previewDraft: ScheduledWithdrawalDraftResult;
  readonly original: Readonly<Record<string, unknown>>;
  readonly isTargetScopeUnchanged: () => boolean;
}): Promise<
  { readonly ok: true; readonly scope: string; readonly record: Readonly<Record<string, unknown>> | null } | { readonly ok: false; readonly reason: string }
> {
  const { deps, store, withdrawalId, threadId, payload, previewDraft, original, isTargetScopeUnchanged } = params;
  if (!store) return { ok: true, scope: "", record: null };
  const currentScope = deps.getAuthScope?.().trim() || "";
  if (!currentScope) {
    const reason = "草稿和回执保存失败，操作未提交。设备授权状态未就绪，请稍后重试。";
    deps.onNotice?.(reason, true);
    return { ok: false, reason };
  }
  const selectionToken = deps.getSelectionToken?.();
  const persistRecord: Readonly<Record<string, unknown>> = {
    id: withdrawalId,
    action: "withdrawScheduledMessage",
    threadId,
    payload,
    deviceId: deps.getDeviceId?.() ?? "",
    ...(typeof selectionToken === "string" && selectionToken ? { selectionToken } : {}),
    operationScope: currentScope,
    recoveryScope: currentScope,
    recoveryRef: withdrawalId,
    draft: previewDraft,
    scheduledMessageData: original,
    time: deps.now ? deps.now() : Date.now(),
  };
  try {
    await store.activate(currentScope, { replace: false });
    if (!isTargetScopeUnchanged() || !deps.isConnected() || deps.isReadOnly(threadId)) {
      return { ok: false, reason: "会话状态已变化，已放弃撤回" };
    }
    await store.put(currentScope, [
      { kind: "pending", id: withdrawalId, value: persistRecord },
      { kind: "active", id: withdrawalId, value: { id: withdrawalId } },
    ]);
  } catch (error) {
    if ((error as { readonly name?: string } | null | undefined)?.name === "RecoveryAuthorizationError") {
      deps.onAuthorizationChanged?.();
      deps.onNotice?.(SCHEDULED_WITHDRAWAL_AUTH_CHANGED_NOTICE, true);
      return { ok: false, reason: SCHEDULED_WITHDRAWAL_AUTH_CHANGED_NOTICE };
    }
    const reason = recoveryStorageMessage(error, true);
    deps.onNotice?.(reason, true);
    return { ok: false, reason };
  }
  if (!isTargetScopeUnchanged() || !deps.isConnected() || deps.isReadOnly(threadId)) {
    await cleanupScheduledWithdrawalRecovery(store, currentScope, withdrawalId);
    return { ok: false, reason: "会话状态已变化，已放弃撤回" };
  }
  return { ok: true, scope: currentScope, record: persistRecord };
}

async function fetchScheduledMessagesForThread(
  deps: ScheduledMessageControllerDeps,
  threadId: string,
  signal: AbortSignal,
): Promise<readonly ScheduledMessageItem[]> {
  const res = await deps.callJson<{
    readonly messages?: readonly unknown[];
    readonly revision?: number;
    readonly summary?: unknown;
  }>("/api/read/scheduledMessages", { threadId }, { signal, resourcePriority: "foreground" });
  const nextItems = (Array.isArray(res?.messages) ? res.messages : []).map(normalizeScheduledMessageRow).filter((x): x is ScheduledMessageItem => x !== null);
  const revision = typeof res?.revision === "number" && Number.isSafeInteger(res.revision) ? res.revision : null;
  const prevRev = deps.getThreadRevision?.(threadId) ?? -1;
  if (revision !== null && revision >= prevRev) {
    deps.onSummaryUpdated?.(threadId, normalizeScheduledSummary(res?.summary), revision);
  }
  return nextItems;
}

function createSideScheduledStore(params: {
  readonly deps: ScheduledMessageControllerDeps;
  readonly readAuthKey: () => string;
  readonly isDisposed: () => boolean;
  readonly emit: () => void;
}) {
  const { deps, readAuthKey, isDisposed, emit } = params;
  const itemsByThread = new Map<string, SideScheduledEntry>();
  const inFlightReads = new Map<string, InFlightRead>();

  const retire = (targetThreadId?: string): void => {
    if (targetThreadId) {
      const prev = inFlightReads.get(targetThreadId);
      inFlightReads.delete(targetThreadId);
      const entry = itemsByThread.get(targetThreadId);
      if (entry) itemsByThread.set(targetThreadId, { ...entry, readDone: false });
      prev?.controller.abort();
      return;
    }
    for (const [, req] of inFlightReads) req.controller.abort();
    inFlightReads.clear();
    for (const [tid, entry] of itemsByThread) itemsByThread.set(tid, { ...entry, readDone: false });
  };

  const reload = async (threadId: string, options: { readonly onlyIfNeeded?: boolean } = {}): Promise<readonly ScheduledMessageItem[]> => {
    const authKey = readAuthKey();
    const scopeKey = `side:${authKey}:${threadId}`;
    const existingEntry = itemsByThread.get(threadId);
    if (deps.isHidden() || deps.isPageLeaving() || !deps.isConnected() || !deps.isSupported()) {
      return existingEntry && (!authKey || existingEntry.authKey === authKey) ? existingEntry.items : [];
    }
    const existingReq = inFlightReads.get(threadId);
    if (existingReq && existingReq.scopeKey === scopeKey) {
      if (!options.onlyIfNeeded) existingReq.again = true;
      return existingReq.promise;
    }
    if (options.onlyIfNeeded && existingEntry && existingEntry.readDone && existingEntry.authKey === authKey) {
      return existingEntry.items;
    }
    retire(threadId);
    const controller = new AbortController();
    const request: InFlightRead = { scopeKey, controller, again: false, promise: Promise.resolve([]) };
    inFlightReads.set(threadId, request);
    const isCurrent = () => !isDisposed() && inFlightReads.get(threadId) === request && !deps.isHidden() && !deps.isPageLeaving() && authKey === readAuthKey();
    request.promise = (async () => {
      try {
        do {
          request.again = false;
          try {
            const nextItems = await fetchScheduledMessagesForThread(deps, threadId, controller.signal);
            if (!isCurrent()) return itemsByThread.get(threadId)?.items ?? [];
            if (request.again) continue;
            itemsByThread.set(threadId, { authKey, items: nextItems, readDone: true });
            emit();
          } catch {
            if (!isCurrent()) return itemsByThread.get(threadId)?.items ?? [];
            // 用户要求：侧边会话定时消息后台读取失败时静默保留已有列表，不弹强提示，待后续按需静默更新。
          }
        } while (request.again);
      } finally {
        if (inFlightReads.get(threadId) === request) inFlightReads.delete(threadId);
      }
      const latest = itemsByThread.get(threadId);
      return latest && latest.authKey === authKey ? latest.items : [];
    })();
    return request.promise;
  };

  return {
    has: (threadId: string) => itemsByThread.has(threadId),
    get: (threadId: string) => {
      const entry = itemsByThread.get(threadId);
      if (!entry) return null;
      const authKey = readAuthKey();
      return entry.authKey && authKey && entry.authKey !== authKey ? [] : entry.items;
    },
    retire,
    reload,
    removeItem: (threadId: string, messageId: string) => {
      const sideEntry = itemsByThread.get(threadId);
      if (!sideEntry) return;
      retire(threadId);
      itemsByThread.set(threadId, { ...sideEntry, items: sideEntry.items.filter(entry => entry.id !== messageId) });
      emit();
    },
    clear: () => itemsByThread.clear(),
  };
}

async function runScheduledWithdrawal(params: {
  readonly deps: ScheduledMessageControllerDeps;
  readonly message: ScheduledMessageItem;
  readonly options: ScheduledWithdrawalOptions;
  readonly threadId: string;
  readonly isSideTarget: boolean;
  readonly isTargetScopeUnchanged: () => boolean;
  readonly onConfirmedRemoved: () => void;
  readonly onFinish: () => void;
  readonly onReload: () => void;
}): Promise<ScheduledWithdrawalOutcome> {
  const { deps, message, options, threadId, isTargetScopeUnchanged, onConfirmedRemoved, onFinish, onReload } = params;
  const payload = {
    threadId,
    messageId: message.id,
    ...(typeof message.updatedAtMs === "number" ? { expectedUpdatedAtMs: message.updatedAtMs } : {}),
  };
  const recoveryStore = resolveScheduledRecoveryStore(deps);
  let persistedScope = "";
  let persistedId = "";
  let persistedRecord: Readonly<Record<string, unknown>> | null = null;
  try {
    // 用户要求撤回到统一编辑框：先读取并校验完整数据，再强制落盘 recoveryStore 后原子撤回；不再打开独立内容编辑弹窗。（LP-0145 / LP-0850 / AC-R2-05）
    const original = await deps.callJson<{
      readonly ok?: boolean;
      readonly threadId?: string;
      readonly messageId?: string;
      readonly sendAtMs?: number;
      readonly draft?: Record<string, unknown>;
    }>("/api/read/scheduledMessage", payload);
    if (!isTargetScopeUnchanged() || !deps.isConnected() || deps.isReadOnly(threadId)) {
      return { ok: false, reason: "会话状态已变化，已放弃撤回" };
    }
    if (!isValidScheduledWithdrawalResult(payload, original)) {
      throw new Error("定时消息原数据不完整，尚未撤回");
    }
    const withdrawalId = options.withdrawalId || createIdempotencyKey(deps.randomId ? { randomId: deps.randomId } : undefined);
    const previewDraft = buildScheduledWithdrawalDraft(
      { sendAtMs: original.sendAtMs as number, draft: original.draft as Readonly<Record<string, unknown>> },
      withdrawalId,
    );
    if (typeof options.validateBeforeWithdraw === "function") {
      const mergeBlocked = options.validateBeforeWithdraw(previewDraft);
      if (mergeBlocked) {
        deps.onNotice?.(mergeBlocked, true);
        return { ok: false, reason: mergeBlocked };
      }
    }
    const persisted = await persistScheduledWithdrawalRecovery({
      deps,
      store: recoveryStore,
      withdrawalId,
      threadId,
      payload,
      previewDraft,
      original,
      isTargetScopeUnchanged,
    });
    if (!persisted.ok) {
      return { ok: false, reason: persisted.reason };
    }
    persistedScope = persisted.scope;
    persistedId = persisted.record ? withdrawalId : "";
    persistedRecord = persisted.record;

    const receipt = await deps.callJson<
      ReceiptEnvelope<{
        readonly ok?: boolean;
        readonly threadId?: string;
        readonly messageId?: string;
        readonly sendAtMs?: number;
        readonly draft?: Record<string, unknown>;
        readonly message?: string;
      }>
    >("/api/action/withdrawScheduledMessage", payload, { idempotencyKey: withdrawalId });
    const state = normalizeReceiptEnvelopeState(receipt);
    if (state !== "completed" || !receipt.result || !isValidScheduledWithdrawalResult(payload, receipt.result)) {
      const msg =
        typeof receipt?.result?.message === "string" && receipt.result.message.trim()
          ? receipt.result.message.trim()
          : state === "failed"
            ? "定时消息撤回失败"
            : "定时消息撤回结果待确认，请核对回执";
      if (state === "failed") {
        await cleanupScheduledWithdrawalRecovery(recoveryStore, persistedScope, persistedId);
      } else if (persistedRecord) {
        deps.onRegisterPendingWithdrawal?.(persistedRecord);
      }
      deps.onNotice?.(msg, true);
      return { ok: false, reason: msg };
    }
    onConfirmedRemoved();
    const nextDraft = buildScheduledWithdrawalDraft(
      { sendAtMs: receipt.result.sendAtMs as number, draft: receipt.result.draft as Readonly<Record<string, unknown>> },
      withdrawalId,
    );
    if (typeof options.onDraftReady === "function") {
      try {
        await options.onDraftReady(nextDraft);
      } catch (applyError) {
        if (persistedRecord) deps.onRegisterPendingWithdrawal?.(persistedRecord);
        const msg = applyError instanceof Error && applyError.message ? applyError.message : "撤回草稿写入失败，原内容已安全备份，请核对回执";
        deps.onNotice?.(msg, true);
        return { ok: false, reason: msg };
      }
    }
    await cleanupScheduledWithdrawalRecovery(recoveryStore, persistedScope, persistedId);
    return { ok: true, draft: nextDraft, replacedCurrent: options.currentDraftEmpty !== false };
  } catch (rawError) {
    const err = toApiError(rawError, "定时消息撤回失败");
    if (persistedRecord) {
      const definiteFailed =
        (rawError as { readonly notSubmitted?: boolean } | null | undefined)?.notSubmitted === true ||
        classifyOperationErrorState(rawError) === "failed" ||
        classifyOperationErrorState(err) === "failed";
      if (definiteFailed) {
        await cleanupScheduledWithdrawalRecovery(recoveryStore, persistedScope, persistedId);
      } else {
        // 撤回请求网络超时/5xx 结果未知时绝不清理 recoveryStore，交由未决回执对账恢复，避免原定时内容丢失。
        deps.onRegisterPendingWithdrawal?.(persistedRecord);
      }
    }
    deps.onNotice?.(err.message, true);
    return { ok: false, reason: err.message };
  } finally {
    onFinish();
    if (isTargetScopeUnchanged()) onReload();
  }
}

export function createScheduledMessageController(deps: ScheduledMessageControllerDeps) {
  let loadedThreadId: string | null = null;
  let loadedScopeKey = "";
  let readScopeKey: string | null = null;
  let items: readonly ScheduledMessageItem[] = [];
  let inFlightRead: InFlightRead | null = null;
  let disposed = false;
  const cancellingIds = new Set<string>();
  let withdrawingId: string | null = null;
  const listeners = new Set<() => void>();

  let cachedSnapshot: ScheduledMessageControllerSnapshot = Object.freeze({
    threadId: null,
    scopeKey: "",
    items: [],
    cancellingIds: [],
    withdrawingId: null,
  });

  const readAuthKey = (): string => deps.getAuthConnectionKey?.() ?? "";
  const emit = () => {
    cachedSnapshot = Object.freeze({
      threadId: loadedThreadId,
      scopeKey: loadedScopeKey,
      items,
      cancellingIds: [...cancellingIds],
      withdrawingId,
    });
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {}
    }
  };
  const sideStore = createSideScheduledStore({ deps, readAuthKey, isDisposed: () => disposed, emit });

  const isAllowedTargetThread = (threadId: string | null | undefined, allowNonSelected = false): boolean => {
    if (!threadId) return false;
    if (threadId === deps.getSelectedThreadId()) return true;
    return allowNonSelected || sideStore.has(threadId) || deps.isSideThreadActive?.(threadId) === true;
  };

  const getEditBlockReason = (message: ScheduledMessageItem | null | undefined, options?: { readonly allowNonSelectedThread?: boolean }): string => {
    const canWithdraw = deps.isWithdrawalSupported() || deps.isEditingSupported?.() === true;
    if (!canWithdraw) return "当前服务版本不支持编辑定时消息";
    const targetThreadId = message?.threadId ?? deps.getSelectedThreadId();
    if (!deps.isConnected() || deps.isReadOnly(targetThreadId)) return "当前会话不可编辑";
    if (!message || (message.threadId && !isAllowedTargetThread(message.threadId, options?.allowNonSelectedThread === true))) {
      return "定时消息已被删除或已发送";
    }
    if (message.canEdit !== true) return message.editDisabledReason || "定时消息已进入发送流程，无法编辑";
    if (deps.isBusyOrLocked?.(targetThreadId) === true) return "请等待当前操作完成后再取回";
    if (deps.isEditingMessageOrQueue?.(targetThreadId) === true) return "请先完成当前消息编辑";
    return "";
  };

  const abortMainRead = (): void => {
    const prev = inFlightRead;
    inFlightRead = null;
    readScopeKey = null;
    prev?.controller.abort();
  };

  const retireScheduledMessageRead = (): void => {
    // 按 6072e9be6 恢复（LP-0353）：退后台或断线仅取消在途列表读取，保留已显示列表与所有写回执。
    abortMainRead();
    sideStore.retire();
  };

  const clearForEmptyThread = (): void => {
    abortMainRead();
    if (items.length > 0 || loadedThreadId !== null) {
      items = [];
      loadedThreadId = null;
      loadedScopeKey = "";
      emit();
    }
  };

  const reloadScheduledMessages = async (
    threadId: string | null = deps.getSelectedThreadId(),
    options: { readonly onlyIfNeeded?: boolean; readonly allowNonSelectedThread?: boolean } = {},
  ): Promise<readonly ScheduledMessageItem[]> => {
    if (disposed) return items;
    if (!threadId) {
      clearForEmptyThread();
      return [];
    }
    if (threadId !== deps.getSelectedThreadId()) {
      return isAllowedTargetThread(threadId, options.allowNonSelectedThread === true)
        ? sideStore.reload(threadId, options)
        : loadedThreadId === threadId
          ? items
          : [];
    }
    if (deps.isHidden() || deps.isPageLeaving() || !deps.isConnected() || !deps.isSupported()) {
      return loadedThreadId === threadId ? items : [];
    }
    const scopeKey = deps.getScopeKey();
    if (inFlightRead && inFlightRead.scopeKey === scopeKey) {
      if (!options.onlyIfNeeded) inFlightRead.again = true;
      return inFlightRead.promise;
    }
    if (options.onlyIfNeeded && readScopeKey === scopeKey) {
      return loadedThreadId === threadId && loadedScopeKey === scopeKey ? items : [];
    }
    abortMainRead();
    const controller = new AbortController();
    const request: InFlightRead = { scopeKey, controller, again: false, promise: Promise.resolve([]) };
    readScopeKey = scopeKey;
    inFlightRead = request;
    const isCurrent = () => !disposed && inFlightRead === request && !deps.isHidden() && !deps.isPageLeaving() && scopeKey === deps.getScopeKey();
    request.promise = (async () => {
      try {
        do {
          request.again = false;
          try {
            const nextItems = await fetchScheduledMessagesForThread(deps, threadId, controller.signal);
            if (!isCurrent()) return items;
            if (request.again) continue;
            items = nextItems;
            loadedThreadId = threadId;
            loadedScopeKey = scopeKey;
            emit();
          } catch {
            if (!isCurrent()) return items;
            // 用户要求：定时消息列表后台读取失败时静默保留已有列表，不弹强提示，待连接恢复或变更后静默更新。
          }
        } while (request.again);
      } finally {
        if (inFlightRead === request) inFlightRead = null;
      }
      return loadedThreadId === threadId && loadedScopeKey === scopeKey ? items : [];
    })();
    return request.promise;
  };

  const cancelScheduledMessage = async (
    message: Pick<ScheduledMessageItem, "id" | "threadId">,
  ): Promise<{ readonly ok: boolean; readonly message?: string }> => {
    const threadId = (message.threadId || deps.getSelectedThreadId() || "").trim();
    if (!message?.id || !threadId || !deps.isConnected() || deps.isReadOnly(threadId) || cancellingIds.has(message.id)) {
      return { ok: false };
    }
    cancellingIds.add(message.id);
    emit();
    const isSideTarget = threadId !== deps.getSelectedThreadId();
    try {
      const key = createIdempotencyKey(deps.randomId ? { randomId: deps.randomId } : undefined);
      const receipt = await deps.callJson<ReceiptEnvelope<{ readonly ok?: boolean; readonly message?: string }>>(
        "/api/action/cancelScheduledMessage",
        { threadId, messageId: message.id },
        { idempotencyKey: key },
      );
      const state = normalizeReceiptEnvelopeState(receipt);
      // 按 6072e9be6 恢复（LP-0101 / LP-0102）：服务端拒绝（如已在发送中）以 failed 回执返回，绝不能静默当作取消成功。
      if (state === "failed") {
        const reason = typeof receipt?.result?.message === "string" && receipt.result.message.trim() ? receipt.result.message.trim() : "定时消息取消失败";
        deps.onNotice?.(reason, true);
        await reloadScheduledMessages(threadId, { allowNonSelectedThread: isSideTarget });
        return { ok: false, message: reason };
      }
      await reloadScheduledMessages(threadId, { allowNonSelectedThread: isSideTarget });
      return { ok: true };
    } catch (rawError) {
      const err = toApiError(rawError, "定时消息取消失败");
      deps.onNotice?.(err.message, true);
      return { ok: false, message: err.message };
    } finally {
      cancellingIds.delete(message.id);
      emit();
    }
  };

  const withdrawScheduledMessageForEdit = async (
    message: ScheduledMessageItem,
    options: ScheduledWithdrawalOptions = {},
  ): Promise<ScheduledWithdrawalOutcome> => {
    const blocked = getEditBlockReason(message, { allowNonSelectedThread: options.allowNonSelectedThread });
    if (blocked) {
      deps.onNotice?.(blocked, true);
      return { ok: false, reason: blocked };
    }
    const threadId = (message.threadId || deps.getSelectedThreadId() || "").trim();
    const isSideTarget = threadId !== deps.getSelectedThreadId();
    const scopeAtStart = deps.getScopeKey();
    const authAtStart = readAuthKey();
    withdrawingId = message.id;
    emit();
    return runScheduledWithdrawal({
      deps,
      message,
      options,
      threadId,
      isSideTarget,
      isTargetScopeUnchanged: () => (isSideTarget ? authAtStart === readAuthKey() : scopeAtStart === deps.getScopeKey()),
      onConfirmedRemoved: () => {
        if (loadedThreadId === threadId) {
          abortMainRead();
          items = items.filter(entry => entry.id !== message.id);
          emit();
        }
        sideStore.removeItem(threadId, message.id);
      },
      onFinish: () => {
        withdrawingId = null;
        emit();
      },
      onReload: () => {
        void reloadScheduledMessages(threadId, { allowNonSelectedThread: isSideTarget });
      },
    });
  };

  const resetForAuthChange = (): void => {
    retireScheduledMessageRead();
    sideStore.clear();
    items = [];
    loadedThreadId = null;
    loadedScopeKey = "";
    cancellingIds.clear();
    withdrawingId = null;
    emit();
  };

  const getItemsForThread = (threadId: string | null): readonly ScheduledMessageItem[] => {
    if (!threadId) return [];
    if (loadedThreadId === threadId) {
      const currentScope = deps.getScopeKey();
      return loadedScopeKey && currentScope && loadedScopeKey !== currentScope ? [] : items;
    }
    return sideStore.get(threadId) ?? [];
  };

  return {
    getSnapshot: (): ScheduledMessageControllerSnapshot => cachedSnapshot,
    getItemsForThread,
    getEditBlockReason,
    reloadScheduledMessages,
    retireScheduledMessageRead,
    cancelScheduledMessage,
    withdrawScheduledMessageForEdit,
    resetForAuthChange,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: (): void => {
      disposed = true;
      retireScheduledMessageRead();
      sideStore.clear();
      listeners.clear();
    },
  };
}

export type ScheduledMessageController = ReturnType<typeof createScheduledMessageController>;
