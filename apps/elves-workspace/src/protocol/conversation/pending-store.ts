import { recoveryStorageMessage } from "../../../../../assets/harness/recovery-store.js";
import { recoveryStore } from "../core/stores";
import { pending, validSkillSelection } from "./pending-state";
import { allReceipts, installReceipt, removeReceipt } from "./receipt-registry";
import { receiptBelongsHere, receiptNotice, receiptStorageKey } from "./receipt-context";
import { goalComposerAction, goalComposerRecoveries, hydrateGoalComposerRecord } from "../goal/state";
import { queuedEditActions } from "../queue/state";

// 按 6072e9be6 恢复（LP-0008）：旧位置 assets/harness/features/goal/composer.js:20-53 & assets/harness/features/conversation/pending-store.js:72
export const PENDING_STORE_REQUIRED_HOST_HOOKS = Object.freeze(["getRecoveryScope", "goalComposerStorageRecord", "validGoalComposerDraft"] as const);

export function validGoalComposerDraft(value?: any): boolean {
  return (
    typeof value?.text === "string" &&
    Array.isArray(value.skills) &&
    validSkillSelection(value.skills) &&
    Array.isArray(value.attachments) &&
    typeof value.goalMode === "string" &&
    /^[a-zA-Z0-9-]{1,100}$/.test(value.goalMode)
  );
}

export function goalComposerStorageRecord(record?: any): any {
  if (record?.recoveryRef) {
    const { draft, scheduledMessageData, ...metadata } = record;
    const { images, files, ...payload } = record.payload || {};
    return { ...metadata, payload };
  }
  if (!goalComposerAction(record?.action, record?.payload) || !validGoalComposerDraft(record.draft)) return record;
  let imageIndex = 0;
  return {
    ...record,
    draft: {
      ...record.draft,
      attachments: record.draft.attachments.map((entry: any) => {
        if (!["inline", "staged-image"].includes(entry.kind)) return entry;
        const index = imageIndex++;
        const image = record.payload.images?.[index];
        if (entry.kind !== "inline") return entry;
        if (!image || image.dataUrl !== entry.dataUrl) return entry;
        const { dataUrl, ...metadata } = entry;
        return { ...metadata, goalImageIndex: index };
      }),
    },
  };
}

let pendingStoreHooks: any = {
  recoveryScope: null,
  goalComposerStorageRecord,
  validGoalComposerDraft,
};
export function registerPendingStoreHooks(hooks: any = {}): void {
  pendingStoreHooks = { ...pendingStoreHooks, ...hooks };
}
export function getPendingStoreHooks(): Readonly<Record<string, any>> {
  return pendingStoreHooks;
}
export function createWorkspacePendingStoreHostHooks(deps: { readonly getRecoveryScope: () => string | null }): {
  readonly getRecoveryScope: () => string | null;
  readonly goalComposerStorageRecord: typeof goalComposerStorageRecord;
  readonly validGoalComposerDraft: typeof validGoalComposerDraft;
} {
  return {
    getRecoveryScope: () => deps.getRecoveryScope(),
    goalComposerStorageRecord,
    validGoalComposerDraft,
  };
}
const getRecoveryScope = () => pendingStoreHooks.getRecoveryScope?.() ?? pendingStoreHooks.recoveryScope ?? null;
const resolveGoalComposerStorageRecord = (record?: any) =>
  typeof pendingStoreHooks.goalComposerStorageRecord === "function" ? pendingStoreHooks.goalComposerStorageRecord(record) : goalComposerStorageRecord(record);
const resolveValidGoalComposerDraft = (draft?: any) =>
  typeof pendingStoreHooks.validGoalComposerDraft === "function" ? pendingStoreHooks.validGoalComposerDraft(draft) : validGoalComposerDraft(draft);

// 从会话存储恢复未完成的写操作回执；校验失败时记为无效，交由恢复流程提示用户。
export function restoreStoredPending(): any {
  try {
    const raw: any = JSON.parse(sessionStorage.getItem(receiptStorageKey) || "null");
    for (const entry of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const stored: any = hydrateGoalComposerRecord(entry);
      if (stored && receiptBelongsHere(stored))
        installReceipt(
          typeof stored.id === "string" &&
            /^[a-zA-Z0-9-]{1,100}$/.test(stored.id) &&
            (stored.action === "forkThread"
              ? typeof stored.payload?.threadId === "string" && (stored.payload.turnId == null || typeof stored.payload.turnId === "string")
              : stored.action === "reorderQueued"
                ? typeof stored.payload?.threadId === "string" &&
                  Array.isArray(stored.payload.messageIds) &&
                  Array.isArray(stored.payload.expectedMessageIds) &&
                  stored.payload.messageIds.length > 0 &&
                  stored.payload.messageIds.length === stored.payload.expectedMessageIds.length &&
                  new Set<any>(stored.payload.messageIds).size === stored.payload.messageIds.length &&
                  stored.payload.messageIds.every((id: any) => typeof id === "string" && stored.payload.expectedMessageIds.includes(id))
                : queuedEditActions.has(stored.action)
                  ? typeof stored.payload?.editId === "string" && typeof stored.payload?.threadId === "string"
                  : ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued", "withdrawScheduledMessage"].includes(stored.action)
                    ? typeof stored.payload?.threadId === "string" &&
                      typeof stored.payload?.messageId === "string" &&
                      (stored.action !== "withdrawScheduledMessage" || Number.isSafeInteger(stored.payload.expectedUpdatedAtMs))
                    : stored.action === "setPermissions"
                      ? typeof stored.payload?.threadId === "string"
                      : ["send", "create", "editMessage", "setGoal"].includes(stored.action) &&
                        typeof stored.payload?.prompt === "string" &&
                        validSkillSelection(stored.payload.skills, { allowUnresolved: false }) &&
                        (stored.action !== "setGoal" || (stored.payload.goalMode === true && typeof stored.payload.threadId === "string")) &&
                        (stored.payload.goalMode !== true ||
                          (goalComposerAction(stored.action, stored.payload) &&
                            (resolveValidGoalComposerDraft(stored.draft) || typeof stored.recoveryRef === "string"))))
            ? stored
            : { id: stored.id, payload: stored.payload, deviceId: stored.deviceId, invalid: true },
        );
    }
  } catch {
    installReceipt({ invalid: true });
  }
}
export function savePending(value?: any, previous: any = pending): any {
  if (value && !Number.isFinite(value.time)) value.time = Date.now();
  // 只改动指定请求。保留单条旧格式；同页多会话并发时保存所有回执，不让后一条覆盖前一条。
  const id: any = value ? value.id : previous?.id;
  const remaining: any = allReceipts().filter((r: any) => r.id !== id);
  if (value) remaining.push(value);
  try {
    const entries: any = remaining.map(resolveGoalComposerStorageRecord);
    if (entries.length) sessionStorage.setItem(receiptStorageKey, JSON.stringify(entries.length === 1 ? entries[0] : entries));
    else sessionStorage.removeItem(receiptStorageKey);
  } catch (error: any) {
    if (value && !value.recoveryRef) throw new Error(recoveryStorageMessage(error, true));
    if (!value && previous) receiptNotice(previous, "无法清理浏览器回执记录，重新打开页面后可能仍需人工核对。", true);
  }
  if (value) installReceipt(value);
  else {
    const scope: any = previous?.recoveryScope || getRecoveryScope();
    if (previous?.recoveryRef && scope) void recoveryStore.remove(scope, "active", previous.recoveryRef).catch(() => {});
    if (previous?.recoveryRef && scope && ![...goalComposerRecoveries.values()].some((record: any) => record.id === previous.id))
      void recoveryStore.remove(scope, "pending", previous.recoveryRef).catch(() => {});
    removeReceipt(previous);
  }
}
