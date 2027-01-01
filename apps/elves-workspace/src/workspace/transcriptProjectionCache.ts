import { useEffect, useMemo, useRef, useState } from "react";
import { isVirtualSentTurn } from "../protocol/conversation/live-store";
import { isPartialTurnSummary, sentMessageIdentities } from "../protocol/queue/sent-display";
import { type ThreadEvictionListener, type ThreadTurnItem, type ThreadTurnRecord, useThreadLiveStore } from "../stores/threadLiveStore";
import { shouldShowOptimisticMessageInTranscript } from "./conversation/conversationCoreModelHelpers";
import type { ExtendedTranscriptItem } from "./conversation/UserMessageLayers";
import { type ProjectTurnsOptions, isStandaloneCompactionTurn, isStandalonePendingSteeringTurn, projectTurnsToTranscript } from "./workspaceViewProjectors";

export const DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY = 8;

export type TranscriptProjectionEvictionSubscribe = (listener: ThreadEvictionListener) => () => void;

export interface TranscriptProjectionCacheOptions {
  /** 订阅实时会话池淘汰事件；缺省自动绑定 `useThreadLiveStore.getState().subscribeThreadEviction`，传 `null` 关闭自动订阅。 */
  readonly subscribeEviction?: TranscriptProjectionEvictionSubscribe | null;
}

type ConfirmedMessageRecord = NonNullable<ProjectTurnsOptions["confirmedMessages"]>[number];

export interface CachedTranscriptProjectionInput {
  readonly authEpoch: number;
  readonly threadId: string | null;
  readonly creating: boolean;
  readonly turns: readonly ThreadTurnRecord[] | undefined;
  readonly projectOptions: ProjectTurnsOptions;
  readonly inlineError: (Readonly<Record<string, unknown>> & { readonly message?: unknown }) | null;
}

interface IncrementalPrefixSummary {
  readonly prefixLength: number;
  readonly nativeUserIds: ReadonlySet<string>;
  readonly turnIds: ReadonlySet<string>;
  readonly partialSummaryTurnIds: ReadonlySet<string>;
  readonly firstTurnSeq: number | null;
  readonly hasPendingInput: boolean;
}

interface ProjectionCacheEntry {
  readonly authEpoch: number;
  readonly turns: readonly ThreadTurnRecord[] | undefined;
  readonly createdHandoverTurn: ProjectTurnsOptions["createdHandoverTurn"];
  readonly sessionPlan: ProjectTurnsOptions["sessionPlan"];
  readonly knownTurnIds: ProjectTurnsOptions["knownTurnIds"];
  readonly models: ProjectTurnsOptions["models"];
  readonly explicitRemovalIds: ProjectTurnsOptions["explicitRemovalIds"];
  readonly transcriptEvents: ProjectTurnsOptions["transcriptEvents"];
  readonly forkThreadRef: unknown;
  readonly scopedConfirmed: readonly ConfirmedMessageRecord[];
  readonly scalarSignature: string;
  readonly prefixSummary: IncrementalPrefixSummary | null;
  readonly baseItems: ExtendedTranscriptItem[];
  readonly inlineErrRef: unknown;
  readonly inlineErrMsg: string;
  readonly finalItems: ExtendedTranscriptItem[];
}

export interface TranscriptProjectionCache {
  readonly project: (input: CachedTranscriptProjectionInput) => ExtendedTranscriptItem[];
  readonly evictThread: (threadId: string) => void;
  readonly clear: () => void;
  readonly dispose: () => void;
  readonly size: () => number;
}

function filterScopedConfirmedMessages(confirmed: ProjectTurnsOptions["confirmedMessages"], threadId: string | null): readonly ConfirmedMessageRecord[] {
  if (!confirmed || confirmed.length === 0 || !threadId) return EMPTY_CONFIRMED;
  let matched: ConfirmedMessageRecord[] | null = null;
  let allMatched = true;
  for (let i = 0; i < confirmed.length; i += 1) {
    const rec = confirmed[i]!;
    if (!rec.threadId || rec.threadId === threadId) {
      if (matched) matched.push(rec);
    } else {
      if (allMatched) {
        allMatched = false;
        matched = confirmed.slice(0, i);
      }
    }
  }
  if (allMatched) return confirmed;
  return matched && matched.length > 0 ? matched : EMPTY_CONFIRMED;
}

const EMPTY_CONFIRMED: readonly ConfirmedMessageRecord[] = Object.freeze([]);

function areRefArraysShallowEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function buildProjectionScalarSignature(opts: ProjectTurnsOptions): string {
  const rg = opts.retryGate;
  const fg = opts.forkGate;
  return [
    opts.backend ?? "",
    opts.cwd ?? "",
    opts.threadId ?? "",
    opts.threadRunning === true ? "1" : "0",
    opts.awaitingAcceptedTurnStart === true ? "1" : "0",
    opts.awaitingAcceptedTurnStartedAtMs ?? "",
    opts.passiveActiveTurnId ?? "",
    opts.passiveStartedAtMs ?? "",
    opts.hasOlder === true ? "1" : "0",
    opts.compactionQueueSendReason ?? "",
    opts.subagentsEnabled === false ? "0" : "1",
    opts.paneMode ?? "",
    opts.viewKind ?? "",
    rg
      ? [
          rg.codexTurnRetrySupported ? 1 : 0,
          rg.connected ? 1 : 0,
          rg.instanceReady ? 1 : 0,
          rg.readOnly ? 1 : 0,
          rg.deleting ? 1 : 0,
          rg.sending ? 1 : 0,
          rg.stopping ? 1 : 0,
          rg.fastSaving ? 1 : 0,
          rg.busy ? 1 : 0,
          rg.hasPendingReceipt ? 1 : 0,
          rg.compacting ? 1 : 0,
          rg.hasPendingRequests ? 1 : 0,
          rg.retryingTurnErrorId ?? "",
        ].join(",")
      : "",
    fg
      ? [
          fg.connected ? 1 : 0,
          fg.readOnly ? 1 : 0,
          fg.creating ? 1 : 0,
          fg.compacting ? 1 : 0,
          fg.hasPendingRequests ? 1 : 0,
          fg.busySending ? 1 : 0,
          fg.busyStopping ? 1 : 0,
          fg.pendingReceipt ? 1 : 0,
          fg.deleting ? 1 : 0,
          fg.editingMessage ? 1 : 0,
          fg.editingQueued ? 1 : 0,
        ].join(",")
      : "",
  ].join("\u001F");
}

function appendInlineErrorItem(
  baseItems: ExtendedTranscriptItem[],
  inlineErr: (Readonly<Record<string, unknown>> & { readonly message?: unknown }) | null,
): { readonly items: ExtendedTranscriptItem[]; readonly msg: string } {
  if (!inlineErr) return { items: baseItems, msg: "" };
  const inlineMsg = typeof inlineErr.message === "string" && inlineErr.message ? inlineErr.message : "发送失败";
  const inlineItem: ExtendedTranscriptItem = {
    id: "inline-error",
    role: "error",
    text: inlineMsg,
    errorMessage: inlineMsg,
    errorPayload: { ...inlineErr, message: inlineMsg, canRetry: false },
  };
  return { items: [...baseItems, inlineItem], msg: inlineMsg };
}

function isConfirmedRecordEligible(record: ConfirmedMessageRecord): boolean {
  if (!record || typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()) return false;
  if (record.status !== undefined) {
    return shouldShowOptimisticMessageInTranscript(record.status);
  }
  return record.confirmed !== false;
}

function appendUserMessageIdentities(item: ThreadTurnItem, target: Set<string>): void {
  for (const id of sentMessageIdentities(item) as string[]) {
    if (id) target.add(id);
  }
  const extra = [item.clientMessageId, item.serverUserMessageId, item.nativeId];
  for (const value of extra) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) target.add(trimmed);
    }
  }
}

function collectConfirmedRecordIdList(record: ConfirmedMessageRecord): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) ids.add(trimmed);
    }
  };
  add(record.clientMessageId);
  add(record.messageId);
  add(record.nativeId);
  if (record.item) appendUserMessageIdentities(record.item, ids);
  return [...ids];
}

function isNativeFormalUserMessage(item: ThreadTurnItem | null | undefined): boolean {
  return Boolean(item && item.type === "userMessage" && !item.remotePendingInput && item.pendingSteering !== true);
}

function collectTurnUserMessageIds(turn: ThreadTurnRecord, options: { readonly includePending?: boolean } = {}): Set<string> {
  const ids = new Set<string>();
  for (const item of turn.items ?? []) {
    if (!item || item.type !== "userMessage") continue;
    if (!options.includePending && !isNativeFormalUserMessage(item)) continue;
    appendUserMessageIdentities(item, ids);
  }
  return ids;
}

function buildIncrementalPrefixSummary(turns: readonly ThreadTurnRecord[], prefixLength: number): IncrementalPrefixSummary {
  const nativeUserIds = new Set<string>();
  const turnIds = new Set<string>();
  const partialSummaryTurnIds = new Set<string>();
  let hasPendingInput = false;
  for (let i = 0; i < prefixLength; i += 1) {
    const turn = turns[i];
    if (!turn) continue;
    if (typeof turn.id === "string" && turn.id) {
      turnIds.add(turn.id);
      if (isPartialTurnSummary(turn)) partialSummaryTurnIds.add(turn.id);
    }
    for (const item of turn.items ?? []) {
      if (!item || item.type !== "userMessage") continue;
      if (item.remotePendingInput && !item.remoteCompactionInput) {
        hasPendingInput = true;
      }
      if (isNativeFormalUserMessage(item)) {
        appendUserMessageIdentities(item, nativeUserIds);
      }
    }
  }
  const rawFirstSeq = (turns[0] as { readonly turnSeq?: unknown } | undefined)?.turnSeq;
  const firstTurnSeq = typeof rawFirstSeq === "number" && Number.isInteger(rawFirstSeq) ? rawFirstSeq : null;
  return { prefixLength, nativeUserIds, turnIds, partialSummaryTurnIds, firstTurnSeq, hasPendingInput };
}

function isEffectivePendingSteeringRecord(record: ConfirmedMessageRecord): boolean {
  if (record.nativeMatched === true) return false;
  return record.pendingSteering === true || record.item?.pendingSteering === true;
}

function isPartialTurnNativeHoleConfirmedRecord(
  record: ConfirmedMessageRecord,
  prefixSummary: IncrementalPrefixSummary,
  tailTurn: ThreadTurnRecord,
  tailId: string,
): boolean {
  const recordTurnId = typeof record.turnId === "string" ? record.turnId.trim() : "";
  if (!recordTurnId) return false;
  const inPartialTurn = (recordTurnId === tailId && isPartialTurnSummary(tailTurn)) || prefixSummary.partialSummaryTurnIds.has(recordTurnId);
  if (!inPartialTurn) return false;
  if (record.nativeMatched !== true && record.settled !== true) return false;
  return !isEffectivePendingSteeringRecord(record);
}

function isRolledOutNativeConfirmedRecord(
  record: ConfirmedMessageRecord,
  prefixSummary: IncrementalPrefixSummary,
  tailId: string,
  knownTurnIdSet: ReadonlySet<string> | null,
  windowIsKnown: boolean,
  hasOlder: boolean,
): boolean {
  const recordTurnId = typeof record.turnId === "string" ? record.turnId.trim() : "";
  const turnPresentInWindow = Boolean(recordTurnId && (recordTurnId === tailId || prefixSummary.turnIds.has(recordTurnId)));
  if (turnPresentInWindow) return false;
  if (record.settled === true) return true;
  if (record.nativeMatched !== true) return false;
  if (windowIsKnown && knownTurnIdSet && recordTurnId && knownTurnIdSet.has(recordTurnId)) return true;
  if (isEffectivePendingSteeringRecord(record)) return false;
  if (!hasOlder || !recordTurnId || recordTurnId.startsWith("remote-confirmed-turn:")) return false;
  const rolledOutBySeq = typeof record.nativeTurnSeq === "number" && prefixSummary.firstTurnSeq !== null && record.nativeTurnSeq < prefixSummary.firstTurnSeq;
  return rolledOutBySeq || record.nativeTurnTerminal === true;
}

/**
 * 阶段 2-4：按已接替归属拆分 `scopedConfirmed`：
 * - 已被前 `N-1` 轮原生正式 `userMessage` 接替、且未在末轮发生跨轮身份碰撞的记录，不传给末轮单轮投影；
 * - 已在上一帧和本帧末轮均被原生正式 `userMessage` 接替的记录，仅保留到 `tailConfirmed` 对单轮合并元数据（O(1)）；
 * - 已接替且已滑出分页窗口的记录按 `withSentMessageDisplays` 规则忽略；
 * - 只要存在尚未被原生接替（或本帧刚从虚拟轮切入原生轮）的记录、前缀存在待过滤 `remotePendingInput` 或跨轮身份碰撞，回退全量投影。
 */
function partitionConfirmedForIncrementalTail(
  scopedConfirmed: readonly ConfirmedMessageRecord[],
  prefixSummary: IncrementalPrefixSummary,
  prevTailTurn: ThreadTurnRecord,
  tailTurn: ThreadTurnRecord,
  tailId: string,
  scopedOptions: ProjectTurnsOptions,
): readonly ConfirmedMessageRecord[] | null {
  if (scopedConfirmed.length === 0) return EMPTY_CONFIRMED;
  if (prefixSummary.hasPendingInput) return null;

  const tailNativeUserIds = collectTurnUserMessageIds(tailTurn);
  const tailAllUserIds = collectTurnUserMessageIds(tailTurn, { includePending: true });
  const prevTailNativeUserIds = collectTurnUserMessageIds(prevTailTurn);
  const knownTurnIds = scopedOptions.knownTurnIds;
  let knownTurnIdSet: Set<string> | null = null;
  let windowIsKnown = false;
  if (knownTurnIds && knownTurnIds.length > 0) {
    knownTurnIdSet = new Set(knownTurnIds);
    windowIsKnown = knownTurnIdSet.has(tailId);
    if (!windowIsKnown) {
      for (const tid of prefixSummary.turnIds) {
        if (knownTurnIdSet.has(tid)) {
          windowIsKnown = true;
          break;
        }
      }
    }
  }
  const hasOlder = scopedOptions.hasOlder === true;
  let tailConfirmed: ConfirmedMessageRecord[] | null = null;

  for (let i = 0; i < scopedConfirmed.length; i += 1) {
    const record = scopedConfirmed[i]!;
    if (!isConfirmedRecordEligible(record)) continue;
    const ids = collectConfirmedRecordIdList(record);
    const matchedPrefix = ids.some(id => prefixSummary.nativeUserIds.has(id));
    if (matchedPrefix) {
      if (ids.some(id => tailAllUserIds.has(id))) return null;
      continue;
    }
    const matchedTailNow = ids.some(id => tailNativeUserIds.has(id));
    if (matchedTailNow) {
      if (!ids.some(id => prevTailNativeUserIds.has(id))) return null;
      if (!tailConfirmed) tailConfirmed = [];
      tailConfirmed.push(record);
      continue;
    }
    if (isRolledOutNativeConfirmedRecord(record, prefixSummary, tailId, knownTurnIdSet, windowIsKnown, hasOlder)) {
      continue;
    }
    // 用户要求（UI-046 / 阶段 3.8-4）：与 withSentMessageDisplays 对齐，未完整分页摘要轮次中的已接替空洞记录免尾插，
    // 同步保持增量尾轮投影复用（若与末轮存在身份碰撞则回退全量投影去重）。
    if (isPartialTurnNativeHoleConfirmedRecord(record, prefixSummary, tailTurn, tailId)) {
      if (ids.some(id => tailAllUserIds.has(id))) return null;
      continue;
    }
    return null;
  }

  return tailConfirmed ?? EMPTY_CONFIRMED;
}

function extractPositiveSentAtMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function mergeConfirmedFieldsIntoNativeUserMessage(nativeItem: ThreadTurnItem, record: ConfirmedMessageRecord): ThreadTurnItem {
  const prevItem = record.item;
  const itemSentAtMs = extractPositiveSentAtMs((nativeItem as { readonly sentAtMs?: unknown }).sentAtMs);
  const recordSentAtMs =
    extractPositiveSentAtMs(record.sentAtMs) ?? extractPositiveSentAtMs((prevItem as { readonly sentAtMs?: unknown } | undefined)?.sentAtMs);
  const needsSentAt = itemSentAtMs === undefined && recordSentAtMs !== undefined;
  const fallbackContent =
    Array.isArray(prevItem?.content) && prevItem.content.length > 0
      ? prevItem.content
      : Array.isArray(record.content) && record.content.length > 0
        ? record.content
        : typeof record.text === "string" && record.text.length > 0
          ? [{ type: "text", text: record.text }]
          : null;
  const nativeContent = (nativeItem as { readonly content?: readonly unknown[] }).content;
  const needsContent = Boolean(fallbackContent?.length && !(Array.isArray(nativeContent) && nativeContent.length > 0));
  const nativeRec = nativeItem as Record<string, unknown>;
  const prevRec = prevItem as Record<string, unknown> | undefined;
  const prevRemoteImages = Array.isArray(prevRec?.remoteImages) && prevRec.remoteImages.length > 0 ? prevRec.remoteImages : null;
  const needsRemoteImages = Boolean(prevRemoteImages && !(Array.isArray(nativeRec.remoteImages) && nativeRec.remoteImages.length > 0));
  const prevRemoteVideos = Array.isArray(prevRec?.remoteVideos) && prevRec.remoteVideos.length > 0 ? prevRec.remoteVideos : null;
  const needsRemoteVideos = Boolean(prevRemoteVideos && !(Array.isArray(nativeRec.remoteVideos) && nativeRec.remoteVideos.length > 0));
  const prevFileAttachments = Array.isArray(prevRec?.fileAttachments) && prevRec.fileAttachments.length > 0 ? prevRec.fileAttachments : null;
  const needsFileAttachments = Boolean(prevFileAttachments && !Object.hasOwn(nativeRec, "fileAttachments"));
  const prevQuotedRefs = Array.isArray(prevRec?.quotedReferences) && prevRec.quotedReferences.length > 0 ? prevRec.quotedReferences : null;
  const needsQuotedRefs = Boolean(prevQuotedRefs && !(Array.isArray(nativeRec.quotedReferences) && nativeRec.quotedReferences.length > 0));
  const prevQuotes = Array.isArray(prevRec?.quotes) && prevRec.quotes.length > 0 ? prevRec.quotes : null;
  const needsQuotes = Boolean(prevQuotes && !(Array.isArray(nativeRec.quotes) && nativeRec.quotes.length > 0));
  const prevSkills = Array.isArray(prevRec?.skills) && prevRec.skills.length > 0 ? prevRec.skills : null;
  const needsSkills = Boolean(prevSkills && !(Array.isArray(nativeRec.skills) && nativeRec.skills.length > 0));
  const needsClientId = !nativeItem.clientId && typeof nativeItem.clientMessageId === "string" && nativeItem.clientMessageId.trim().length > 0;
  const needsConfirmedFlag = nativeItem.remoteConfirmedInput !== true;
  const needsPendingFalse = !nativeItem.remotePendingInput && nativeItem.remotePendingInput !== false;
  if (
    !needsSentAt &&
    !needsContent &&
    !needsRemoteImages &&
    !needsRemoteVideos &&
    !needsFileAttachments &&
    !needsQuotedRefs &&
    !needsQuotes &&
    !needsSkills &&
    !needsClientId &&
    !needsConfirmedFlag &&
    !needsPendingFalse
  ) {
    return nativeItem;
  }
  return {
    ...nativeItem,
    ...(needsConfirmedFlag ? { remoteConfirmedInput: true } : {}),
    ...(needsPendingFalse ? { remotePendingInput: false } : {}),
    ...(needsClientId ? { clientId: nativeItem.clientMessageId!.trim() } : {}),
    ...(needsSentAt ? { sentAtMs: recordSentAtMs } : {}),
    ...(needsContent ? { content: fallbackContent! } : {}),
    ...(needsRemoteImages ? { remoteImages: prevRemoteImages! } : {}),
    ...(needsRemoteVideos ? { remoteVideos: prevRemoteVideos! } : {}),
    ...(needsFileAttachments ? { fileAttachments: prevFileAttachments! } : {}),
    ...(needsQuotedRefs ? { quotedReferences: prevQuotedRefs!, quotePromptText: prevRec?.quotePromptText ?? "" } : {}),
    ...(needsQuotes ? { quotes: prevQuotes! } : {}),
    ...(needsSkills ? { skills: prevSkills! } : {}),
  } as ThreadTurnItem;
}

/**
 * 若末轮不存在待过滤的 `remotePendingInput` 且每条 `tailConfirmed` 均唯一命中末轮中的原生正式 `userMessage`，
 * 直接原地浅补合缺失元数据（sentAtMs / 附件 / 引用等）并跳过重型 `reconcileConfirmedMessages` 隔离区，
 * 使发过消息后的流式尾轮投影开销与未发消息场景完全持平。
 */
function tryPatchTailTurnForNativeConfirmed(tailTurn: ThreadTurnRecord, tailConfirmed: readonly ConfirmedMessageRecord[]): ThreadTurnRecord | null {
  if (tailConfirmed.length === 0) return tailTurn;
  const rawItems = tailTurn.items ?? [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (item && item.remotePendingInput && !item.remoteCompactionInput) return null;
  }
  const matchedByRecord = new Map<number, ConfirmedMessageRecord>();
  for (let r = 0; r < tailConfirmed.length; r += 1) {
    const record = tailConfirmed[r]!;
    const recIds = new Set(collectConfirmedRecordIdList(record));
    let matchedIdx = -1;
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      if (!isNativeFormalUserMessage(item)) continue;
      const itemIds = new Set<string>();
      appendUserMessageIdentities(item!, itemIds);
      let hits = false;
      for (const id of itemIds) {
        if (recIds.has(id)) {
          hits = true;
          break;
        }
      }
      if (!hits) continue;
      if (matchedIdx >= 0 || matchedByRecord.has(i)) return null;
      matchedIdx = i;
    }
    if (matchedIdx < 0) return null;
    matchedByRecord.set(matchedIdx, record);
  }
  let patchedItems: ThreadTurnItem[] | null = null;
  for (const [idx, record] of matchedByRecord) {
    const orig = rawItems[idx]!;
    const merged = mergeConfirmedFieldsIntoNativeUserMessage(orig, record);
    if (merged !== orig) {
      if (!patchedItems) patchedItems = [...rawItems];
      patchedItems[idx] = merged;
    }
  }
  return patchedItems ? { ...tailTurn, items: patchedItems } : tailTurn;
}

/**
 * 尝试对长会话流式吐字执行定稿轮次前缀切片增量复用：
 * 当前 `N-1` 个轮次对象引用完全未变、非 Claude 全局 sessionPlan 跨轮挂尾模式、无显式删除过滤且末轮具有唯一非空 turn.id，
 * 且全部 `confirmedMessages` 均已被原生正式消息接替（或已接替滑出窗口）时，
 * 直接复用前 `N-1` 轮已产出的条目切片，只对最后 1 个活跃轮次执行投影。
 */
function tryProjectIncrementalTail(
  prev: ProjectionCacheEntry,
  turns: readonly ThreadTurnRecord[] | undefined,
  scopedOptions: ProjectTurnsOptions,
  scopedConfirmed: readonly ConfirmedMessageRecord[],
  scalarSignature: string,
): { readonly items: ExtendedTranscriptItem[]; readonly prefixSummary: IncrementalPrefixSummary | null } | null {
  if (!turns || !prev.turns || turns.length < 2 || turns.length !== prev.turns.length) return null;
  if (!areRefArraysShallowEqual(prev.scopedConfirmed, scopedConfirmed)) return null;
  if (scopedOptions.explicitRemovalIds?.length || prev.explicitRemovalIds?.length) return null;
  if (!Object.is(prev.transcriptEvents, scopedOptions.transcriptEvents)) return null;
  if (!Object.is(prev.knownTurnIds, scopedOptions.knownTurnIds)) return null;
  if (scopedOptions.createdHandoverTurn || prev.createdHandoverTurn) return null;
  if (scopedOptions.backend === "claude" && (scopedOptions.sessionPlan || prev.sessionPlan)) return null;
  if (prev.scalarSignature !== scalarSignature) return null;
  if (!Object.is(prev.models, scopedOptions.models) || !Object.is(prev.forkThreadRef, scopedOptions.forkGate?.thread ?? null)) {
    return null;
  }
  const lastIdx = turns.length - 1;
  const tailTurn = turns[lastIdx];
  const prevTailTurn = prev.turns[lastIdx];
  if (!tailTurn || !prevTailTurn) {
    return null;
  }
  // 验收修复（Carbon C2）：独立待生效引导末轮、虚拟已发送末轮与纯压缩合成末轮均依赖前序真实轮次上下文（lastRealTurnIndex / trailingPendingSteeringIndices），
  // 不可截断为单元素数组做尾轮增量投影，必须回退全量投影。
  const isContextDependentTail = (turn: ThreadTurnRecord) =>
    turn.pendingUserMessageAdmission === true ||
    isVirtualSentTurn(turn) ||
    isStandalonePendingSteeringTurn(turn) ||
    isStandaloneCompactionTurn(turn, scopedOptions.transcriptEvents);
  if (isContextDependentTail(tailTurn) || isContextDependentTail(prevTailTurn)) {
    return null;
  }
  const tailId = typeof tailTurn.id === "string" ? tailTurn.id.trim() : "";
  if (!tailId || tailId !== (typeof prevTailTurn.id === "string" ? prevTailTurn.id.trim() : "")) return null;
  for (let i = 0; i < lastIdx; i += 1) {
    if (!Object.is(turns[i], prev.turns[i])) return null;
    if (turns[i]?.id === tailId) return null;
  }
  let cutIndex = prev.baseItems.length;
  for (let i = 0; i < prev.baseItems.length; i += 1) {
    if (prev.baseItems[i]?.turnId === tailId) {
      cutIndex = i;
      break;
    }
  }
  for (let i = cutIndex; i < prev.baseItems.length; i += 1) {
    if (prev.baseItems[i]?.turnId !== tailId) return null;
  }

  let prefixSummary: IncrementalPrefixSummary | null = prev.prefixSummary && prev.prefixSummary.prefixLength === lastIdx ? prev.prefixSummary : null;
  let effectiveTailTurn = tailTurn;
  let tailOptions = scopedOptions;
  if (scopedConfirmed.length > 0) {
    if (!prefixSummary) {
      prefixSummary = buildIncrementalPrefixSummary(turns, lastIdx);
    }
    const tailConfirmed = partitionConfirmedForIncrementalTail(scopedConfirmed, prefixSummary, prevTailTurn, tailTurn, tailId, scopedOptions);
    if (tailConfirmed === null) return null;
    const patchedTail = tryPatchTailTurnForNativeConfirmed(tailTurn, tailConfirmed);
    if (patchedTail !== null) {
      effectiveTailTurn = patchedTail;
      tailOptions = { ...scopedOptions, confirmedMessages: undefined };
    } else {
      tailOptions =
        tailConfirmed === scopedOptions.confirmedMessages
          ? scopedOptions
          : {
              ...scopedOptions,
              confirmedMessages: tailConfirmed.length > 0 ? tailConfirmed : undefined,
            };
    }
  }

  const tailItems = projectTurnsToTranscript([effectiveTailTurn], tailOptions);
  return {
    items: cutIndex === 0 ? tailItems : [...prev.baseItems.slice(0, cutIndex), ...tailItems],
    prefixSummary,
  };
}

/**
 * 创建按 `threadId` 隔离的 LRU 双层线程投影缓存（默认容量 8 个会话，并与实时会话池淘汰事件联动回收）：
 * 1. 会话级 `Object.is` 引用元组直出：在活跃会话间来回切换时 O(1) 返回原 `ExtendedTranscriptItem[]` 引用，消除全量轮次重跑与下游无效 VDOM Diff；
 * 2. 轮次级前缀增量复用：长会话流式吐字期间仅重投影末尾变化轮次（含已被原生接替的已确认发送记录）；
 * 3. `authEpoch` 推进或 `threadLiveStore` 淘汰/移除/重置会话时自动释放对应条目与强引用，杜绝跨授权及堆内存残留。
 */
export function createTranscriptProjectionCache(
  capacity = DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY,
  options?: TranscriptProjectionCacheOptions,
): TranscriptProjectionCache {
  const maxEntries = Math.max(4, Math.floor(capacity));
  const entries = new Map<string, ProjectionCacheEntry>();
  let currentAuthEpoch: number | null = null;
  const subscribeEvictionFn: TranscriptProjectionEvictionSubscribe | null =
    options && "subscribeEviction" in options
      ? (options.subscribeEviction ?? null)
      : listener => useThreadLiveStore.getState().subscribeThreadEviction(listener);
  let unsubscribeEviction: (() => void) | null = null;

  const handleEviction: ThreadEvictionListener = evicted => {
    if (evicted === "all") {
      entries.clear();
      return;
    }
    for (const rawId of evicted) {
      const clean = typeof rawId === "string" ? rawId.trim() : "";
      if (clean) entries.delete(clean);
    }
  };

  const ensureEvictionSubscribed = (): void => {
    if (!subscribeEvictionFn || unsubscribeEviction) return;
    unsubscribeEviction = subscribeEvictionFn(handleEviction);
  };

  // 惰性订阅：仅在首次 project() 时注册淘汰监听，避免 React <StrictMode> 双跑 useState 初始化丢弃未挂载实例时泄漏孤儿监听器。
  return {
    project: input => {
      ensureEvictionSubscribed();
      if (currentAuthEpoch !== null && currentAuthEpoch !== input.authEpoch) {
        entries.clear();
      }
      currentAuthEpoch = input.authEpoch;

      const threadKey = !input.creating && input.threadId ? input.threadId.trim() : "";
      const scopedConfirmed = filterScopedConfirmedMessages(input.projectOptions.confirmedMessages, threadKey || null);
      const scopedOptions: ProjectTurnsOptions =
        scopedConfirmed === input.projectOptions.confirmedMessages
          ? input.projectOptions
          : {
              ...input.projectOptions,
              confirmedMessages: scopedConfirmed.length > 0 ? scopedConfirmed : undefined,
            };

      if (!threadKey) {
        const base = projectTurnsToTranscript(input.turns, scopedOptions);
        return appendInlineErrorItem(base, input.inlineError).items;
      }

      const scalarSignature = buildProjectionScalarSignature(scopedOptions);
      const forkThreadRef = scopedOptions.forkGate?.thread ?? null;
      const hit = entries.get(threadKey);

      if (hit && hit.authEpoch === input.authEpoch) {
        const baseMatched =
          Object.is(hit.turns, input.turns) &&
          Object.is(hit.createdHandoverTurn, scopedOptions.createdHandoverTurn) &&
          Object.is(hit.sessionPlan, scopedOptions.sessionPlan) &&
          Object.is(hit.knownTurnIds, scopedOptions.knownTurnIds) &&
          Object.is(hit.models, scopedOptions.models) &&
          Object.is(hit.explicitRemovalIds, scopedOptions.explicitRemovalIds) &&
          Object.is(hit.transcriptEvents, scopedOptions.transcriptEvents) &&
          Object.is(hit.forkThreadRef, forkThreadRef) &&
          hit.scalarSignature === scalarSignature &&
          areRefArraysShallowEqual(hit.scopedConfirmed, scopedConfirmed);

        if (baseMatched) {
          entries.delete(threadKey);
          const inlineMsg = input.inlineError
            ? typeof input.inlineError.message === "string" && input.inlineError.message
              ? input.inlineError.message
              : "发送失败"
            : "";
          if (Object.is(hit.inlineErrRef, input.inlineError) && hit.inlineErrMsg === inlineMsg) {
            entries.set(threadKey, hit);
            return hit.finalItems;
          }
          const withErr = appendInlineErrorItem(hit.baseItems, input.inlineError);
          const updatedEntry: ProjectionCacheEntry = {
            ...hit,
            inlineErrRef: input.inlineError,
            inlineErrMsg: withErr.msg,
            finalItems: withErr.items,
          };
          entries.set(threadKey, updatedEntry);
          return updatedEntry.finalItems;
        }
      }

      const incremental =
        hit && hit.authEpoch === input.authEpoch ? tryProjectIncrementalTail(hit, input.turns, scopedOptions, scopedConfirmed, scalarSignature) : null;
      // 全量投影路径在当前会话存在已确认记录时保留原始 confirmedMessages 引用，命中 receiptStore.reconcileOwnerTurns WeakMap 避免双跑对账。
      const fullProjectOptions: ProjectTurnsOptions =
        scopedConfirmed.length > 0 ? (input.projectOptions.threadId ? input.projectOptions : { ...input.projectOptions, threadId: threadKey }) : scopedOptions;
      const baseItems = incremental ? incremental.items : projectTurnsToTranscript(input.turns, fullProjectOptions);
      const withErr = appendInlineErrorItem(baseItems, input.inlineError);
      const nextEntry: ProjectionCacheEntry = {
        authEpoch: input.authEpoch,
        turns: input.turns,
        createdHandoverTurn: scopedOptions.createdHandoverTurn,
        sessionPlan: scopedOptions.sessionPlan,
        knownTurnIds: scopedOptions.knownTurnIds,
        models: scopedOptions.models,
        explicitRemovalIds: scopedOptions.explicitRemovalIds,
        transcriptEvents: scopedOptions.transcriptEvents,
        forkThreadRef,
        scopedConfirmed,
        scalarSignature,
        prefixSummary: incremental ? incremental.prefixSummary : null,
        baseItems,
        inlineErrRef: input.inlineError,
        inlineErrMsg: withErr.msg,
        finalItems: withErr.items,
      };
      if (entries.has(threadKey)) entries.delete(threadKey);
      entries.set(threadKey, nextEntry);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return nextEntry.finalItems;
    },
    evictThread: threadId => {
      const clean = threadId.trim();
      if (clean) entries.delete(clean);
    },
    clear: () => {
      entries.clear();
    },
    dispose: () => {
      if (unsubscribeEviction) {
        unsubscribeEviction();
        unsubscribeEviction = null;
      }
      entries.clear();
    },
    size: () => entries.size,
  };
}

/**
 * 在 React 视图中持有组件级 `TranscriptProjectionCache`（默认或指定容量），卸载时清空并注销实时池淘汰订阅。
 */
export function useTranscriptProjectionCache(capacity = DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY): TranscriptProjectionCache {
  const [cache] = useState(() => createTranscriptProjectionCache(capacity));
  const cacheRef = useRef<TranscriptProjectionCache>(cache);
  useEffect(() => {
    cacheRef.current = cache;
    return () => {
      cacheRef.current.clear();
      cacheRef.current.dispose();
    };
  }, [cache]);
  return cache;
}

export interface SideTranscriptProjectionSliceInput {
  readonly turns?: readonly ThreadTurnRecord[];
  readonly sessionPlan?: ProjectTurnsOptions["sessionPlan"];
  readonly order?: readonly string[] | null;
  readonly hasOlder?: boolean;
  readonly windowMode?: string;
  readonly thread?: {
    readonly passiveActiveTurnId?: string | null;
    readonly passiveStartedAtMs?: number | null;
  } | null;
}

export interface SideTranscriptProjectionOptions {
  readonly authEpoch?: number;
  readonly backend?: ProjectTurnsOptions["backend"];
  readonly threadId?: string | null;
  readonly cwd?: string;
  readonly threadRunning?: boolean;
  readonly nowMs?: number;
}

// 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129 / history-view.js:426-694）：
// 统一侧边会话正文投影纯入口（接替并删除旧无缓存 projectSideTranscriptItems），由 `useSideTranscriptProjection` 与单测共同复用，
// 将整轮中间过程说明（commentary）、工具步骤与子智能体归并至统一活动组，仅最终回复独立挂载操作栏（桌面与手机共用）。
export function projectSideTranscriptWithCache(
  projectionCache: TranscriptProjectionCache,
  threadSlice: SideTranscriptProjectionSliceInput | null | undefined,
  confirmedMessages: ProjectTurnsOptions["confirmedMessages"],
  opts: SideTranscriptProjectionOptions,
): ExtendedTranscriptItem[] {
  return projectionCache.project({
    authEpoch: opts.authEpoch ?? 0,
    threadId: opts.threadId || null,
    creating: false,
    turns: threadSlice?.turns,
    inlineError: null,
    projectOptions: {
      backend: opts.backend,
      threadId: opts.threadId,
      cwd: opts.cwd,
      threadRunning: opts.threadRunning,
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      viewKind: "side",
      paneMode: "side",
      passiveActiveTurnId: threadSlice?.thread?.passiveActiveTurnId ?? null,
      passiveStartedAtMs: threadSlice?.thread?.passiveStartedAtMs ?? null,
      sessionPlan: threadSlice?.sessionPlan,
      confirmedMessages: threadSlice?.windowMode === "detached" ? undefined : confirmedMessages,
      knownTurnIds: threadSlice?.order ?? undefined,
      hasOlder: threadSlice?.hasOlder === true,
    },
  });
}

/**
 * 侧边会话正文投影 Hook：接入容量 4 的 `TranscriptProjectionCache`，并将 `useMemo` 依赖收窄至
 * `turns`/`sessionPlan`/`order`/`hasOlder`/`windowMode`/`passiveActiveTurnId`/`passiveStartedAtMs`，
 * 使 `tokenUsage`/`queue` 刷新 O(1) 命中缓存零重投影。
 */
export function useSideTranscriptProjection(
  threadSlice: SideTranscriptProjectionSliceInput | null | undefined,
  confirmedMessages: ProjectTurnsOptions["confirmedMessages"],
  opts: {
    readonly authEpoch: number;
    readonly backend: ProjectTurnsOptions["backend"];
    readonly threadId: string;
    readonly cwd?: string;
    readonly threadRunning: boolean;
  },
): ExtendedTranscriptItem[] {
  const projectionCache = useTranscriptProjectionCache(4);
  const turns = threadSlice?.turns;
  const sessionPlan = threadSlice?.sessionPlan;
  const order = threadSlice?.order ?? undefined;
  const hasOlder = threadSlice?.hasOlder === true;
  const windowMode = threadSlice?.windowMode;
  const passiveActiveTurnId = threadSlice?.thread?.passiveActiveTurnId ?? null;
  const passiveStartedAtMs = threadSlice?.thread?.passiveStartedAtMs ?? null;
  const scopedConfirmed = windowMode === "detached" ? undefined : confirmedMessages;
  const { authEpoch, backend, threadId, cwd, threadRunning } = opts;
  return useMemo(
    () =>
      projectSideTranscriptWithCache(
        projectionCache,
        {
          turns,
          sessionPlan,
          order,
          hasOlder,
          thread: { passiveActiveTurnId, passiveStartedAtMs },
        },
        scopedConfirmed,
        { authEpoch, backend, threadId, cwd, threadRunning },
      ),
    [
      authEpoch,
      backend,
      cwd,
      hasOlder,
      order,
      passiveActiveTurnId,
      passiveStartedAtMs,
      projectionCache,
      scopedConfirmed,
      sessionPlan,
      threadId,
      threadRunning,
      turns,
    ],
  );
}
