import type { ThreadTurnRecord } from "../stores/threadLiveStore";
import type { ExtendedTranscriptItem } from "./conversation/UserMessageLayers";
import { type ProjectTurnsOptions, projectTurnsToTranscript } from "./workspaceViewProjectors";

export const DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY = 24;

type ConfirmedMessageRecord = NonNullable<ProjectTurnsOptions["confirmedMessages"]>[number];

export interface CachedTranscriptProjectionInput {
  readonly authEpoch: number;
  readonly threadId: string | null;
  readonly creating: boolean;
  readonly turns: readonly ThreadTurnRecord[] | undefined;
  readonly projectOptions: ProjectTurnsOptions;
  readonly inlineError: (Readonly<Record<string, unknown>> & { readonly message?: unknown }) | null;
}

interface ProjectionCacheEntry {
  readonly authEpoch: number;
  readonly turns: readonly ThreadTurnRecord[] | undefined;
  readonly createdHandoverTurn: ProjectTurnsOptions["createdHandoverTurn"];
  readonly sessionPlan: ProjectTurnsOptions["sessionPlan"];
  readonly knownTurnIds: ProjectTurnsOptions["knownTurnIds"];
  readonly models: ProjectTurnsOptions["models"];
  readonly forkThreadRef: unknown;
  readonly scopedConfirmed: readonly ConfirmedMessageRecord[];
  readonly scalarSignature: string;
  readonly baseItems: ExtendedTranscriptItem[];
  readonly inlineErrRef: unknown;
  readonly inlineErrMsg: string;
  readonly finalItems: ExtendedTranscriptItem[];
}

export interface TranscriptProjectionCache {
  readonly project: (input: CachedTranscriptProjectionInput) => ExtendedTranscriptItem[];
  readonly evictThread: (threadId: string) => void;
  readonly clear: () => void;
  readonly size: () => number;
}

function filterScopedConfirmedMessages(confirmed: ProjectTurnsOptions["confirmedMessages"], threadId: string | null): readonly ConfirmedMessageRecord[] {
  if (!confirmed || confirmed.length === 0 || !threadId) return EMPTY_CONFIRMED;
  let matched: ConfirmedMessageRecord[] | null = null;
  for (let i = 0; i < confirmed.length; i += 1) {
    const rec = confirmed[i]!;
    if (!rec.threadId || rec.threadId === threadId) {
      if (!matched) matched = [];
      matched.push(rec);
    }
  }
  return matched ?? EMPTY_CONFIRMED;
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

/**
 * 尝试对长会话流式吐字执行定稿轮次前缀切片增量复用：
 * 仅当前 `N-1` 个轮次对象引用完全未变、无待对账 confirmedMessages、非 Claude 全局 sessionPlan 跨轮挂尾模式且末轮具有唯一非空 turn.id 时，
 * 直接复用前 `N-1` 轮已产出的条目切片，只对最后 1 个活跃轮次执行投影。
 */
function tryProjectIncrementalTail(
  prev: ProjectionCacheEntry,
  turns: readonly ThreadTurnRecord[] | undefined,
  scopedOptions: ProjectTurnsOptions,
  scopedConfirmed: readonly ConfirmedMessageRecord[],
  scalarSignature: string,
): ExtendedTranscriptItem[] | null {
  if (!turns || !prev.turns || turns.length < 2 || turns.length !== prev.turns.length) return null;
  if (scopedConfirmed.length > 0 || prev.scopedConfirmed.length > 0) return null;
  if (scopedOptions.createdHandoverTurn || prev.createdHandoverTurn) return null;
  if (scopedOptions.backend === "claude" && (scopedOptions.sessionPlan || prev.sessionPlan)) return null;
  if (prev.scalarSignature !== scalarSignature) return null;
  if (!Object.is(prev.models, scopedOptions.models) || !Object.is(prev.forkThreadRef, scopedOptions.forkGate?.thread ?? null)) {
    return null;
  }
  const lastIdx = turns.length - 1;
  const tailTurn = turns[lastIdx];
  const prevTailTurn = prev.turns[lastIdx];
  if (!tailTurn || !prevTailTurn || tailTurn.pendingUserMessageAdmission === true || prevTailTurn.pendingUserMessageAdmission === true) {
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
  const tailItems = projectTurnsToTranscript([tailTurn], scopedOptions);
  return cutIndex === 0 ? tailItems : [...prev.baseItems.slice(0, cutIndex), ...tailItems];
}

/**
 * 创建按 `threadId` 隔离的 LRU 双层线程投影缓存（默认容量 24 个会话）：
 * 1. 会话级 `Object.is` 引用元组直出：在活跃会话间来回切换时 O(1) 返回原 `ExtendedTranscriptItem[]` 引用，消除全量轮次重跑与下游无效 VDOM Diff；
 * 2. 轮次级前缀增量复用：长会话流式吐字期间仅重投影末尾变化轮次；
 * 3. `authEpoch` 推进时自动整池清空，杜绝跨授权残留。
 */
export function createTranscriptProjectionCache(capacity = DEFAULT_TRANSCRIPT_PROJECTION_CACHE_CAPACITY): TranscriptProjectionCache {
  const maxEntries = Math.max(4, Math.floor(capacity));
  const entries = new Map<string, ProjectionCacheEntry>();
  let currentAuthEpoch: number | null = null;

  return {
    project: input => {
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

      const baseItems =
        (hit && hit.authEpoch === input.authEpoch ? tryProjectIncrementalTail(hit, input.turns, scopedOptions, scopedConfirmed, scalarSignature) : null) ??
        projectTurnsToTranscript(input.turns, scopedOptions);
      const withErr = appendInlineErrorItem(baseItems, input.inlineError);
      const nextEntry: ProjectionCacheEntry = {
        authEpoch: input.authEpoch,
        turns: input.turns,
        createdHandoverTurn: scopedOptions.createdHandoverTurn,
        sessionPlan: scopedOptions.sessionPlan,
        knownTurnIds: scopedOptions.knownTurnIds,
        models: scopedOptions.models,
        forkThreadRef,
        scopedConfirmed,
        scalarSignature,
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
    size: () => entries.size,
  };
}
