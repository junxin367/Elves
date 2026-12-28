import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ScrollAnchorController } from "./scrollAnchor";
import type { TranscriptAnchorExecutor } from "./transcriptAnchorExecutor";

export const INITIAL_CLAMP_MIN_ITEMS = 9;

/**
 * 池外新会话挂载首帧渐进 `overscan` 限流控制器：
 * - 首帧（`itemsCount >= 9` 且显式指定 `initialOverscan < overscan`）仅渲染 `initialOverscan`（通常为 1，视口上下各 1 行防边缘露白），将首帧 DOM 构建与同步测量削减约 70%；
 * - 待首帧 `useLayoutEffect` 完成滚底或离底快照恢复并锁定 `anchorExecutor.syncBaseline()` 后，于下一动画帧平滑扩回完整 `overscan`（6），由 W1 `ResizeObserver` 零位移吸收屏外行高变化。
 */
export function useProgressiveOverscan(params: {
  readonly overscan: number;
  readonly initialOverscan?: number;
  readonly active: boolean;
  readonly itemsCount: number;
  readonly sessionKey: string | null;
  readonly didInitialPositionRef: { readonly current: boolean };
  readonly pendingRestoreRef: { readonly current: unknown };
  readonly anchorExecutor: TranscriptAnchorExecutor;
}): number {
  const { overscan, initialOverscan, active, itemsCount, sessionKey, didInitialPositionRef, pendingRestoreRef, anchorExecutor } = params;
  const eligibleForClamp =
    active &&
    typeof initialOverscan === "number" &&
    Number.isFinite(initialOverscan) &&
    initialOverscan >= 0 &&
    initialOverscan < overscan &&
    itemsCount >= INITIAL_CLAMP_MIN_ITEMS;

  const [settledKey, setSettledKey] = useState<string | null>(() => (eligibleForClamp ? null : (sessionKey ?? "__default__")));
  const targetKey = sessionKey ?? "__default__";
  const isSettled = !eligibleForClamp || settledKey === targetKey;

  useEffect(() => {
    if (isSettled || !active) return;
    if (typeof requestAnimationFrame !== "function") {
      setSettledKey(targetKey);
      return;
    }
    let raf2: number | null = null;
    const commitExpand = () => {
      if (didInitialPositionRef.current && !pendingRestoreRef.current) {
        anchorExecutor.syncBaseline();
        setSettledKey(targetKey);
        return;
      }
      raf2 = requestAnimationFrame(() => {
        if (didInitialPositionRef.current) {
          anchorExecutor.syncBaseline();
        }
        setSettledKey(targetKey);
      });
    };
    const raf1 = requestAnimationFrame(commitExpand);
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [active, anchorExecutor, didInitialPositionRef, isSettled, pendingRestoreRef, targetKey]);

  return isSettled ? overscan : Math.floor(initialOverscan!);
}

/**
 * 保活槽激活/失活跃迁同步器：
 * - 切入后台（`true -> false`）时保存当前阅读快照；
 * - 从后台重激活（`false -> true`）时，在 `useLayoutEffect`（绘制前）按原 `autoFollow` 状态同步贴底或唤醒锚定执行器校准跨列宽位移，兼容 `ABA-cross-width-stream-race`。
 */
export function useKeepAliveSlotActivationEffects(params: {
  readonly active: boolean;
  readonly sessionKey: string | null;
  readonly itemsCount: number;
  readonly totalSize: number;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly persistCurrentSnapshot: (targetSessionKey: string | null, el: HTMLElement | null) => void;
  readonly pinContainerToBottom: (el: HTMLElement | null, opts?: { readonly force?: boolean }) => void;
  readonly clearShrinkBuffer: (el: HTMLElement | null) => void;
  readonly onReactivatedAutoFollowSync?: (autoFollow: boolean) => void;
}): void {
  const {
    active,
    sessionKey,
    itemsCount,
    totalSize,
    scrollContainerRef,
    controller,
    anchorExecutor,
    persistCurrentSnapshot,
    pinContainerToBottom,
    clearShrinkBuffer,
    onReactivatedAutoFollowSync,
  } = params;
  const wasActiveRef = useRef<boolean>(active);
  const needsReactivatedBottomPinRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    const el = scrollContainerRef.current;

    if (wasActive && !active) {
      persistCurrentSnapshot(sessionKey, el);
      // 阶段 1（1-5 / E7）：切入后台时断开 ResizeObserver 观测，切回前台重新 attach 时确保浏览器对同帧“先解冻再恢复多行草稿”
      // 导致的 clientHeight 往返变化（如 594→694→594）派发一次 W1 回调完成精确贴底。
      anchorExecutor.detach();
      needsReactivatedBottomPinRef.current = false;
      return;
    }

    if (!wasActive && active) {
      anchorExecutor.attach();
      const currentFollow = controller.getState().autoFollow;
      onReactivatedAutoFollowSync?.(currentFollow);
      if (currentFollow) {
        clearShrinkBuffer(el);
        if (el && itemsCount > 0) {
          pinContainerToBottom(el, { force: true });
          anchorExecutor.syncBaseline();
          needsReactivatedBottomPinRef.current = false;
        } else {
          needsReactivatedBottomPinRef.current = true;
        }
      }
      return;
    }

    if (active && needsReactivatedBottomPinRef.current && el && itemsCount > 0) {
      needsReactivatedBottomPinRef.current = false;
      if (controller.getState().autoFollow) {
        clearShrinkBuffer(el);
        pinContainerToBottom(el, { force: true });
        anchorExecutor.syncBaseline();
      }
    }
  }, [
    active,
    anchorExecutor,
    clearShrinkBuffer,
    controller,
    itemsCount,
    onReactivatedAutoFollowSync,
    persistCurrentSnapshot,
    pinContainerToBottom,
    scrollContainerRef,
    sessionKey,
    totalSize,
  ]);
}
