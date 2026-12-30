import { type RefObject, startTransition, useEffect, useLayoutEffect, useRef, useState } from "react";
import { syncDockReserveForScrollElement } from "./dockReserve";
import type { ScrollAnchorController } from "./scrollAnchor";
import type { TranscriptAnchorExecutor } from "./transcriptAnchorExecutor";

export const INITIAL_CLAMP_MIN_ITEMS = 9;

export interface ProgressiveOverscanStateInput {
  readonly overscan: number;
  readonly initialOverscan?: number;
  readonly active: boolean;
  readonly itemsCount: number;
  readonly sessionKey: string | null;
  readonly settledKey: string | null;
}

export interface ProgressiveOverscanDecision {
  readonly targetKey: string;
  readonly clampConfigured: boolean;
  readonly awaitingItems: boolean;
  readonly clamped: boolean;
  readonly shouldSettleShortSession: boolean;
  readonly effectiveOverscan: number;
}

/**
 * 判定两阶段渐进 `overscan` 当前帧状态（纯函数）：
 * - 用户要求：池外会话冷打开在 `itemsCount === 0` 挂载瞬间处于历史拉取等待态（`awaitingItems = true`），
 *   绝不得提前把 `settledKey` 标记为已结算导致 `OUT_OF_POOL_INITIAL_OVERSCAN = 1` 在 `0 -> N` 时失效；
 * - 只有拿到非空短会话（`0 < itemsCount < 9`）时才直接结算，防止后续追加到 9 条后反向缩窄；
 * - 拿到长会话（`itemsCount >= 9`）且尚未结算时，首帧严格限流为 `initialOverscan`。
 */
export function resolveProgressiveOverscanDecision(input: ProgressiveOverscanStateInput): ProgressiveOverscanDecision {
  const { overscan, initialOverscan, active, itemsCount, sessionKey, settledKey } = input;
  const targetKey = sessionKey ?? "__default__";
  const clampConfigured =
    active && typeof initialOverscan === "number" && Number.isFinite(initialOverscan) && initialOverscan >= 0 && initialOverscan < overscan;

  if (!clampConfigured || settledKey === targetKey) {
    return {
      targetKey,
      clampConfigured,
      awaitingItems: false,
      clamped: false,
      shouldSettleShortSession: false,
      effectiveOverscan: overscan,
    };
  }

  if (itemsCount <= 0) {
    return {
      targetKey,
      clampConfigured: true,
      awaitingItems: true,
      clamped: false,
      shouldSettleShortSession: false,
      effectiveOverscan: Math.floor(initialOverscan!),
    };
  }

  if (itemsCount < INITIAL_CLAMP_MIN_ITEMS) {
    return {
      targetKey,
      clampConfigured: true,
      awaitingItems: false,
      clamped: false,
      shouldSettleShortSession: true,
      effectiveOverscan: overscan,
    };
  }

  return {
    targetKey,
    clampConfigured: true,
    awaitingItems: false,
    clamped: true,
    shouldSettleShortSession: false,
    effectiveOverscan: Math.floor(initialOverscan!),
  };
}

/**
 * 池外新会话挂载首帧渐进 `overscan` 限流控制器：
 * - 挂载时若 `active && initialOverscan < overscan`（含 `itemsCount === 0` 异步拉取历史等待态），保持未结算态，
 *   待历史到达 `itemsCount >= 9` 时首帧仅渲染 `initialOverscan`（通常为 1，视口上下各 1 行防边缘露白）；
 * - 待首帧 `useLayoutEffect` 完成滚底或离底快照恢复并锁定 `anchorExecutor.syncBaseline()` 后，于下一动画帧以 `startTransition`
 *   非阻塞平滑扩回完整 `overscan`（6），由 W1 `ResizeObserver` 零位移吸收屏外行高变化。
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
  const initialClampConfigured =
    active && typeof initialOverscan === "number" && Number.isFinite(initialOverscan) && initialOverscan >= 0 && initialOverscan < overscan;

  const [settledKey, setSettledKey] = useState<string | null>(() => (initialClampConfigured ? null : (sessionKey ?? "__default__")));
  const decision = resolveProgressiveOverscanDecision({
    overscan,
    initialOverscan,
    active,
    itemsCount,
    sessionKey,
    settledKey,
  });

  useEffect(() => {
    if (!active) return;
    if (decision.shouldSettleShortSession) {
      setSettledKey(decision.targetKey);
      return;
    }
    if (!decision.clamped) return;
    const expandInTransition = () => {
      startTransition(() => {
        setSettledKey(decision.targetKey);
      });
    };
    if (typeof requestAnimationFrame !== "function") {
      expandInTransition();
      return;
    }
    let raf2: number | null = null;
    const commitExpand = () => {
      if (didInitialPositionRef.current && !pendingRestoreRef.current) {
        anchorExecutor.syncBaseline();
        expandInTransition();
        return;
      }
      raf2 = requestAnimationFrame(() => {
        if (didInitialPositionRef.current) {
          anchorExecutor.syncBaseline();
        }
        expandInTransition();
      });
    };
    const raf1 = requestAnimationFrame(commitExpand);
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2 !== null) cancelAnimationFrame(raf2);
    };
  }, [active, anchorExecutor, decision.clamped, decision.shouldSettleShortSession, decision.targetKey, didInitialPositionRef, pendingRestoreRef]);

  return decision.effectiveOverscan;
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
  readonly scrollFollowToEnd: () => void;
  readonly clearShrinkBuffer: (el: HTMLElement | null) => void;
  readonly onDeactivateClearReactivatedRestore?: () => void;
  readonly onReactivateRestoreDetached?: (targetSessionKey: string | null, el: HTMLElement) => void;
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
    scrollFollowToEnd,
    clearShrinkBuffer,
    onDeactivateClearReactivatedRestore,
    onReactivateRestoreDetached,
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
      onDeactivateClearReactivatedRestore?.();
      return;
    }

    if (!wasActive && active) {
      // 阶段 3.5 第 1 节：后台保活槽切回显示后（clientHeight > 0）先同步该容器的叠层留白，再在同一帧内恢复位置或贴底。
      if (el) syncDockReserveForScrollElement(el);
      anchorExecutor.attach();
      const currentFollow = controller.getState().autoFollow;
      onReactivatedAutoFollowSync?.(currentFollow);
      if (currentFollow) {
        clearShrinkBuffer(el);
        if (el && itemsCount > 0) {
          scrollFollowToEnd();
          anchorExecutor.syncBaseline();
          needsReactivatedBottomPinRef.current = false;
        } else {
          needsReactivatedBottomPinRef.current = true;
        }
      } else if (el) {
        // R35-1：切回离底保活槽时唯一从 scrollSnapshotStore 恢复原阅读位置（跨草稿高度留白随后在同帧 dock reconciler 中复算不钳低）。
        onReactivateRestoreDetached?.(sessionKey, el);
        anchorExecutor.syncBaseline();
      }
      return;
    }

    if (active && needsReactivatedBottomPinRef.current && el && itemsCount > 0) {
      needsReactivatedBottomPinRef.current = false;
      if (controller.getState().autoFollow) {
        clearShrinkBuffer(el);
        scrollFollowToEnd();
        anchorExecutor.syncBaseline();
      }
    }
  }, [
    active,
    anchorExecutor,
    clearShrinkBuffer,
    controller,
    itemsCount,
    onDeactivateClearReactivatedRestore,
    onReactivateRestoreDetached,
    onReactivatedAutoFollowSync,
    persistCurrentSnapshot,
    scrollFollowToEnd,
    scrollContainerRef,
    sessionKey,
    totalSize,
  ]);
}
