import { sendSyncSatisfied } from "../../protocol/composer/send-state";
import {
  MAIN_RECEIPT_OWNER_KEY,
  type ReceiptOwnerKey,
  type ReceiptStoreHook,
  type ThreadLiveStoreHook,
  type useSessionStore,
  isThreadSliceActive,
} from "../../stores";
import { buildReceiptTargetKey } from "../../stores/receiptStore";
import type { PersistedDraftRecord } from "../conversation/composerModelHelpers";
import type { ComposerDraftPayload } from "./composerController";

export interface ActiveSendSyncEntry {
  readonly lockKey: string;
  readonly ownerKey: ReceiptOwnerKey;
  receiptId: string;
  targetKey: string;
  threadId: string | null;
  readonly clientUserMessageId: string;
  turnId: string | null;
  creating: boolean;
  readonly authEpoch: number;
  /**
   * 用户要求发送处理期间按钮不得回闪未发送状态：
   * - "sending"：HTTP 请求在途或 202 pending 轮询等待受理，草稿尚未清空，禁止实时流提前释放活动锁；
   * - "syncing"：服务端已确认受理且已同步清空草稿，仅等待会话视图同步到执行态或本轮消息，允许 sendSyncSatisfied 提前释放。
   */
  phase: "sending" | "syncing";
  awaitingPendingReceipt: boolean;
  released: boolean;
  releaseActivity: () => void;
}

export interface SubmittedDraftClearParams {
  readonly ownerKey: ReceiptOwnerKey;
  readonly action: string;
  readonly threadId: string | null;
  readonly creating: boolean;
  readonly submittedDraft?: Partial<ComposerDraftPayload> | null;
  readonly stalePreSendDraft?: PersistedDraftRecord | null;
}

export type SubmittedDraftClearListener = (params: SubmittedDraftClearParams) => void;

export function buildComposerSubmitLockKey(ownerKey: ReceiptOwnerKey, targetKey: string): string {
  return ownerKey === MAIN_RECEIPT_OWNER_KEY && targetKey ? `${ownerKey}::${targetKey}` : ownerKey;
}

function buildPendingSyncMapKey(ownerKey: ReceiptOwnerKey, receiptId: string): string {
  return `pending::${ownerKey}::${receiptId}`;
}

export interface ComposerSendSyncTrackerDeps {
  readonly receiptStore: ReceiptStoreHook;
  readonly liveStore: ThreadLiveStoreHook;
  readonly sessionStore: typeof useSessionStore;
}

/**
 * 集中管理发送活动令牌（TargetActivity "send"）的生命周期、两阶段门控与慢回执保活：
 * 1. 严格区分 "sending"（未清草稿）与 "syncing"（已受理清草稿），阻断早到 turn/started 或流式帧误杀在途发送态；
 * 2. 新建会话采用先挂新目标再卸旧目标（Make-Before-Break）原子交接，消除跨异步清理的未发送空窗；
 * 3. HTTP 202 pending 期间保活发送态，并通过 receiptStore 订阅守卫在转 unknown/failed/换授权/清除时自动释放防死锁。
 */
export class ComposerSendSyncTracker {
  private readonly deps: ComposerSendSyncTrackerDeps;
  private readonly entries = new Map<string, ActiveSendSyncEntry>();
  private readonly clearListeners = new Set<SubmittedDraftClearListener>();
  private readonly unsubscribeReceipt: () => void;

  constructor(deps: ComposerSendSyncTrackerDeps) {
    this.deps = deps;
    this.unsubscribeReceipt = this.deps.receiptStore.subscribe(state => {
      for (const [mapKey, entry] of [...this.entries.entries()]) {
        if (!entry.awaitingPendingReceipt) continue;
        if (entry.released) {
          this.entries.delete(mapKey);
          continue;
        }
        const pending = state.findPendingByReceiptId(entry.ownerKey, entry.receiptId);
        const stillInFlightPending =
          state.authEpoch === entry.authEpoch && Boolean(pending) && pending?.receiptId === entry.receiptId && pending?.state === "sending";
        if (!stillInFlightPending) {
          this.releaseEntry(entry);
        }
      }
    });
  }

  subscribeSubmittedDraftClear = (listener: SubmittedDraftClearListener): (() => void) => {
    this.clearListeners.add(listener);
    return () => {
      this.clearListeners.delete(listener);
    };
  };

  notifySubmittedDraftClear(params: SubmittedDraftClearParams, hook?: SubmittedDraftClearListener): void {
    hook?.(params);
    for (const listener of [...this.clearListeners]) {
      listener(params);
    }
  }

  begin(params: {
    readonly lockKey: string;
    readonly ownerKey: ReceiptOwnerKey;
    readonly receiptId: string;
    readonly targetKey: string;
    readonly threadId: string | null;
    readonly clientUserMessageId: string;
    readonly creating: boolean;
    readonly authEpoch: number;
  }): ActiveSendSyncEntry {
    const existing = this.entries.get(params.lockKey);
    if (existing && !existing.released) {
      this.releaseEntry(existing);
    }
    const releaseActivity = this.deps.receiptStore.getState().beginTargetActivity(params.ownerKey, params.targetKey, "send", params.authEpoch);
    const entry: ActiveSendSyncEntry = {
      lockKey: params.lockKey,
      ownerKey: params.ownerKey,
      receiptId: params.receiptId,
      targetKey: params.targetKey,
      threadId: params.threadId,
      clientUserMessageId: params.clientUserMessageId,
      turnId: null,
      creating: params.creating,
      authEpoch: params.authEpoch,
      phase: "sending",
      awaitingPendingReceipt: false,
      released: false,
      releaseActivity,
    };
    this.entries.set(params.lockKey, entry);
    return entry;
  }

  /** 新建会话受理后切视图前先挂上新 threadId 活动令牌，切完视图后立即释放原新建页令牌（UI-026 零残留 + 零跨 await 空窗）。 */
  beginCreatedTargetHandover(entry: ActiveSendSyncEntry | undefined, createdThreadId: string | null): () => void {
    const tid = (createdThreadId ?? "").trim();
    if (!entry || entry.released || !entry.creating || !tid) return () => {};
    const store = this.deps.receiptStore.getState();
    if (store.authEpoch !== entry.authEpoch) return () => {};
    const nextTargetKey = buildReceiptTargetKey({ threadId: tid });
    const releaseNew = store.beginTargetActivity(entry.ownerKey, nextTargetKey, "send", entry.authEpoch);
    const releaseOld = entry.releaseActivity;
    entry.targetKey = nextTargetKey;
    entry.threadId = tid;
    entry.creating = false;
    entry.releaseActivity = () => {
      releaseOld();
      releaseNew();
    };
    let completed = false;
    return () => {
      if (completed) return;
      completed = true;
      if (entry.released) {
        releaseOld();
        releaseNew();
        return;
      }
      entry.releaseActivity = releaseNew;
      releaseOld();
    };
  }

  /** 直发/新建/目标受理且已清空草稿后，核对会话视图同步状态；未到位时转入 syncing 阶段等待同步任务完成。 */
  async syncAfterAccepted(params: {
    readonly entry: ActiveSendSyncEntry | undefined;
    readonly action: string;
    readonly threadId: string | null;
    readonly turnId: string | null;
    readonly isQueued: boolean;
    readonly authEpoch: number;
    readonly syncTask?: unknown;
    readonly reloadThread?: (threadId: string) => Promise<unknown> | unknown;
  }): Promise<void> {
    const { entry, action, threadId: tid, turnId, isQueued, authEpoch } = params;
    if (!entry || entry.released || isQueued || !tid) return;
    if (action !== "send" && action !== "create" && action !== "setGoal") return;
    const store = this.deps.receiptStore.getState();
    if (store.authEpoch !== authEpoch) return;
    if (turnId) entry.turnId = turnId;
    if (entry.creating) {
      const finish = this.beginCreatedTargetHandover(entry, tid);
      finish();
    }
    const selectedId = entry.ownerKey === MAIN_RECEIPT_OWNER_KEY ? this.deps.sessionStore.getState().selectedThreadId : tid;
    const slice = this.deps.liveStore.getState().byThreadId[tid];
    const alreadySynced = Boolean(
      slice &&
        sendSyncSatisfied(
          { threadId: tid, turnId: entry.turnId, clientUserMessageId: entry.clientUserMessageId },
          {
            creating: false,
            selectedId,
            thread: slice.thread,
            turns: new Map(slice.turns.map(t => [t.id, t])),
            active: isThreadSliceActive(slice),
          },
        ),
    );
    if (alreadySynced) {
      this.releaseEntry(entry);
      return;
    }
    const task = params.syncTask ?? (typeof params.reloadThread === "function" ? params.reloadThread(tid) : undefined);
    if (!task) return;
    entry.phase = "syncing";
    this.deps.receiptStore.getState().setTargetActivityPhase(entry.ownerKey, entry.targetKey, "syncing", authEpoch);
    await Promise.resolve(task).catch(() => {});
  }

  /** HTTP 返回 202 pending 时将活动锁移交后台轮询保活，防止未清草稿前提前回闪未发送态。 */
  retainForPendingReceipt(entry: ActiveSendSyncEntry | undefined): boolean {
    if (!entry || entry.released || !entry.receiptId) return false;
    const st = this.deps.receiptStore.getState();
    const pending = st.findPendingByReceiptId(entry.ownerKey, entry.receiptId);
    if (st.authEpoch !== entry.authEpoch || !pending || pending.receiptId !== entry.receiptId || pending.state !== "sending") {
      return false;
    }
    entry.awaitingPendingReceipt = true;
    if (this.entries.get(entry.lockKey) === entry) {
      this.entries.delete(entry.lockKey);
    }
    this.entries.set(buildPendingSyncMapKey(entry.ownerKey, entry.receiptId), entry);
    return true;
  }

  /** 慢回执确认完成（轮询或实时流命中）时先领管活动锁，确保先清草稿与过渡 syncing 后再释放。 */
  claimPendingEntry(ownerKey: ReceiptOwnerKey, receiptId: string | null | undefined): ActiveSendSyncEntry | undefined {
    const id = (receiptId ?? "").trim();
    if (!id) return undefined;
    const key = buildPendingSyncMapKey(ownerKey, id);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    entry.awaitingPendingReceipt = false;
    return entry;
  }

  finalizeSubmit(lockKey: string, entry: ActiveSendSyncEntry): void {
    if (entry.awaitingPendingReceipt && !entry.released) {
      if (this.entries.get(lockKey) === entry) {
        this.entries.delete(lockKey);
      }
      return;
    }
    this.releaseEntry(entry);
  }

  releaseEntry(entry: ActiveSendSyncEntry | undefined): void {
    if (!entry) return;
    for (const [k, candidate] of this.entries.entries()) {
      if (candidate === entry) this.entries.delete(k);
    }
    if (entry.released) return;
    entry.awaitingPendingReceipt = false;
    entry.released = true;
    entry.releaseActivity();
  }

  migrateThread(ownerKey: ReceiptOwnerKey, newThreadId: string, turnId?: string | null): boolean {
    const trimmed = newThreadId.trim();
    if (!trimmed) return false;
    let entry = this.entries.get(ownerKey);
    if (!entry) {
      for (const candidate of this.entries.values()) {
        if (candidate.ownerKey === ownerKey && !candidate.released && (candidate.creating || !candidate.threadId)) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return false;
    entry.threadId = trimmed;
    entry.creating = false;
    if (typeof turnId === "string" && turnId) entry.turnId = turnId;
    return true;
  }

  tryReleaseSendSync(threadId: string, opts: { readonly selectedId?: string | null; readonly creating?: boolean } = {}): boolean {
    const targetId = threadId.trim();
    if (!targetId) return false;
    const slice = this.deps.liveStore.getState().byThreadId[targetId];
    if (!slice) return false;
    const selectedId = opts.selectedId !== undefined ? opts.selectedId : this.deps.sessionStore.getState().selectedThreadId;
    const turnsMap = new Map(slice.turns.map(t => [t.id, t]));
    const active = isThreadSliceActive(slice);
    let releasedAny = false;
    for (const entry of [...this.entries.values()]) {
      // 关键门控：仅已受理并清空草稿后的 syncing 阶段才允许提前释放，杜绝 HTTP 在途或 202 pending 期间被早到 turn/started 误杀。
      if (entry.released || entry.phase !== "syncing" || entry.threadId !== targetId) continue;
      if (this.deps.receiptStore.getState().authEpoch !== entry.authEpoch) continue;
      const satisfied = sendSyncSatisfied(
        { threadId: targetId, turnId: entry.turnId, clientUserMessageId: entry.clientUserMessageId },
        {
          creating: opts.creating === true || entry.creating,
          selectedId: entry.ownerKey === MAIN_RECEIPT_OWNER_KEY ? selectedId : targetId,
          thread: slice.thread,
          turns: turnsMap,
          active,
        },
      );
      if (satisfied) {
        this.releaseEntry(entry);
        releasedAny = true;
      }
    }
    return releasedAny;
  }

  dispose(): void {
    this.unsubscribeReceipt();
    this.clearListeners.clear();
    for (const entry of [...this.entries.values()]) {
      this.releaseEntry(entry);
    }
    this.entries.clear();
  }
}
