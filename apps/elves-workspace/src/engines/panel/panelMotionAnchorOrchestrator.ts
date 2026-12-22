/**
 * OPT-025 离屏严格冻结与推栏锚定协调器（UI-021 / A4）。
 *
 * 用户要求与不变式（2026-12-18，详见 docs/architecture/transcript-layout-and-scroll-anchor.md）：
 * 1. 保留 OPT-025“离屏冻结 + 真宽推栏”与“展开/收起会话内容中心点位置不变”体验，左侧栏推栏、右侧标签栏推栏与拖拽调宽共用本协调器；
 * 2. 推栏锁定（0 -> 1）严格按顺序执行：执行器 beginLayoutMotion() 捕获中心锚点 → offscreenFreeze.freeze(...) → 执行器同步对齐一次（W2）；
 * 3. 推栏解锁（1 -> 0）严格按顺序执行：offscreenFreeze.unfreeze() → 执行器 endLayoutMotion() 同步对齐一次（W2）并退出推栏模式；
 * 4. 推栏期间每帧宽度变化由锚定执行器在 ResizeObserver 回调（W1）内同帧对齐，禁止加 rAF 逐帧循环、解冻后追帧、setTimeout 或毫秒时间窗口，
 *    禁止派发旧自定义事件；用户滚轮或指针介入时立即放弃推栏锚点，不与用户抢控；
 * 5. 需同步核对：transcriptAnchorExecutor.ts、VirtualizedTranscript.tsx、offscreenFreeze.ts、WorkspaceApp.tsx。
 */

import type { ScrollAnchorController } from "../virtual/scrollAnchor";
import {
  createOffscreenFreezeController,
  getTranscriptScrollAnchorController,
  resolveActiveReaderTranscriptElements,
  resolveMainTranscriptElements,
} from "./offscreenFreeze";

export interface PanelMotionAnchorOrchestratorRefs {
  readonly workspaceStageRef: { readonly current: HTMLDivElement | null };
  readonly conversationScrollAnchorRef: { readonly current: ScrollAnchorController | null };
  readonly readerLockAnchorRef?: { readonly current: ((token: number) => void) | undefined };
  readonly readerUnlockAnchorRef?: { readonly current: ((lastToken: number) => void) | undefined };
}

export interface PanelMotionAnchorOrchestrator {
  readonly onLockAnchor: (token: number) => void;
  readonly onUnlockAnchor: (lastToken: number) => void;
  readonly dispose: () => void;
}

function createPaneMotionSlot() {
  const offscreenFreeze = createOffscreenFreezeController();
  let removeUserScrollListeners: (() => void) | null = null;
  let activeMotionHandle: ScrollAnchorController["layoutMotion"] = null;
  let activeController: ScrollAnchorController | null = null;

  const detachUserScrollListeners = () => {
    if (removeUserScrollListeners) {
      removeUserScrollListeners();
      removeUserScrollListeners = null;
    }
  };

  return {
    lock(anchorController: ScrollAnchorController | null, scrollEl: HTMLElement | null, listEl: HTMLElement | null) {
      detachUserScrollListeners();
      activeController = anchorController;
      const layoutMotion = anchorController?.layoutMotion ?? null;
      activeMotionHandle = layoutMotion;

      if (scrollEl) {
        const captured = layoutMotion?.beginLayoutMotion() ?? { anchorEl: null };
        offscreenFreeze.freeze(listEl, scrollEl, { anchorEl: captured.anchorEl, pad: 3 });
        layoutMotion?.alignLayoutMotion();

        const invalidateByUser = () => {
          activeMotionHandle?.cancelLayoutMotion();
          detachUserScrollListeners();
        };
        if (typeof scrollEl.addEventListener === "function") {
          scrollEl.addEventListener("wheel", invalidateByUser, { passive: true });
          scrollEl.addEventListener("pointerdown", invalidateByUser, { passive: true });
          removeUserScrollListeners = () => {
            scrollEl.removeEventListener("wheel", invalidateByUser);
            scrollEl.removeEventListener("pointerdown", invalidateByUser);
          };
        }
      } else {
        offscreenFreeze.unfreeze();
      }

      anchorController?.markProgrammaticScroll();
    },
    unlock(fallbackController?: ScrollAnchorController | null) {
      detachUserScrollListeners();
      offscreenFreeze.unfreeze();
      const layoutMotion = (fallbackController ?? activeController)?.layoutMotion ?? activeMotionHandle;
      layoutMotion?.endLayoutMotion();
      activeMotionHandle = null;
      activeController = null;
    },
  };
}

export function createPanelMotionAnchorOrchestrator(refs: PanelMotionAnchorOrchestratorRefs): PanelMotionAnchorOrchestrator {
  const mainSlot = createPaneMotionSlot();
  const readerSlot = createPaneMotionSlot();

  return {
    onLockAnchor: (token: number) => {
      const stageRoot = refs.workspaceStageRef.current;
      const mainEls = resolveMainTranscriptElements(stageRoot);
      mainSlot.lock(refs.conversationScrollAnchorRef.current, mainEls.scrollEl, mainEls.listEl);

      const readerEls = resolveActiveReaderTranscriptElements(stageRoot);
      if (readerEls.scrollEl && readerEls.scrollEl !== mainEls.scrollEl && readerEls.scrollEl.clientHeight > 0) {
        readerSlot.lock(getTranscriptScrollAnchorController(readerEls.scrollEl), readerEls.scrollEl, readerEls.listEl);
      } else {
        readerSlot.unlock();
      }

      refs.readerLockAnchorRef?.current?.(token);
    },
    onUnlockAnchor: (lastToken: number) => {
      mainSlot.unlock(refs.conversationScrollAnchorRef.current);
      readerSlot.unlock();
      refs.readerUnlockAnchorRef?.current?.(lastToken);
    },
    dispose: () => {
      mainSlot.unlock(refs.conversationScrollAnchorRef.current);
      readerSlot.unlock();
    },
  };
}
