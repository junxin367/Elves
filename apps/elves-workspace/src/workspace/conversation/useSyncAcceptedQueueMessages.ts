import { useEffect, useLayoutEffect } from "react";
import { type ReceiptOwnerKey, type ThreadQueueMessage, workspaceStores } from "../../stores";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * 用户要求（2026-12-23）：Claude 引导取得原生受理证据（accepted）后立即从排队区移除并在正文显示，不等 CLI 真正读到。
 * 在绘制前将 live store 队列快照中的 accepted 行同步登记进本面板已确认展示池，保证刷新、切回缓存会话或另一端打开均无闪烁、不凭空消失；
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
    if (!messages.some(msg => msg.remoteDeliveryState === "accepted" && msg.action !== "compact")) return;
    workspaceStores.receipt.getState().recordAcceptedQueueMessages(ownerKey, threadId, messages, authEpoch);
  }, [authEpoch, messages, ownerKey, threadId]);
}
