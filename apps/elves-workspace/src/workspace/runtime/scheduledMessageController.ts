// 聊天定时消息（scheduled_messages）前台读取、事件同步、取消与撤回编辑控制器（纯 TypeScript，零 React UI 依赖）：
// 按 6072e9be6 恢复（Wave 2：LP-0353 / LP-0101 / LP-0102 / LP-0145 / LP-0517 / LP-0566 / LP-0850 / LP-0851 / LP-0866 C5-0030）：
// - 严禁与已删除的主导航独立定时任务（scheduled_tasks）混淆，本模块仅处理聊天会话级定时发送（/api/read/scheduledMessage* 与 /api/action/*ScheduledMessage）；
// - 遵循旧版 features/composer/scheduled-message.js 权威状态机：离线/隐藏/离页/无能力跳过、同 scope 并发合流与 onlyIfNeeded 去重、
//   仅当前前台真实读取错误提示一次、退后台/断线退役读取保留列表、取消被拒显式提示原因、撤回编辑先读核验再原子撤回并保留前置空格。

import type { ScheduledMessageItem } from "../conversation/composerAutocompleteModel";
import { queuedMessageInputDraft } from "../conversation/composerFileMentions";
import { type RawDesktopLocalInput, buildStagedImageUrl } from "../conversation/localInputsBridge";
import { type ReceiptEnvelope, createIdempotencyKey, normalizeReceiptEnvelopeState, toApiError } from "./authController";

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
  readonly scheduledMessage: {
    readonly withdrawalId: string;
    readonly model: string;
    readonly reasoningEffort: string;
    readonly permissionMode?: string;
  };
}

export interface ScheduledMessageControllerDeps {
  readonly callJson: <T>(
    path: string,
    body?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly idempotencyKey?: string; readonly resourcePriority?: "foreground" | "background" },
  ) => Promise<T>;
  readonly randomId?: () => string;
  readonly isConnected: () => boolean;
  readonly isHidden: () => boolean;
  readonly isPageLeaving: () => boolean;
  readonly isSupported: () => boolean;
  readonly isWithdrawalSupported: () => boolean;
  readonly isEditingSupported?: () => boolean;
  readonly isReadOnly: (threadId?: string | null) => boolean;
  readonly isBusyOrLocked?: () => boolean;
  readonly isEditingMessageOrQueue?: () => boolean;
  readonly getSelectedThreadId: () => string | null;
  readonly getScopeKey: () => string;
  readonly getThreadRevision?: (threadId: string) => number;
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
  return {
    text: shift ? ` ${rawPrompt}` : rawPrompt,
    skills: shiftList(rawSkills),
    fileMentions: shiftList(rawMentions),
    inlineQuotes: shiftList(rawInlineQuotes),
    attachments: [...images, ...files],
    quotes,
    goalMode: false,
    scheduledAtMs: result.sendAtMs,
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

  const getEditBlockReason = (message: ScheduledMessageItem | null | undefined): string => {
    const canWithdraw = deps.isWithdrawalSupported() || deps.isEditingSupported?.() === true;
    if (!canWithdraw) return "当前服务版本不支持编辑定时消息";
    if (!deps.isConnected() || deps.isReadOnly(message?.threadId ?? deps.getSelectedThreadId())) return "当前会话不可编辑";
    if (!message || (message.threadId && message.threadId !== deps.getSelectedThreadId())) return "定时消息已被删除或已发送";
    if (message.canEdit !== true) return message.editDisabledReason || "定时消息已进入发送流程，无法编辑";
    if (deps.isBusyOrLocked?.() === true) return "请等待当前操作完成后再取回";
    if (deps.isEditingMessageOrQueue?.() === true) return "请先完成当前消息编辑";
    return "";
  };

  const retireScheduledMessageRead = (): void => {
    // 按 6072e9be6 恢复（LP-0353）：退后台或断线仅取消在途列表读取，保留已显示列表与所有写回执。
    const prev = inFlightRead;
    inFlightRead = null;
    readScopeKey = null;
    prev?.controller.abort();
  };

  const clearForEmptyThread = (): void => {
    retireScheduledMessageRead();
    if (items.length > 0 || loadedThreadId !== null) {
      items = [];
      loadedThreadId = null;
      loadedScopeKey = "";
      emit();
    }
  };

  const reloadScheduledMessages = async (
    threadId: string | null = deps.getSelectedThreadId(),
    options: { readonly onlyIfNeeded?: boolean } = {},
  ): Promise<readonly ScheduledMessageItem[]> => {
    if (disposed) return items;
    if (!threadId) {
      clearForEmptyThread();
      return [];
    }
    if (deps.isHidden() || deps.isPageLeaving() || !deps.isConnected() || threadId !== deps.getSelectedThreadId() || !deps.isSupported()) {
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
    retireScheduledMessageRead();
    const controller = new AbortController();
    const request: InFlightRead = {
      scopeKey,
      controller,
      again: false,
      promise: Promise.resolve([]),
    };
    readScopeKey = scopeKey;
    inFlightRead = request;
    const isCurrent = () => !disposed && inFlightRead === request && !deps.isHidden() && !deps.isPageLeaving() && scopeKey === deps.getScopeKey();

    request.promise = (async () => {
      try {
        do {
          request.again = false;
          try {
            const res = await deps.callJson<{
              readonly messages?: readonly unknown[];
              readonly revision?: number;
              readonly summary?: unknown;
            }>("/api/read/scheduledMessages", { threadId }, { signal: controller.signal, resourcePriority: "foreground" });
            if (!isCurrent()) return items;
            if (request.again) continue;
            items = (Array.isArray(res?.messages) ? res.messages : []).map(normalizeScheduledMessageRow).filter((x): x is ScheduledMessageItem => x !== null);
            loadedThreadId = threadId;
            loadedScopeKey = scopeKey;
            emit();
            const revision = typeof res?.revision === "number" && Number.isSafeInteger(res.revision) ? res.revision : null;
            const prevRev = deps.getThreadRevision?.(threadId) ?? -1;
            if (revision !== null && revision >= prevRev) {
              deps.onSummaryUpdated?.(threadId, normalizeScheduledSummary(res?.summary), revision);
            }
          } catch (rawError) {
            if (!isCurrent()) return items;
            if (!request.again) {
              const err = toApiError(rawError, "读取失败");
              deps.onNotice?.(`定时消息读取失败：${err.message}`, true);
            }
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
    if (!message?.id || !threadId || !deps.isConnected() || deps.isReadOnly(threadId)) {
      return { ok: false };
    }
    if (cancellingIds.has(message.id)) return { ok: false };
    cancellingIds.add(message.id);
    emit();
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
        await reloadScheduledMessages(threadId);
        return { ok: false, message: reason };
      }
      await reloadScheduledMessages(threadId);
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
    options: { readonly currentDraftEmpty?: boolean; readonly withdrawalId?: string } = {},
  ): Promise<{
    readonly ok: boolean;
    readonly draft?: ScheduledWithdrawalDraftResult;
    readonly reason?: string;
    readonly replacedCurrent?: boolean;
  }> => {
    const blocked = getEditBlockReason(message);
    if (blocked) {
      deps.onNotice?.(blocked, true);
      return { ok: false, reason: blocked };
    }
    const threadId = (message.threadId || deps.getSelectedThreadId() || "").trim();
    const scopeAtStart = deps.getScopeKey();
    const payload = {
      threadId,
      messageId: message.id,
      ...(typeof message.updatedAtMs === "number" ? { expectedUpdatedAtMs: message.updatedAtMs } : {}),
    };
    withdrawingId = message.id;
    emit();
    try {
      // 用户要求撤回到统一编辑框：先读取并校验完整数据，再原子撤回；不再打开独立内容编辑弹窗。（LP-0145 / LP-0850）
      const original = await deps.callJson<{
        readonly ok?: boolean;
        readonly threadId?: string;
        readonly messageId?: string;
        readonly sendAtMs?: number;
        readonly draft?: Record<string, unknown>;
      }>("/api/read/scheduledMessage", payload);
      if (scopeAtStart !== deps.getScopeKey() || !deps.isConnected() || deps.isReadOnly(threadId)) {
        return { ok: false, reason: "会话状态已变化，已放弃撤回" };
      }
      if (!isValidScheduledWithdrawalResult(payload, original)) {
        throw new Error("定时消息原数据不完整，尚未撤回");
      }
      const withdrawalId = options.withdrawalId || createIdempotencyKey(deps.randomId ? { randomId: deps.randomId } : undefined);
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
        deps.onNotice?.(msg, true);
        return { ok: false, reason: msg };
      }
      // 成功回执已确认原任务撤回，立即从当前列表移除等待项，防止迟到列表重现。
      if (loadedThreadId === threadId) {
        retireScheduledMessageRead();
        items = items.filter(entry => entry.id !== message.id);
        emit();
      }
      const nextDraft = buildScheduledWithdrawalDraft(
        {
          sendAtMs: receipt.result.sendAtMs as number,
          draft: receipt.result.draft as Readonly<Record<string, unknown>>,
        },
        withdrawalId,
      );
      return {
        ok: true,
        draft: nextDraft,
        replacedCurrent: options.currentDraftEmpty !== false,
      };
    } catch (rawError) {
      const err = toApiError(rawError, "定时消息撤回失败");
      deps.onNotice?.(err.message, true);
      return { ok: false, reason: err.message };
    } finally {
      withdrawingId = null;
      emit();
      if (scopeAtStart === deps.getScopeKey()) {
        void reloadScheduledMessages(threadId);
      }
    }
  };

  const resetForAuthChange = (): void => {
    retireScheduledMessageRead();
    items = [];
    loadedThreadId = null;
    loadedScopeKey = "";
    cancellingIds.clear();
    withdrawingId = null;
    emit();
  };

  const getItemsForThread = (threadId: string | null): readonly ScheduledMessageItem[] => {
    if (!threadId || loadedThreadId !== threadId) return [];
    const currentScope = deps.getScopeKey();
    if (loadedScopeKey && currentScope && loadedScopeKey !== currentScope) return [];
    return items;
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
      listeners.clear();
    },
  };
}

export type ScheduledMessageController = ReturnType<typeof createScheduledMessageController>;
