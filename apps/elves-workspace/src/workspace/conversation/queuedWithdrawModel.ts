// 排队消息取回：用户要求取回排队消息后直接作为当前端的普通草稿，不做编辑态限制也不跨端自动拉回，
// 后续在对应端发送时按普通发送流程直接发送或继续排队。（LP-0650 / LP-0651 / LP-0652 按 6072e9be6 恢复）
// 旧位置：assets/harness/features/queue/queued-edit.js:1-2,62-687

import { isLocalInput } from "../../../../../assets/harness/local-inputs.js";
import { compareInlineAtoms } from "../../protocol/composer/composer-rules";
import type { ComposerDraftPayload } from "../runtime/composerController";
import { queuedMessageInputDraft } from "./composerFileMentions";
import {
  type FallbackAttachmentEntry,
  type FallbackFetchResponseLike,
  type FallbackOrdinaryDraft,
  type FallbackOrdinaryDraftDeps,
  extractQueuedInputParts,
  fallbackOrdinaryDraftFromMessage,
  hydrateWithdrawnOrdinaryDraft,
} from "./queuedWithdrawHelpers";

export { fallbackOrdinaryDraftFromMessage, hydrateWithdrawnOrdinaryDraft };
export type { FallbackAttachmentEntry, FallbackFetchResponseLike, FallbackOrdinaryDraft, FallbackOrdinaryDraftDeps };

const MAX_ORDINARY_IMAGES = 8;
const MAX_ORDINARY_FILES = 16;
const MAX_QUOTES = 5;
const MAX_INLINE_QUOTES = 10;
const MAX_FILE_MENTIONS = 32;
const MAX_ORDINARY_SKILLS = 16;
const MAX_QUEUE_INSERT_BEFORE_IDS = 128;

export interface WithdrawQueuedGuardInput {
  readonly threadId?: string | null;
  readonly activeThreadId?: string | null;
  readonly message?: Readonly<Record<string, unknown>> | null;
  readonly readOnly?: boolean;
  readonly online?: boolean;
  readonly busy?: boolean;
  readonly stopping?: boolean;
  readonly hasActiveReceipt?: boolean;
  readonly threadQueuedBusy?: boolean;
  readonly attachmentsLoading?: boolean;
  readonly deletionLocked?: boolean;
  readonly instanceDisabled?: boolean;
  readonly inlineEditing?: boolean;
  readonly confirmedSendDisplay?: boolean;
}

export interface WithdrawQueuedMergeMeta {
  readonly imageCount: number;
  readonly fileCount: number;
  readonly quotes: readonly Readonly<Record<string, unknown>>[];
  readonly inlineQuoteCount: number;
  readonly fileMentionCount: number;
  readonly skillCount: number;
}

export interface MergeableOrdinaryDraftLike {
  readonly text?: string;
  readonly skills?: readonly Readonly<Record<string, unknown>>[];
  readonly fileMentions?: readonly Readonly<Record<string, unknown>>[];
  readonly inlineQuotes?: readonly Readonly<Record<string, unknown>>[];
  readonly quotes?: readonly Readonly<Record<string, unknown>>[];
  readonly attachments?: readonly Readonly<Record<string, unknown>>[];
  readonly goalMode?: boolean | string | null;
  readonly scheduledAtMs?: number | null;
  readonly scheduledMessage?: Readonly<Record<string, unknown>> | null;
  readonly queueInsertBeforeIds?: readonly string[] | null;
  readonly permissionMode?: string | null;
}

function isImageAttachmentEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const kind = (entry as { readonly kind?: unknown }).kind;
  return kind === "image" || kind === "inline" || kind === "staged-image" || kind === "remote";
}

function isFileAttachmentEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const kind = (entry as { readonly kind?: unknown }).kind;
  return isLocalInput(entry) || kind === "file" || kind === "folder" || kind === "video" || kind === "remote-file" || kind === "remote-folder";
}

function normalizeQueueInsertBeforeIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_QUEUE_INSERT_BEFORE_IDS) break;
  }
  return out.length > 0 ? out : null;
}

function inputDraftEmpty(draft: MergeableOrdinaryDraftLike | null | undefined): boolean {
  if (!draft) return true;
  if (typeof draft.text === "string" && draft.text.length > 0) return false;
  if (Array.isArray(draft.skills) && draft.skills.length > 0) return false;
  if (Array.isArray(draft.fileMentions) && draft.fileMentions.length > 0) return false;
  if (Array.isArray(draft.inlineQuotes) && draft.inlineQuotes.length > 0) return false;
  if (Array.isArray(draft.quotes) && draft.quotes.length > 0) return false;
  if (Array.isArray(draft.attachments) && draft.attachments.length > 0) return false;
  if (draft.goalMode) return false;
  if (Number.isSafeInteger(draft.scheduledAtMs) && (draft.scheduledAtMs as number) > 0) return false;
  return true;
}

function quoteIdentityKey(quote: unknown): string {
  if (!quote || typeof quote !== "object") return "";
  const q = quote as Record<string, unknown>;
  if (typeof q.id === "string" && q.id) return `id:${q.id}`;
  return JSON.stringify([q.kind || "", q.source || "", q.path || q.sourcePath || "", q.text || "", q.startLine ?? null, q.endLine ?? null]);
}

function mergeQuoteLists(
  baseQuotes: readonly Readonly<Record<string, unknown>>[] = [],
  incomingQuotes: readonly Readonly<Record<string, unknown>>[] = [],
): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const list of [baseQuotes, incomingQuotes]) {
    for (const quote of Array.isArray(list) ? list : []) {
      if (!quote || (quote as Record<string, unknown>).placement === "inline") continue;
      const key = quoteIdentityKey(quote);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      result.push({ ...quote });
    }
  }
  return result;
}

// 按 6072e9be6 恢复（LP-0651）：旧位置 assets/harness/features/queue/queued-edit.js:106-136
// 合并普通草稿与新取回排队项的位置锚点，按当前队列靠前顺序排列，确保重发入队回到最靠前的原位。
export function mergeQueueInsertBeforeIds(
  baseIds: readonly string[] | null | undefined,
  incomingIds: readonly string[] | null | undefined,
  opts: { readonly removedId?: string; readonly currentQueueIds?: readonly string[] | null } = {},
): string[] | null {
  const base = normalizeQueueInsertBeforeIds(baseIds) ?? [];
  const incoming = normalizeQueueInsertBeforeIds(incomingIds) ?? [];
  const removedId = opts.removedId ?? "";
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const id of [...base, ...incoming]) {
    if (!id || id === removedId || seen.has(id)) continue;
    seen.add(id);
    combined.push(id);
  }
  if (!combined.length) return null;
  if (Array.isArray(opts.currentQueueIds) && opts.currentQueueIds.length > 0) {
    const rank = new Map<string, number>();
    opts.currentQueueIds.forEach((id, idx) => {
      if (typeof id === "string" && id && !rank.has(id)) rank.set(id, idx);
    });
    const inQueue: string[] = [];
    const remaining: string[] = [];
    for (const id of combined) {
      if (rank.has(id)) inQueue.push(id);
      else remaining.push(id);
    }
    inQueue.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
    return normalizeQueueInsertBeforeIds([...inQueue, ...remaining]);
  }
  return normalizeQueueInsertBeforeIds(combined);
}

// 按 6072e9be6 恢复（LP-0651）：旧位置 assets/harness/features/queue/queued-edit.js:254-283
// 合并前检查普通草稿上限（图片、文件、引用、文件提及、Skill 与目标模式引用互斥），超限时先阻断、绝不删原队列项。
export function validateMergeBeforeWithdraw(base: MergeableOrdinaryDraftLike | null | undefined, incomingMeta: WithdrawQueuedMergeMeta): string {
  if (!base || inputDraftEmpty(base)) return "";
  const baseAtt = Array.isArray(base.attachments) ? base.attachments : [];
  const baseImages = baseAtt.filter(isImageAttachmentEntry).length;
  const baseFiles = baseAtt.filter(isFileAttachmentEntry).length;
  if (baseImages + incomingMeta.imageCount > MAX_ORDINARY_IMAGES) {
    return `当前草稿与待取回消息的图片总数超过 ${MAX_ORDINARY_IMAGES} 张上限，请先调整草稿后再取回`;
  }
  if (baseFiles + incomingMeta.fileCount > MAX_ORDINARY_FILES) {
    return `当前草稿与待取回消息的文件总数超过 ${MAX_ORDINARY_FILES} 个上限，请先调整草稿后再取回`;
  }
  const mergedQuotes = mergeQuoteLists(base.quotes || [], incomingMeta.quotes || []);
  if (mergedQuotes.length > MAX_QUOTES) {
    return `当前草稿与待取回消息的引用数量超过 ${MAX_QUOTES} 处上限，请先调整草稿后再取回`;
  }
  if ((base.inlineQuotes || []).length + incomingMeta.inlineQuoteCount > MAX_INLINE_QUOTES) {
    return `当前草稿与待取回消息的行内引用数量超过 ${MAX_INLINE_QUOTES} 处上限，请先调整草稿后再取回`;
  }
  if ((base.fileMentions || []).length + incomingMeta.fileMentionCount > MAX_FILE_MENTIONS) {
    return `当前草稿与待取回消息的文件提及数量超过 ${MAX_FILE_MENTIONS} 处上限，请先调整草稿后再取回`;
  }
  if ((base.skills || []).length + incomingMeta.skillCount > MAX_ORDINARY_SKILLS) {
    return `当前草稿与待取回消息的 Skill 数量超过 ${MAX_ORDINARY_SKILLS} 项上限，请先调整草稿后再取回`;
  }
  if (base.goalMode && (mergedQuotes.length > 0 || incomingMeta.inlineQuoteCount > 0)) {
    return "当前草稿已开启目标模式，不支持合并带引用的排队消息，请先关闭目标模式后再取回";
  }
  return "";
}

interface InlineAtomEntry {
  readonly item: Record<string, unknown>;
  readonly kindOrder: number;
  readonly index: number;
  readonly offset: number;
  readonly order: number | null;
}

function reindexedInlineGroups(
  groups: {
    readonly skills?: readonly Readonly<Record<string, unknown>>[];
    readonly fileMentions?: readonly Readonly<Record<string, unknown>>[];
    readonly inlineQuotes?: readonly Readonly<Record<string, unknown>>[];
  },
  offsetShift: number,
  maxTextLen: number,
  startOrder = 0,
) {
  const outSkills = (Array.isArray(groups.skills) ? groups.skills : []).map(item => ({ ...item })) as Record<string, unknown>[];
  const outFiles = (Array.isArray(groups.fileMentions) ? groups.fileMentions : []).map(item => ({ ...item })) as Record<string, unknown>[];
  const outQuotes = (Array.isArray(groups.inlineQuotes) ? groups.inlineQuotes : []).map(item => ({ ...item })) as Record<string, unknown>[];
  const entries: InlineAtomEntry[] = [];
  const pushGroup = (list: Record<string, unknown>[], kindOrder: number) => {
    for (let index = 0; index < list.length; index++) {
      const item = list[index];
      if (!item) continue;
      const rawOffset = typeof item._offset === "number" && Number.isFinite(item._offset) ? item._offset : 0;
      const clamped = Math.min(maxTextLen, Math.max(0, rawOffset + offsetShift));
      item._offset = clamped;
      entries.push({
        item,
        kindOrder,
        index,
        offset: clamped,
        order: typeof item._order === "number" && Number.isSafeInteger(item._order) && item._order >= 0 ? item._order : null,
      });
    }
  };
  pushGroup(outSkills, 0);
  pushGroup(outFiles, 1);
  pushGroup(outQuotes, 2);
  entries.sort(compareInlineAtoms);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry) entry.item._order = Math.min(100_000, startOrder + i);
  }
  return {
    skills: outSkills,
    fileMentions: outFiles,
    inlineQuotes: outQuotes,
    nextOrder: startOrder + entries.length,
  };
}

// 按 6072e9be6 恢复（LP-0651）：旧位置 assets/harness/features/queue/queued-edit.js:321-410
// 将取回的排队内容合并进当前会话普通草稿：空草稿直接填入；已有普通草稿时安全换行拼接并保留原草稿设置，绝不覆盖丢稿。
export function mergeOrdinaryDrafts(
  base: MergeableOrdinaryDraftLike | null | undefined,
  incoming: MergeableOrdinaryDraftLike | null | undefined,
  opts: { readonly removedId?: string; readonly currentQueueIds?: readonly string[] | null } = {},
): Record<string, unknown> {
  const incomingAnchors = mergeQueueInsertBeforeIds(null, incoming?.queueInsertBeforeIds, opts);
  const safeIncoming = {
    text: String(incoming?.text || ""),
    skills: Array.isArray(incoming?.skills) ? incoming.skills.map(s => ({ ...s })) : [],
    fileMentions: Array.isArray(incoming?.fileMentions) ? incoming.fileMentions.map(f => ({ ...f })) : [],
    inlineQuotes: Array.isArray(incoming?.inlineQuotes) ? incoming.inlineQuotes.map(q => ({ ...q })) : [],
    quotes: Array.isArray(incoming?.quotes) ? incoming.quotes.map(q => ({ ...q })) : [],
    attachments: Array.isArray(incoming?.attachments) ? incoming.attachments.map(a => ({ ...a })) : [],
    ...(incomingAnchors ? { queueInsertBeforeIds: incomingAnchors } : {}),
  };
  if (!base || inputDraftEmpty(base)) {
    return {
      text: safeIncoming.text,
      skills: safeIncoming.skills,
      fileMentions: safeIncoming.fileMentions,
      inlineQuotes: safeIncoming.inlineQuotes,
      attachments: safeIncoming.attachments,
      quotes: safeIncoming.quotes,
      goalMode: false,
      scheduledAtMs: null,
      ...(safeIncoming.queueInsertBeforeIds ? { queueInsertBeforeIds: safeIncoming.queueInsertBeforeIds } : {}),
    };
  }
  const baseText = String(base.text || "");
  const incText = safeIncoming.text;
  const baseSkills = Array.isArray(base.skills) ? base.skills : [];
  const baseFileMentions = Array.isArray(base.fileMentions) ? base.fileMentions : [];
  const baseInlineQuotes = Array.isArray(base.inlineQuotes) ? base.inlineQuotes : [];
  const baseHasAtoms = Boolean(baseSkills.length || baseFileMentions.length || baseInlineQuotes.length);
  const incHasAtoms = Boolean(safeIncoming.skills.length || safeIncoming.fileMentions.length || safeIncoming.inlineQuotes.length);
  const baseHasInline = Boolean(baseText || baseHasAtoms);
  const incHasInline = Boolean(incText || incHasAtoms);
  const hasScheduled = Number.isSafeInteger(base.scheduledAtMs) && (base.scheduledAtMs as number) > 0 && !base.goalMode;
  const scheduledSpaceOnly = hasScheduled && baseText === " " && !baseHasAtoms;
  const scheduledEmptyNeedsSpace =
    hasScheduled &&
    baseText === "" &&
    !baseHasAtoms &&
    incHasInline &&
    !(
      incText.startsWith(" ") &&
      !safeIncoming.skills.some(item => Number((item as Record<string, unknown>)?._offset || 0) === 0) &&
      !safeIncoming.fileMentions.some(item => Number((item as Record<string, unknown>)?._offset || 0) === 0) &&
      !safeIncoming.inlineQuotes.some(item => Number((item as Record<string, unknown>)?._offset || 0) === 0)
    );
  let text = "";
  let shift = 0;
  if (scheduledSpaceOnly || scheduledEmptyNeedsSpace) {
    text = ` ${incText}`;
    shift = 1;
  } else {
    const separator = baseHasInline && incHasInline ? "\n" : "";
    shift = baseText.length + separator.length;
    text = `${baseText}${separator}${incText}`;
  }
  const baseGroups = reindexedInlineGroups({ skills: baseSkills, fileMentions: baseFileMentions, inlineQuotes: baseInlineQuotes }, 0, text.length, 0);
  const incGroups = reindexedInlineGroups(safeIncoming, shift, text.length, baseGroups.nextOrder);
  const mergedQueueInsertBeforeIds = mergeQueueInsertBeforeIds(base.queueInsertBeforeIds, safeIncoming.queueInsertBeforeIds, opts);
  return {
    text,
    skills: [...baseGroups.skills, ...incGroups.skills].slice(0, MAX_ORDINARY_SKILLS),
    fileMentions: [...baseGroups.fileMentions, ...incGroups.fileMentions].slice(0, MAX_FILE_MENTIONS),
    inlineQuotes: [...baseGroups.inlineQuotes, ...incGroups.inlineQuotes].slice(0, MAX_INLINE_QUOTES),
    attachments: [...(Array.isArray(base.attachments) ? base.attachments.map(a => ({ ...a })) : []), ...safeIncoming.attachments],
    quotes: mergeQuoteLists(base.quotes || [], safeIncoming.quotes).slice(0, MAX_QUOTES),
    goalMode: base.goalMode ?? false,
    scheduledAtMs: Number.isSafeInteger(base.scheduledAtMs) && (base.scheduledAtMs as number) > 0 ? (base.scheduledAtMs as number) : null,
    ...(base.scheduledMessage ? { scheduledMessage: { ...base.scheduledMessage } } : {}),
    ...(mergedQueueInsertBeforeIds ? { queueInsertBeforeIds: mergedQueueInsertBeforeIds } : {}),
    ...(base.permissionMode ? { permissionMode: base.permissionMode } : {}),
  };
}

// 用户要求（2026-12-09）：不再存在服务端排队编辑事务，也不再跨端自动把未提交排队编辑拉回输入框。（LP-0651 按 6072e9be6 恢复）
export function restoreUnfinishedQueuedMessageEdit(): false {
  return false;
}

function isQueuedItemRecallable(message: Readonly<Record<string, unknown>> | null | undefined, confirmedSendDisplay = false): boolean {
  if (!message || typeof message.id !== "string" || !message.id) return false;
  if (message.action === "compact") return false;
  if (message.remoteDeliveryState === "accepted") return false;
  if (confirmedSendDisplay) return false;
  const submission = message.submission && typeof message.submission === "object" ? (message.submission as Record<string, unknown>) : null;
  if (typeof submission?.status === "string" && submission.status !== "queued") return false;
  return true;
}

// 用户要求（2026-12-09）：点击排队消息“编辑消息”或空输入框按 ↑，直接将排队消息从队列取出并写入当前端普通草稿，
// 空框按 ↑ 跳过压缩项、已投递 accepted 项及非 queued 项。（LP-0651 按 6072e9be6 恢复）
export function selectRecallableLastQueuedMessage<T extends Readonly<Record<string, unknown>>>(
  messages: readonly T[] | null | undefined,
  opts: { readonly isConfirmedSendDisplay?: (item: T) => boolean } = {},
): T | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (isQueuedItemRecallable(item, opts.isConfirmedSendDisplay?.(item) === true)) {
      return item;
    }
  }
  return null;
}

// 按 6072e9be6 恢复（LP-0652）：旧位置 assets/harness/features/queue/queued-edit.js:545-568
// 取回排队消息前执行全部 14 项前置门禁校验。
export function canWithdrawQueuedMessage(
  input: WithdrawQueuedGuardInput,
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly focusPrompt?: boolean } {
  const threadId = typeof input.threadId === "string" ? input.threadId.trim() : "";
  const activeThreadId = typeof input.activeThreadId === "string" ? input.activeThreadId.trim() : "";
  const message = input.message;
  if (!threadId || !message || typeof message.id !== "string" || !message.id) return { ok: false, reason: "invalid-target" };
  if (activeThreadId && activeThreadId !== threadId) return { ok: false, reason: "thread-mismatch" };
  if (!isQueuedItemRecallable(message, input.confirmedSendDisplay === true)) return { ok: false, reason: "not-recallable" };
  if (input.readOnly) return { ok: false, reason: "read-only" };
  if (input.online === false) return { ok: false, reason: "offline" };
  if (input.busy) return { ok: false, reason: "busy" };
  if (input.stopping) return { ok: false, reason: "stopping" };
  if (input.hasActiveReceipt) return { ok: false, reason: "pending-receipt" };
  if (input.threadQueuedBusy) return { ok: false, reason: "queue-busy" };
  if (input.attachmentsLoading) return { ok: false, reason: "attachments-loading" };
  if (input.deletionLocked) return { ok: false, reason: "deletion-locked" };
  if (input.instanceDisabled) return { ok: false, reason: "instance-disabled" };
  if (input.inlineEditing) return { ok: false, reason: "inline-editing", focusPrompt: true };
  return { ok: true };
}

export function buildWithdrawMergePreviewMeta(message: Readonly<Record<string, unknown>>): WithdrawQueuedMergeMeta {
  const input = extractQueuedInputParts(message);
  const ctx = (message.context && typeof message.context === "object" ? message.context : null) as Record<string, unknown> | null;
  const imageCount = Math.max(
    Array.isArray(ctx?.imageAttachments) ? ctx.imageAttachments.length : 0,
    Array.isArray(message.remoteImages) ? message.remoteImages.length : 0,
  );
  const fileCount = Array.isArray(ctx?.fileAttachments) ? ctx.fileAttachments.length : 0;
  const quotes = input.quotes.length
    ? (input.quotes as unknown as readonly Readonly<Record<string, unknown>>[])
    : Array.isArray(message.quotes)
      ? (message.quotes.filter(q => q && typeof q === "object" && (q as Record<string, unknown>).placement !== "inline") as readonly Readonly<
          Record<string, unknown>
        >[])
      : [];
  return {
    imageCount,
    fileCount,
    quotes,
    inlineQuoteCount: input.inlineQuotes.length,
    fileMentionCount: input.fileMentions.length,
    skillCount: input.skills.length,
  };
}

export function buildRecoveryFallbackDraft(
  message: Readonly<Record<string, unknown>>,
  fallbackDraft: FallbackOrdinaryDraft | null,
  queueInsertBeforeIds?: readonly string[] | null,
): Record<string, unknown> {
  const anchors = normalizeQueueInsertBeforeIds(queueInsertBeforeIds);
  if (fallbackDraft) {
    return {
      ...fallbackDraft,
      ...(anchors ? { queueInsertBeforeIds: anchors } : {}),
    };
  }
  const input = extractQueuedInputParts(message);
  return {
    text: input.text || "",
    skills: input.skills,
    fileMentions: input.fileMentions,
    inlineQuotes: input.inlineQuotes,
    quotes: input.quotes,
    attachments: [],
    ...(anchors ? { queueInsertBeforeIds: anchors } : {}),
  };
}

export interface WithdrawQueuedToOrdinaryDraftParams {
  readonly supportsQueuedWithdrawDraft: boolean;
  readonly message: Readonly<Record<string, unknown>>;
  readonly currentDraft?: MergeableOrdinaryDraftLike | null;
  readonly currentQueueIds?: readonly string[] | null;
  readonly guards?: WithdrawQueuedGuardInput;
  readonly isStillCurrent?: () => boolean;
  readonly withdrawFromServer: (recoveryDraft?: Readonly<Record<string, unknown>>) => Promise<{
    readonly status: string;
    readonly withdrawnDraft?: Readonly<Record<string, unknown>> | null;
    readonly queueInsertBeforeIds?: readonly string[];
    readonly error?: string;
  }>;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly fetchImpl?: FallbackOrdinaryDraftDeps["fetchImpl"];
}

export interface WithdrawQueuedToOrdinaryDraftResult {
  readonly ok: boolean;
  readonly stale?: boolean;
  readonly notSubmitted?: boolean;
  readonly focusPrompt?: boolean;
  readonly error?: string;
  readonly draft?: Partial<ComposerDraftPayload>;
  readonly queueInsertBeforeIds?: readonly string[];
}

/**
 * 排队消息取回为普通草稿主流程（LP-0650 / LP-0651 / LP-0652 按 6072e9be6 恢复）：
 * - 先校验 14 项前置门禁与普通草稿合并上限/目标引用互斥，超限立即阻断且绝不删原队列项；
 * - 若后端已声明 queuedWithdrawDraft，由服务端原子重暂存并返回权威 draft；
 * - 连接旧版后端时，在移除队列前先由前端本地化附件，任一不可取回立即中止并提示，绝不删原队列项或静默丢附件；
 * - await 后复核并发锁与版本（isStillCurrent），通过后再提交 removeQueued(returnDraft: true) 并附带 recoveryDraft；
 * - 取回成功后经 mergeOrdinaryDrafts 安全合并当前普通草稿与位置锚点，绝不覆盖丢稿也不进入受限编辑态。
 */
export async function withdrawQueuedMessageToOrdinaryDraft(params: WithdrawQueuedToOrdinaryDraftParams): Promise<WithdrawQueuedToOrdinaryDraftResult> {
  if (params.guards) {
    const guardRes = canWithdrawQueuedMessage(params.guards);
    if (!guardRes.ok) {
      return { ok: false, notSubmitted: true, focusPrompt: guardRes.focusPrompt };
    }
  }
  if (params.currentDraft) {
    const mergeBlocked = validateMergeBeforeWithdraw(params.currentDraft, buildWithdrawMergePreviewMeta(params.message));
    if (mergeBlocked) {
      params.showNotice(mergeBlocked, true);
      return { ok: false, notSubmitted: true, error: mergeBlocked };
    }
  }

  let fallbackDraft: FallbackOrdinaryDraft | null = null;
  if (!params.supportsQueuedWithdrawDraft) {
    try {
      fallbackDraft = await fallbackOrdinaryDraftFromMessage(params.message, { fetchImpl: params.fetchImpl });
    } catch (rawError) {
      const err = rawError as { readonly message?: string; readonly notSubmitted?: boolean } | null;
      const message = err?.message || "无法取回排队消息附件，请稍后重试";
      params.showNotice(message, true);
      return { ok: false, notSubmitted: err?.notSubmitted === true, error: message };
    }
  }

  if (params.isStillCurrent && !params.isStillCurrent()) {
    return { ok: false, notSubmitted: true };
  }

  const messageId = typeof params.message.id === "string" ? params.message.id : "";
  const fallbackAnchors =
    Array.isArray(params.currentQueueIds) && messageId
      ? (() => {
          const idx = params.currentQueueIds.indexOf(messageId);
          return idx >= 0 ? normalizeQueueInsertBeforeIds(params.currentQueueIds.slice(idx + 1)) : null;
        })()
      : null;
  const recoveryDraft = buildRecoveryFallbackDraft(params.message, fallbackDraft, fallbackAnchors);

  const res = await params.withdrawFromServer(recoveryDraft);
  if (res.status !== "completed") {
    if (res.error) params.showNotice(res.error, true);
    return { ok: false, error: res.error };
  }

  const rawDraft =
    res.withdrawnDraft ??
    (fallbackDraft
      ? ({
          prompt: fallbackDraft.text,
          skills: fallbackDraft.skills,
          fileMentions: fallbackDraft.fileMentions,
          inlineQuotes: fallbackDraft.inlineQuotes,
          quotes: fallbackDraft.quotes,
          attachments: fallbackDraft.attachments,
        } as Record<string, unknown>)
      : ({
          prompt: typeof params.message.prompt === "string" ? params.message.prompt : typeof params.message.text === "string" ? params.message.text : "",
        } as Record<string, unknown>));

  const baseHydrated = hydrateWithdrawnOrdinaryDraft(rawDraft);
  // 按 6072e9be6 恢复（LP-0058）：服务端 draft 缺失 fileMentions/inlineQuotes 且原排队项带 context.composerDraft 时，
  // 经 queuedMessageInputDraft 按 (_offset, _order) 分段对齐精修，保留手打 @README.md 与跨项目 projectId。
  const rawContext = params.message.context && typeof params.message.context === "object" ? (params.message.context as Record<string, unknown>) : null;
  const shouldRefine =
    !params.supportsQueuedWithdrawDraft ||
    (Boolean(rawContext?.composerDraft) &&
      (!baseHydrated.fileMentions || baseHydrated.fileMentions.length === 0) &&
      (!baseHydrated.inlineQuotes || baseHydrated.inlineQuotes.length === 0));
  const refined = shouldRefine ? queuedMessageInputDraft(params.message) : null;
  const hydrated = refined
    ? {
        ...baseHydrated,
        text: refined.text,
        skills: refined.skills as unknown as ComposerDraftPayload["skills"],
        fileMentions: refined.fileMentions as unknown as ComposerDraftPayload["fileMentions"],
        inlineQuotes: refined.inlineQuotes as unknown as ComposerDraftPayload["inlineQuotes"],
        quotes: (refined.quotes.length > 0 ? refined.quotes : (baseHydrated.quotes ?? [])) as unknown as ComposerDraftPayload["quotes"],
      }
    : baseHydrated;
  const resolvedAnchors =
    mergeQueueInsertBeforeIds(null, res.queueInsertBeforeIds ?? fallbackAnchors, {
      removedId: messageId,
      currentQueueIds: params.currentQueueIds,
    }) ?? [];

  // 按 6072e9be6 恢复（LP-0652）：旧位置 assets/harness/features/queue/queued-edit.js:465-486,663-674
  // removeQueued 在途期间若用户已切换会话或授权世代，绝不混入发起时的旧草稿快照，标记 stale=true 交由调用方仅写入原会话磁盘草稿。
  if (params.isStillCurrent && !params.isStillCurrent()) {
    return {
      ok: true,
      stale: true,
      draft: {
        ...hydrated,
        ...(resolvedAnchors.length > 0 ? { queueInsertBeforeIds: resolvedAnchors } : {}),
      },
      queueInsertBeforeIds: resolvedAnchors,
    };
  }

  if (params.currentDraft) {
    const merged = mergeOrdinaryDrafts(
      params.currentDraft,
      {
        ...(hydrated as unknown as MergeableOrdinaryDraftLike),
        queueInsertBeforeIds: resolvedAnchors,
      },
      { removedId: messageId, currentQueueIds: params.currentQueueIds },
    );
    const mergedAnchors = Array.isArray(merged.queueInsertBeforeIds) ? (merged.queueInsertBeforeIds as string[]) : [];
    return {
      ok: true,
      draft: merged as unknown as Partial<ComposerDraftPayload>,
      queueInsertBeforeIds: mergedAnchors,
    };
  }

  return {
    ok: true,
    draft: {
      ...hydrated,
      ...(resolvedAnchors.length > 0 ? { queueInsertBeforeIds: resolvedAnchors } : {}),
    },
    queueInsertBeforeIds: resolvedAnchors,
  };
}
