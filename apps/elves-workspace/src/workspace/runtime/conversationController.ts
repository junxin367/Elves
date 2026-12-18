// Elves 整壳会话读取与演进控制器（纯 TypeScript，零 React UI 依赖）：
// 驱动 useThreadLiveStore / useReceiptStore 完成选会话加载、历史分页、turnsAround DETACHED 定位与返回尾流、
// 工具输出单飞水合、已读上报与 DETACHED 抑制、行内编辑重发、指定轮次 Fork 与上下文压缩触发/查回执/手动解锁。

import { unpackTurnsAroundResult } from "../../protocol/conversation/history";
import type { RawProtocolRequest, ReceiptOwnerKey, ThreadCompactionState, ThreadRecordLike, ThreadTurnItem, ThreadTurnRecord } from "../../stores";
import { MAIN_RECEIPT_OWNER_KEY, isThreadSliceActive, normalizeThreadStatusType, sideReceiptOwnerKey } from "../../stores";
import type { ConversationBackend, ConversationPaneIdentity, ConversationPaneKind } from "../conversation/conversationModel";
import { createConversationPaneIdentity, isPaneEventStale, rebindConversationPane, shouldSuppressReadReport } from "../conversation/conversationModel";
import type { BaseRuntimeControllerOptions, QueueSnapshotFields, ReceiptEnvelope, ResolvedRuntimeDeps, SimpleStorageLike } from "./authController";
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

const COMPACTION_STORAGE_KEY = "elves-compact-pending";
// 与 workspaceViewProjectors.ts::EDITED_FILE_DIFF_LIMIT 同口径（1 MiB）：仅在统计预算内自动水合被 session-store 拆离的 fileChange diff 存根。
const DEFERRED_FILE_CHANGE_DIFF_BUDGET = 1_048_576;
const DEFERRED_FILE_CHANGE_HYDRATE_CONCURRENCY = 6;
const CHANGE_DEFERRED_FIELDS = ["diff", "patch", "content"] as const;

function canSyncBrowserHistory(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.location) &&
    Boolean(window.history) &&
    typeof window.history.replaceState === "function" &&
    window.location.origin !== "null"
  );
}

// 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:31-51）：主会话选中或切换时将地址栏同步为 #thread=<id>，
// 切换不同会话时同步清理旧手机阅读器路由状态（elvesReaderMobileDepth），桌面与手机共用。
export function syncThreadHash(id: string, { replace = false }: { readonly replace?: boolean } = {}): void {
  const trimmed = id.trim();
  if (!trimmed || !canSyncBrowserHistory()) return;
  const hash = new URLSearchParams(window.location.hash.slice(1));
  const previousId = hash.get("thread");
  hash.set("thread", trimmed);
  const rawState = window.history.state && typeof window.history.state === "object" ? { ...(window.history.state as Record<string, unknown>) } : {};
  if (previousId !== trimmed) {
    delete rawState.elvesReaderMobileDepth;
  }
  const url = `${window.location.pathname}${window.location.search}#${hash}`;
  if (!replace && previousId !== trimmed && typeof window.history.pushState === "function") {
    window.history.pushState(rawState, "", url);
  } else {
    window.history.replaceState(rawState, "", url);
  }
}

// 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:52-60）：切入新建会话或当前会话被清空时移除地址栏 #thread 参数。
export function syncNewChatHash({ replace = false }: { readonly replace?: boolean } = {}): void {
  if (!canSyncBrowserHistory()) return;
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (!hash.has("thread")) return;
  hash.delete("thread");
  const rawState = window.history.state && typeof window.history.state === "object" ? { ...(window.history.state as Record<string, unknown>) } : {};
  delete rawState.elvesReaderMobileDepth;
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
  readonly compaction?: { readonly state?: string; readonly turnId?: string | null; readonly itemId?: string | null } | null;
}
export interface HistoryReadResponse {
  readonly threadId?: string;
  readonly data?: readonly ThreadTurnRecord[];
  readonly nextCursor?: string | null;
  readonly scope?: string;
  readonly turnId?: string;
  readonly order?: readonly string[];
  readonly totalTurns?: number;
  readonly sessionPlan?: readonly unknown[] | null;
}
export type TurnIndexResponse = { readonly threadId?: string; readonly turns?: readonly Readonly<Record<string, unknown>>[]; readonly totalTurns?: number };
export interface TurnsAroundResponse {
  readonly turns?: readonly unknown[];
  readonly anchorTurnId?: string | null;
  readonly anchorTurnSeq?: number | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly totalTurns?: number;
}
export type HydrateToolOutputInput = { readonly blobId: string; readonly turnId?: string; readonly itemId?: string; readonly field?: string };
export interface HydrateToolOutputResult {
  readonly hydrated: boolean;
  readonly stale?: boolean;
  readonly content?: string;
  readonly turnId?: string;
  readonly itemId?: string;
}
export interface MessageEditInput {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly prompt: string;
  readonly quotes?: readonly unknown[];
  readonly historyHead?: string;
  readonly clientUserMessageId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}
export interface MessageEditOutcome {
  readonly status: "completed" | "pending" | "unknown" | "failed";
  readonly receiptId: string;
  readonly clientUserMessageId: string;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly error?: string;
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
  readonly turnId: string | null;
  readonly itemId: string | null;
  readonly acknowledged: boolean;
  readonly updatedAt: number;
}
export type ReportReadOptions = { readonly pageHidden?: boolean; readonly manuallyMarkedUnread?: boolean; readonly force?: boolean };
export interface ConversationControllerOptions extends BaseRuntimeControllerOptions {
  readonly paneId?: string;
  readonly paneKind?: ConversationPaneKind;
  readonly initialThreadId?: string | null;
  readonly storage?: SimpleStorageLike | null;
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

function readDeferredOutputStub(value: unknown): { readonly blobId: string; readonly byteLen: number } | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (rec.deferred !== true || typeof rec.blobId !== "string") return null;
  const blobId = rec.blobId.trim();
  if (!blobId) return null;
  const byteLen = typeof rec.byteLen === "number" && Number.isFinite(rec.byteLen) && rec.byteLen > 0 ? rec.byteLen : 0;
  return { blobId, byteLen };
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

function applyHydratedBlobsToTurns(
  turns: readonly ThreadTurnRecord[],
  resolved: ReadonlyMap<string, string>,
): { readonly turns: ThreadTurnRecord[]; readonly mutatedTurns: ThreadTurnRecord[] } {
  if (resolved.size === 0 || turns.length === 0) return { turns: [...turns], mutatedTurns: [] };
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
  return { turns: nextTurns, mutatedTurns };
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

function applyHydratedContent(turn: ThreadTurnRecord, input: HydrateToolOutputInput, content: string): ThreadTurnRecord | null {
  let mutated = false;
  const field = input.field?.trim() || "output";
  const singleBlob = new Map([[input.blobId, content]]);
  const items = turn.items.map(item => {
    const withChangeBlobs = applyChangeBlobsToItem(item, singleBlob);
    if (withChangeBlobs !== item) {
      mutated = true;
      return withChangeBlobs;
    }
    if (!((input.itemId && item.id === input.itemId) || item.deferredBlobId === input.blobId || item.outputBlobId === input.blobId)) return item;
    mutated = true;
    return { ...item, [field]: content, outputDeferred: false, hydrating: false, hydrateError: undefined };
  });
  return mutated ? { ...turn, items } : null;
}

class ConversationControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly storage: SimpleStorageLike | null;
  private readonly paneKind: ConversationPaneKind;
  private paneIdentity: ConversationPaneIdentity;
  private readonly activeReads = new Map<string, AbortController>();
  private readonly inFlightHydrates = new Map<string, Promise<HydrateToolOutputResult>>();
  private readonly hydratedBlobs = new Map<string, string>();
  private readonly inFlightMarkReads = new Map<string, Promise<{ readonly reported: boolean; readonly suppressed: boolean }>>();
  private readonly compactions = new Map<string, CompactionRecord>();
  private disposed = false;

  constructor(options: ConversationControllerOptions) {
    this.paneKind = options.paneKind ?? "main";
    this.deps = resolveRuntimeStores(options, { isSidePanel: this.paneKind !== "main" });
    this.storage = resolveBrowserStorage("sessionStorage", options.storage);
    const paneId = options.paneId ?? `${this.paneKind}-pane`;
    this.paneIdentity = createConversationPaneIdentity({ paneId, paneKind: this.paneKind, threadId: options.initialThreadId ?? null });
    this.restoreCompactions();
  }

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
        this.compactions.set(threadId, { threadId, state, receiptId, turnId, itemId, acknowledged: e.acknowledged === true, updatedAt });
      }
    } catch {}
  }

  getPaneIdentity = (): ConversationPaneIdentity => this.paneIdentity;

  resetForAuthChange = (): void => {
    for (const controller of this.activeReads.values()) controller.abort();
    this.inFlightHydrates.clear();
    this.hydratedBlobs.clear();
    this.inFlightMarkReads.clear();
    this.compactions.clear();
    try {
      this.storage?.removeItem?.(COMPACTION_STORAGE_KEY);
    } catch {}
  };

  getOwnerKey = (threadId?: string | null): ReceiptOwnerKey => {
    if (this.paneKind === "main") return MAIN_RECEIPT_OWNER_KEY;
    const resolved = (threadId ?? this.paneIdentity.threadId ?? "").trim();
    return resolved ? sideReceiptOwnerKey(resolved) : MAIN_RECEIPT_OWNER_KEY;
  };

  private latestHistoryBody(threadId: string): Record<string, unknown> {
    const b = this.paneIdentity.backend;
    const isLight = b === "claude" || b === "antigravity" || /^(?:claude|antigravity|agy):/.test(threadId);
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
    if (parentSignal?.aborted) ctrl.abort(parentSignal.reason);
    else parentSignal?.addEventListener("abort", () => ctrl.abort(parentSignal.reason), { once: true });
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    try {
      return await run({ signal: ctrl.signal, isStale: () => this.isStaleRead(threadId, epoch, authEpoch, ctrl.signal) });
    } finally {
      if (this.activeReads.get(slot) === ctrl) this.activeReads.delete(slot);
    }
  }

  private getThreadHydratedBlobMap(threadId: string): Map<string, string> {
    const prefix = `${threadId}\0`;
    const map = new Map<string, string>();
    for (const [key, content] of this.hydratedBlobs) {
      if (key.startsWith(prefix)) map.set(key.slice(prefix.length), content);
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
        if (this.isStaleRead(threadId, epoch, authEpoch)) return;
        const blobId = pendingIds[cursor++]!;
        const cacheKey = `${threadId}\0${blobId}`;
        const cached = this.hydratedBlobs.get(cacheKey);
        if (cached !== undefined) {
          batchResolved.set(blobId, cached);
          continue;
        }
        const [outcome] = await Promise.allSettled([this.deps.callJson<{ readonly content?: string }>("/api/read/hydrateOutput", { threadId, blobId })]);
        if (this.isStaleRead(threadId, epoch, authEpoch)) return;
        if (outcome.status === "fulfilled" && typeof outcome.value?.content === "string") {
          this.hydratedBlobs.set(cacheKey, outcome.value.content);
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

  private commitLiveTailHistory(threadId: string, resp: HistoryReadResponse, switchToLiveTail: boolean): void {
    // 对齐真实 Harness 后端（session_store::query_history_page ORDER BY turn_seq DESC）与基线 history.js:223：
    // /api/read/history 返回倒序分页数组（最新轮次在前），客户端须 reverse 还原为时间正序。
    const turnsData = Array.isArray(resp.data) ? [...resp.data].reverse() : [];
    // 遵守 AGENTS.md：历史快照写入前强制经由已确认消息防消失守卫对账，防止空快照或迟到快照抹除已确认消息
    const reconciled = this.deps.receiptStore.getState().reconcileOwnerTurns(this.getOwnerKey(threadId), turnsData, { knownTurnIds: resp.order ?? null });
    const live = this.deps.liveStore.getState();
    // 遵守产品规范（product-behavior.md 会话任务清单恢复）：缺少 plan 字段不代表清空，明确返回数组才覆写；
    // 若服务端历史页缺省 plan 但本地实时态已有同轮次 plan，则保留已有 plan。
    const prevTurnsById = new Map((live.byThreadId[threadId]?.turns ?? []).map(t => [t.id, t]));
    const mergedWithPlan = reconciled.turns.map(turn => {
      if (turn.plan !== undefined) return turn;
      const prevPlan = prevTurnsById.get(turn.id)?.plan;
      return prevPlan !== undefined ? { ...turn, plan: prevPlan } : turn;
    });
    const { turns: mergedTurns } = applyHydratedBlobsToTurns(mergedWithPlan, this.getThreadHydratedBlobMap(threadId));
    const isClaudeThread = this.paneIdentity.backend === "claude" || threadId.startsWith("claude:");
    // 仅 Claude 维护会话级 sessionPlan；Antigravity / Codex 始终按各自 turn.plan 展示，清空残留 sessionPlan。
    const sessionPlanPatch = isClaudeThread ? (Array.isArray(resp.sessionPlan) ? { sessionPlan: resp.sessionPlan } : {}) : { sessionPlan: null };
    const olderCursor = resp.nextCursor ?? null;
    const shared = { olderCursor, hasOlder: Boolean(olderCursor), hasNewer: false, totalTurns: resp.totalTurns, updatedAt: this.deps.now() };
    if (switchToLiveTail) live.setWindowMode(threadId, { windowMode: "live_tail", ...shared });
    live.ingestTurnsPatch(threadId, { mode: "replace", turns: mergedTurns, order: resp.order, syncState: "live", ...sessionPlanPatch, ...shared });
    this.scheduleDeferredFileChangeHydration(threadId, mergedTurns);
  }

  private setCompactionRecord(threadId: string, patch: Partial<CompactionRecord> & { readonly state: CompactionRecord["state"] }): CompactionRecord {
    const cur = this.getCompactionRecord(threadId);
    const idle = patch.state === "idle";
    const updatedAt = this.deps.now();
    const next: CompactionRecord = {
      threadId,
      state: patch.state,
      receiptId: idle ? null : (patch.receiptId ?? cur.receiptId),
      turnId: patch.turnId !== undefined ? patch.turnId : cur.turnId,
      itemId: patch.itemId !== undefined ? patch.itemId : cur.itemId,
      acknowledged: idle ? false : (patch.acknowledged ?? cur.acknowledged),
      updatedAt,
    };
    this.compactions.set(threadId, next);
    try {
      const activeList = [...this.compactions.values()].filter(e => e.state !== "idle");
      if (activeList.length > 0) this.storage?.setItem(COMPACTION_STORAGE_KEY, JSON.stringify(activeList));
      else this.storage?.removeItem?.(COMPACTION_STORAGE_KEY);
    } catch {}
    this.deps.liveStore.getState().ingestStatus(threadId, { compaction: toStoreCompaction(next, updatedAt), updatedAt });
    return next;
  }

  private applyThreadMetadata(threadId: string, thread: ThreadReadPayload): void {
    const { compaction: rawComp, ...restThread } = thread;
    const updatedAt = this.deps.now();
    const compPatch = rawComp ? { compaction: toStoreCompaction(rawComp, updatedAt) } : {};
    const live = this.deps.liveStore.getState();
    live.ingestThreadMeta(threadId, { ...restThread, ...compPatch, syncState: "live", updatedAt });
    live.ingestStatus(threadId, { status: thread.status ?? null, externalWriter: thread.externalWriter === true, ...compPatch, syncState: "live", updatedAt });
    syncQueueSnapshot(this.deps.liveStore, threadId, thread, { authoritative: true, updatedAt });
    if (!Array.isArray(thread.requests)) return;
    const store = this.deps.receiptStore.getState();
    const { requestsEpoch = null, requestsRevision = null } = thread;
    const meta = { partition: "all" as const, threadId, requestsEpoch, requestsRevision, authEpoch: store.authEpoch };
    store.ingestProtocolRequests(this.getOwnerKey(threadId), thread.requests, meta);
  }

  selectAndLoadThread = async (
    threadId: string,
    opts: { readonly backend?: ConversationBackend; readonly instanceId?: string; readonly signal?: AbortSignal; readonly replaceHistory?: boolean } = {},
  ) => {
    const id = threadId.trim();
    if (!id) return { ok: false, stale: true };
    const prevId = this.paneIdentity.threadId;
    this.paneIdentity = rebindConversationPane(this.paneIdentity, id, { backend: opts.backend, instanceId: opts.instanceId });
    if (this.paneKind === "main") {
      if (prevId !== id) {
        // 切换主会话时清空上一会话的审批/问答缓存及 requestsEpoch 门控，防止跨后端切换（如 Claude -> Codex -> Claude）永久退役实例 epoch。
        this.deps.receiptStore.getState().resetOwnerRequests(this.getOwnerKey(id));
      }
      this.deps.sessionStore.getState().syncFromCoreState({ selectedThreadId: id });
      // 按 v0.1.3 基线还原（UIP-0037 / selection-state.js:40）：主面板选中或切换会话时立即同步地址栏为 #thread=<id>。
      syncThreadHash(id, { replace: opts.replaceHistory === true });
    }
    this.deps.liveStore.getState().touchThread(id);
    return this.reloadThread(id, { signal: opts.signal });
  };

  reloadThread = async (
    rawThreadId?: string | null,
    opts: { readonly skipHistory?: boolean; readonly signal?: AbortSignal; readonly recoveryCurrent?: () => boolean } = {},
  ) => {
    const threadId = (rawThreadId ?? this.paneIdentity.threadId ?? "").trim();
    if (!threadId) return { ok: false, stale: true };
    const fetchHistory = opts.skipHistory !== true && this.deps.liveStore.getState().byThreadId[threadId]?.windowMode !== "detached";
    if (opts.recoveryCurrent && this.activeReads.has("thread")) return { ok: false, stale: true };
    return this.withExclusiveRead("thread", threadId, opts.signal, async ({ signal, isStale }) => {
      try {
        const before = this.deps.liveStore.getState().byThreadId[threadId];
        const usageAtStart = before?.thread?.tokenUsage;
        const histReq = fetchHistory
          ? this.deps.callJson<HistoryReadResponse>("/api/read/history", this.latestHistoryBody(threadId), { signal })
          : Promise.resolve(null);
        const [threadResp, historyResp] = await Promise.all([
          this.deps.callJson<{ readonly thread?: ThreadReadPayload }>("/api/read/thread", { threadId }, { signal }),
          histReq,
        ]);
        if (isStale() || (opts.recoveryCurrent && !opts.recoveryCurrent())) return { ok: false, stale: true };
        // 补偿读取只提交完整且未被新事件超越的快照；历史失败、已切换窗口或新一轮输出均保留现场。
        if (opts.recoveryCurrent) {
          if (fetchHistory && (!Array.isArray(historyResp?.data) || (historyResp.threadId != null && historyResp.threadId !== threadId))) {
            return { ok: false, stale: true };
          }
          if (before?.revisions !== this.deps.liveStore.getState().byThreadId[threadId]?.revisions) return { ok: false, superseded: true };
        }
        const latest = threadResp?.thread;
        if (!latest || latest.id !== threadId) throw new Error("会话返回内容与当前会话不一致");
        // 压缩完成或新的用量通知可能先于旧快照返回；仅保留期间变化的用量，其余元数据正常合并。
        const usageNow = this.deps.liveStore.getState().byThreadId[threadId]?.thread?.tokenUsage;
        this.applyThreadMetadata(threadId, usageNow === usageAtStart ? latest : { ...latest, tokenUsage: usageNow });
        if (historyResp && Array.isArray(historyResp.data)) this.commitLiveTailHistory(threadId, historyResp, false);
        if (!opts.recoveryCurrent && latest.hasUnreadTurn === true && !isThreadSliceActive(this.deps.liveStore.getState().byThreadId[threadId]))
          void this.reportThreadRead(threadId);
        return { ok: true };
      } catch (error) {
        if (isStale()) return { ok: false, stale: true };
        throw error;
      }
    });
  };

  loadOlderHistory = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}) => {
    const id = threadId.trim();
    const cursor = this.deps.liveStore.getState().byThreadId[id]?.olderCursor;
    if (!id || !cursor) return { ok: false, loadedCount: 0, hasOlder: false };
    return this.withExclusiveRead("history-older", id, opts.signal, async ({ signal, isStale }) => {
      const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", { threadId: id, cursor }, { signal });
      if (isStale()) return { ok: false, loadedCount: 0, hasOlder: Boolean(cursor) };
      const olderTurns = Array.isArray(resp?.data) ? [...resp.data].reverse() : [];
      const live = this.deps.liveStore.getState();
      const olderCursor = resp?.nextCursor ?? null;
      const { turns: hydratedOlder } = applyHydratedBlobsToTurns(olderTurns, this.getThreadHydratedBlobMap(id));
      const turns = mergeUniqueTurns(hydratedOlder, live.byThreadId[id]?.turns ?? []);
      const patch = { mode: "replace" as const, turns, olderCursor, hasOlder: Boolean(olderCursor), totalTurns: resp?.totalTurns, updatedAt: this.deps.now() };
      live.ingestTurnsPatch(id, patch);
      this.scheduleDeferredFileChangeHydration(id, hydratedOlder);
      return { ok: true, loadedCount: olderTurns.length, hasOlder: Boolean(olderCursor) };
    });
  };

  loadOlderTurnItems = async (threadId: string, turnId: string, itemCursor: string, meta: Record<string, unknown> = {}) => {
    const id = threadId.trim();
    if (!id || !turnId || !itemCursor) return { ok: false };
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", { threadId: id, turnId, itemCursor, ...meta });
    if (this.isStaleRead(id, epoch, authEpoch)) return { ok: false };
    if (resp?.scope !== "items" || resp.turnId !== turnId || !Array.isArray(resp.data)) throw new Error("会话消息分页归属无效");
    const live = this.deps.liveStore.getState();
    const existing = live.byThreadId[id]?.turns.find(t => t.id === turnId);
    const incoming = resp.data.find(t => t.id === turnId) ?? resp.data[0];
    if (!incoming) return { ok: false };
    const inc: readonly ThreadTurnItem[] = incoming.items;
    const items = existing ? [...inc, ...existing.items.filter(item => !inc.some(x => x.id === item.id))] : inc;
    const { turns: mergedTurnList } = applyHydratedBlobsToTurns(
      [{ ...(existing ?? incoming), ...incoming, id: turnId, items }],
      this.getThreadHydratedBlobMap(id),
    );
    live.ingestTurnsPatch(id, { mode: "upsert", turns: mergedTurnList, updatedAt: this.deps.now() });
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
    const turnId = typeof params.turnId === "string" ? params.turnId.trim() : undefined;
    const turnSeq = nonNegativeInt(params.turnSeq);
    const before = nonNegativeInt(params.before);
    const after = nonNegativeInt(params.after);
    const body = compactFields({ threadId: id, turnId, turnSeq, before, after });
    return this.withExclusiveRead("jump", id, params.signal, async ({ signal, isStale }) => {
      const resp = await this.deps.callJson<TurnsAroundResponse>("/api/read/turnsAround", body, { signal });
      if (isStale()) return { ok: false, mode: "live_tail" as const, anchorTurnId: null, turnsCount: 0 };
      const u = unpackTurnsAround(resp);
      const nextMode: "detached" | "live_tail" = u.hasNewer ? "detached" : "live_tail";
      const live = this.deps.liveStore.getState();
      const meta = { hasOlder: u.hasOlder, hasNewer: u.hasNewer, totalTurns: u.totalTurns, updatedAt: this.deps.now() };
      live.setWindowMode(id, { windowMode: nextMode, anchorTurnId: u.anchorTurnId, anchorTurnSeq: u.anchorTurnSeq, ...meta });
      const rawTurns = nextMode === "live_tail" ? this.deps.receiptStore.getState().reconcileOwnerTurns(this.getOwnerKey(id), u.turns).turns : u.turns;
      const { turns } = applyHydratedBlobsToTurns(rawTurns, this.getThreadHydratedBlobMap(id));
      live.ingestTurnsPatch(id, { mode: "replace", turns, ...meta });
      this.scheduleDeferredFileChangeHydration(id, turns);
      return { ok: true, mode: nextMode, anchorTurnId: u.anchorTurnId, turnsCount: turns.length };
    });
  };

  returnToLiveTail = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}): Promise<{ readonly ok: boolean }> => {
    const id = threadId.trim();
    if (!id) return { ok: false };
    return this.withExclusiveRead("return-tail", id, opts.signal, async ({ signal, isStale }) => {
      const resp = await this.deps.callJson<HistoryReadResponse>("/api/read/history", this.latestHistoryBody(id), { signal });
      if (isStale() || !Array.isArray(resp?.data)) return { ok: false };
      // 仅在服务端有效尾页返回后原子切回 live_tail，防止失败时丢失当前 DETACHED 历史阅读窗口
      this.commitLiveTailHistory(id, resp, true);
      if (this.deps.liveStore.getState().byThreadId[id]?.thread?.hasUnreadTurn === true) void this.reportThreadRead(id);
      return { ok: true };
    });
  };

  hydrateToolOutput = async (threadId: string, input: HydrateToolOutputInput): Promise<HydrateToolOutputResult> => {
    const id = threadId.trim();
    const blobId = input.blobId.trim();
    if (!id || !blobId) throw createLocalApiError("缺少可加载的输出标识", 400);
    const key = `${id}\0${blobId}`;
    const existing = this.inFlightHydrates.get(key);
    if (existing) return existing;
    const epoch = this.paneIdentity.bindingEpoch;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const task = this.deps.callJson<{ readonly content?: string }>("/api/read/hydrateOutput", { threadId: id, blobId }).then(resp => {
      if (this.isStaleRead(id, epoch, authEpoch)) return { hydrated: false, stale: true };
      if (typeof resp?.content !== "string") throw new Error("服务端未返回有效的完整输出内容");
      this.hydratedBlobs.set(key, resp.content);
      const slice = this.deps.liveStore.getState().byThreadId[id];
      if (!slice) return { hydrated: false, stale: true };
      for (const turn of input.turnId ? slice.turns.filter(t => t.id === input.turnId) : slice.turns) {
        const updated = applyHydratedContent(turn, input, resp.content);
        if (!updated) continue;
        this.deps.liveStore.getState().ingestTurnsPatch(id, { mode: "upsert", turns: [updated], updatedAt: this.deps.now() });
        return { hydrated: true, content: resp.content, turnId: updated.id, itemId: input.itemId };
      }
      return { hydrated: false, content: resp.content };
    });
    this.inFlightHydrates.set(key, task);
    try {
      return await task;
    } finally {
      if (this.inFlightHydrates.get(key) === task) this.inFlightHydrates.delete(key);
    }
  };

  private hasUnreadState(threadId: string): boolean {
    const liveUnread = this.deps.liveStore.getState().byThreadId[threadId]?.thread?.hasUnreadTurn;
    if (typeof liveUnread === "boolean") return liveUnread;
    const sidebar = this.deps.sessionStore.getState().sidebar;
    if (!sidebar) return false;
    const matchUnread = (item: { readonly id?: string; readonly hasUnreadTurn?: boolean | null; readonly unread?: boolean } | null | undefined) =>
      item?.id === threadId && (item.hasUnreadTurn === true || item.unread === true);
    if ((sidebar.threads ?? []).some(matchUnread) || (sidebar.pinned ?? []).some(matchUnread)) return true;
    return (sidebar.projects ?? []).some(project => (project.threads ?? []).some(matchUnread));
  }

  reportThreadRead = async (threadId: string, opts: ReportReadOptions = {}): Promise<{ readonly reported: boolean; readonly suppressed: boolean }> => {
    const id = threadId.trim();
    if (!id) return { reported: false, suppressed: true };
    const slice = this.deps.liveStore.getState().byThreadId[id];
    const mode = slice?.windowMode ?? "live_tail";
    const isReadOnly =
      this.deps.transport.isReadOnly?.(id) === true || this.deps.sessionStore.getState().readOnly === true || this.paneIdentity.capabilities.readOnly;
    // DETACHED 历史窗口严禁上报已读，避免浏览旧历史误消最新未读红点
    const pageHidden = opts.pageHidden ?? (typeof document !== "undefined" && document.hidden === true);
    const manuallyMarkedUnread = Boolean(opts.manuallyMarkedUnread);
    if (!opts.force && shouldSuppressReadReport({ windowMode: mode, isDetached: mode === "detached", isReadOnly, pageHidden, manuallyMarkedUnread })) {
      return { reported: false, suppressed: true };
    }
    // 按 v0.1.3 基线还原（UIP-0304 / session-reader.ts:2228-2239）：仅在会话存在未读且非执行中时提交 /api/action/markRead，并以 inFlightMarkReads 并发去重，杜绝高频请求风暴。
    if (!opts.force && (!this.hasUnreadState(id) || isThreadSliceActive(slice))) {
      return { reported: false, suppressed: true };
    }
    const existing = this.inFlightMarkReads.get(id);
    if (existing) return existing;
    let task!: Promise<{ readonly reported: boolean; readonly suppressed: boolean }>;
    task = (async (): Promise<{ readonly reported: boolean; readonly suppressed: boolean }> => {
      try {
        await this.deps.callJson("/api/action/markRead", { threadId: id }, { idempotencyKey: createIdempotencyKey(this.deps.transport) });
        if (this.deps.liveStore.getState().byThreadId[id]?.thread?.hasUnreadTurn !== false) {
          this.deps.liveStore.getState().ingestThreadMeta(id, { hasUnreadTurn: false, updatedAt: this.deps.now() });
        }
        return { reported: true, suppressed: false };
      } catch {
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
    this.deps.liveStore.getState().ingestThreadMeta(id, { hasUnreadTurn: true, updatedAt: this.deps.now() });
    return true;
  };

  submitMessageEdit = async (input: MessageEditInput): Promise<MessageEditOutcome> => {
    const id = assertThreadWritable(this.deps, input.threadId, "当前会话不允许编辑消息");
    if (!this.paneIdentity.capabilities.canEditMessages) throw createLocalApiError("当前面板不允许编辑消息", 403);
    if (isThreadSliceActive(this.deps.liveStore.getState().byThreadId[id]) || this.getCompactionRecord(id).state !== "idle") {
      throw createLocalApiError("会话正在执行或压缩中，无法编辑历史消息", 409);
    }
    const ownerKey = this.getOwnerKey(id);
    const store = this.deps.receiptStore.getState();
    const authEpoch = store.authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const clientUserMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
    store.setPending(ownerKey, { clientMessageId: clientUserMessageId, receiptId, threadId: id, action: "editMessage", state: "sending", authEpoch });
    store.setActivity(ownerKey, { busy: true, sending: true }, authEpoch);
    const fail = (status: "pending" | "unknown" | "failed", error?: string): MessageEditOutcome => {
      if (status === "failed") this.deps.receiptStore.getState().clearPending(ownerKey, clientUserMessageId);
      else this.deps.receiptStore.getState().updatePendingState(ownerKey, clientUserMessageId, { state: "unknown", error: error ?? null }, authEpoch);
      return { status, receiptId, clientUserMessageId, error };
    };
    const { turnId, messageId, prompt, quotes, historyHead, model, reasoningEffort } = input;
    const body = { threadId: id, turnId, messageId, prompt, clientUserMessageId, ...compactFields({ quotes, historyHead, model, reasoningEffort }) };
    try {
      type EditRes = { readonly turnId?: string; readonly messageId?: string };
      const env = await this.deps.callJson<ReceiptEnvelope<EditRes>>("/api/action/editMessage", body, { idempotencyKey: receiptId });
      const state = normalizeReceiptEnvelopeState(env);
      if (state !== "completed") return fail(state, env.result?.message);
      const res = env.result;
      store.removeConfirmedMessages(ownerKey, [messageId]);
      const nextTurnId = res?.turnId ?? turnId;
      const nextMsgId = res?.messageId ?? null;
      store.recordConfirmedMessage(
        ownerKey,
        { clientMessageId: clientUserMessageId, threadId: id, turnId: nextTurnId, messageId: nextMsgId, status: "confirmed", text: prompt },
        authEpoch,
      );
      store.clearPending(ownerKey, clientUserMessageId);
      return { status: "completed", receiptId, clientUserMessageId, turnId: res?.turnId ?? null, messageId: nextMsgId };
    } catch (rawError) {
      const err = toApiError(rawError, "编辑重发失败");
      return fail(classifyOperationErrorState(err), err.message);
    } finally {
      this.deps.receiptStore.getState().setActivity(ownerKey, { busy: false, sending: false }, authEpoch);
    }
  };

  forkThreadAtTurn = async (threadId: string, turnId: string | null = null): Promise<ForkThreadOutcome> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不支持分支");
    const slice = this.deps.liveStore.getState().byThreadId[id];
    const owner = this.deps.receiptStore.getState().owners[this.getOwnerKey(id)];
    const isAgy = slice?.thread?.backend === "antigravity" || /^(?:antigravity|agy):/.test(id);
    // AGY session/fork 由独立 ACP 从磁盘快照分支：运行中、被动唤醒、压缩中或存在待审批问答时禁止分支
    const waiting = normalizeThreadStatusType(slice?.status ?? slice?.thread?.status) === "waiting";
    const hasPendingReq = (owner?.approvals.length ?? 0) > 0 || (owner?.questions.length ?? 0) > 0;
    const compactBusy = this.getCompactionRecord(id).state !== "idle";
    const agyBusy = isThreadSliceActive(slice) || waiting || Boolean(slice?.thread?.passiveActiveTurnId) || compactBusy || hasPendingReq;
    if (isAgy && agyBusy) throw createLocalApiError("当前 Antigravity 会话正在执行、压缩或等待确认，暂不可分支", 409);
    const receiptId = createIdempotencyKey(this.deps.transport);
    try {
      const body = { threadId: id, ...(turnId ? { turnId } : {}) };
      const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/forkThread", body, { idempotencyKey: receiptId });
      const state = normalizeReceiptEnvelopeState(env);
      if (state !== "completed") return { status: state, receiptId, error: env.result?.message };
      const res = env.result;
      const targetId = typeof res?.threadId === "string" ? res.threadId.trim() : "";
      const valid =
        res?.ok === true && res.status === "created" && res.sourceThreadId === id && targetId !== "" && targetId !== id && res.conversationId === targetId;
      if (!valid) return { status: "unknown", receiptId, error: "分支回执不完整或身份不匹配，请核对原请求，不要重复创建" };
      const warning = [res.warning, res.permissionWarning].filter(v => typeof v === "string" && v).join("；");
      return { status: "created", receiptId, threadId: targetId, ...(warning ? { warning } : {}) };
    } catch (rawError) {
      const err = toApiError(rawError, "创建分支失败");
      return { status: classifyOperationErrorState(err) === "failed" ? "failed" : "unknown", receiptId, error: err.message };
    }
  };

  getCompactionRecord = (threadId: string): CompactionRecord =>
    this.compactions.get(threadId) ?? { threadId, state: "idle", receiptId: null, turnId: null, itemId: null, acknowledged: false, updatedAt: 0 };

  private applyCompactionEnvelope(threadId: string, receiptId: string, env: ReceiptEnvelope<Record<string, unknown>>): CompactionRecord {
    const cur = this.getCompactionRecord(threadId);
    if (cur.receiptId && cur.receiptId !== receiptId) return cur;
    const state = normalizeReceiptEnvelopeState(env);
    if (state === "failed" || (state === "completed" && env.result?.deliveryState === "queued")) return this.setCompactionRecord(threadId, { state: "idle" });
    if (state !== "completed") return this.setCompactionRecord(threadId, { state: state === "pending" ? "pending" : "unknown" });
    const comp = env.result?.compaction as { readonly state?: string; readonly turnId?: string | null; readonly itemId?: string | null } | undefined;
    const nextState: CompactionRecord["state"] = comp?.state === "running" ? "running" : comp?.state === "idle" ? "idle" : "pending";
    const patch = { state: nextState, acknowledged: true, turnId: comp?.turnId ?? cur.turnId, itemId: comp?.itemId ?? cur.itemId };
    return this.setCompactionRecord(threadId, patch);
  }

  triggerCompaction = async (threadId: string, choice: { readonly model?: string; readonly reasoningEffort?: string } = {}): Promise<CompactionRecord> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不允许触发上下文压缩");
    const existing = this.getCompactionRecord(id);
    if (existing.state !== "idle") return existing;
    const epoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    this.setCompactionRecord(id, { state: "pending", receiptId, turnId: null, itemId: null, acknowledged: false });
    try {
      const body = { threadId: id, ...compactFields({ model: choice.model, reasoningEffort: choice.reasoningEffort }) };
      const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/compact", body, { idempotencyKey: receiptId });
      if (epoch !== this.deps.receiptStore.getState().authEpoch) return this.getCompactionRecord(id);
      return this.applyCompactionEnvelope(id, receiptId, env);
    } catch (rawError) {
      if (epoch !== this.deps.receiptStore.getState().authEpoch) return this.getCompactionRecord(id);
      if (classifyOperationErrorState(rawError) === "failed") {
        this.setCompactionRecord(id, { state: "idle", turnId: null, itemId: null });
        throw rawError;
      }
      return this.setCompactionRecord(id, { state: "unknown" });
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
      return this.applyCompactionEnvelope(id, cur.receiptId, env);
    } catch {
      if (this.compactions.get(id) !== cur) return this.getCompactionRecord(id);
      return cur.state === "pending" && !cur.acknowledged ? this.setCompactionRecord(id, { state: "unknown" }) : cur;
    }
  };

  manuallyUnlockCompaction = (threadId: string): boolean => {
    const id = threadId.trim();
    if (!id || this.getCompactionRecord(id).state === "idle") return false;
    this.setCompactionRecord(id, { state: "idle" });
    return true;
  };

  dispose = (): void => {
    this.disposed = true;
    for (const ctrl of this.activeReads.values()) ctrl.abort(new DOMException("会话控制器已释放", "AbortError"));
    this.activeReads.clear();
    this.inFlightHydrates.clear();
    this.hydratedBlobs.clear();
    this.inFlightMarkReads.clear();
  };
}

export type ConversationController = ConversationControllerRuntime;

export function createConversationController(options: ConversationControllerOptions): ConversationController {
  return new ConversationControllerRuntime(options);
}
