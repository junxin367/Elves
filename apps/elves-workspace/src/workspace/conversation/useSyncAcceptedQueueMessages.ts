import { useEffect, useLayoutEffect } from "react";
import { type ReceiptOwnerKey, type ThreadQueueMessage, isThreadSliceActive, workspaceStores } from "../../stores";
import { isReturnedPausedQueueMessage } from "../../stores/receiptStore";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * 用户要求（2026-12-23）：Claude 引导取得原生受理证据（accepted）后立即从排队区移除并在正文显示，不等 CLI 真正读到。
 * 阶段 0.6-4：同时在队列快照出现退回排队区的暂停/待核对项（或空闲会话的普通排队退回项）时同步清除对应未生效的 pendingSteering 正文占位，防止同时出现在正文与排队区；
 * 仅消费 live store 数据，不读取展示缓存。
 */
export function useSyncAcceptedQueueMessages(
  ownerKey: ReceiptOwnerKey,
  threadId: string | null | undefined,
  messages: readonly ThreadQueueMessage[] | null | undefined,
  authEpoch?: number,
): void {
  useIsomorphicLayoutEffect(() => {
    if (!threadId || !messages?.length) return;
    const receipt = workspaceStores.receipt.getState();
    const slice = workspaceStores.threadLive.getState().byThreadId[threadId];
    const includePlainQueued = Boolean(slice && !isThreadSliceActive(slice));
    if (messages.some(msg => isReturnedPausedQueueMessage(msg) || (includePlainQueued && msg.remoteDeliveryState !== "accepted" && msg.action !== "compact"))) {
      receipt.clearReturnedPendingSteerings(ownerKey, threadId, messages, { includePlainQueued });
    }
    if (messages.some(msg => msg.remoteDeliveryState === "accepted" && msg.action !== "compact")) {
      receipt.recordAcceptedQueueMessages(ownerKey, threadId, messages, authEpoch);
    }
  }, [authEpoch, messages, ownerKey, threadId]);
}
