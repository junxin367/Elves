// 代理管理器运行时协调层（非 UI 组件包装层）：
// 1) 追踪全局输入模态（pointer / keyboard），供 TooltipLayer 与 1px 内描边规则使用；
// 2) 通过 @elves/ui 的 registerOverlayObserver 监听全部 Dialog / Select / PopoverMenu / DateTimePicker，
//    在任一模态窗打开时同步锁定 body.modal-open 并关闭活动或退场中的菜单/日期浮层；
// 3) 提供串行确认弹窗队列状态，由 ManagementApp 直接渲染 @elves/ui ConfirmDialog。

import {
  type OverlayDismissCallback,
  type OverlayRegistrationMeta,
  installHoverIntentGate,
  registerOverlayObserver,
} from "@elves/ui";
import { useSyncExternalStore } from "react";

export interface ConfirmRequest {
  id: number;
  title: string;
  message: string;
  action: string;
  danger: boolean;
  className?: string;
  resolve: (confirmed: boolean) => void;
}

let nextConfirmId = 0;
let confirmHostCount = 0;
let confirmQueue: readonly ConfirmRequest[] = [];
const confirmListeners = new Set<() => void>();

function emitConfirmChange(): void {
  for (const listener of [...confirmListeners]) {
    listener();
  }
}

function subscribeConfirmQueue(listener: () => void): () => void {
  confirmListeners.add(listener);
  return () => {
    confirmListeners.delete(listener);
  };
}

function getConfirmQueueSnapshot(): readonly ConfirmRequest[] {
  return confirmQueue;
}

export function useConfirmQueue(): readonly ConfirmRequest[] {
  return useSyncExternalStore(
    subscribeConfirmQueue,
    getConfirmQueueSnapshot,
    getConfirmQueueSnapshot,
  );
}

export function settleConfirmRequest(id: number, confirmed: boolean): void {
  const target = confirmQueue.find((item) => item.id === id);
  if (!target) return;
  confirmQueue = confirmQueue.filter((item) => item.id !== id);
  emitConfirmChange();
  target.resolve(confirmed);
}

/**
 * 弹出统一确认弹窗并返回用户选择（true=确认，false=取消/关闭）。
 * 多条并发确认请求自动排队串行展示，避免弹窗叠加竞争焦点。
 */
export function requestConfirm(
  title: string,
  message: string,
  action: string,
  danger = false,
  className?: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const request: ConfirmRequest = {
      id: ++nextConfirmId,
      title,
      message,
      action: action || "确认",
      danger: Boolean(danger),
      className,
      resolve,
    };
    confirmQueue = [...confirmQueue, request];
    emitConfirmChange();
  });
}

/** 宿主引用计数保护：StrictMode 双挂载期间不误拒首帧请求，全部宿主卸载后在微任务兜底取消挂起请求。 */
export function registerConfirmHost(): () => void {
  confirmHostCount += 1;
  return () => {
    confirmHostCount = Math.max(0, confirmHostCount - 1);
    queueMicrotask(() => {
      if (confirmHostCount > 0) return;
      const pending = [...confirmQueue];
      if (pending.length === 0) return;
      confirmQueue = [];
      emitConfirmChange();
      for (const item of pending) {
        item.resolve(false);
      }
    });
  };
}

/** Escape 键礼让活跃 TooltipLayer，避免单次 Esc 同时关闭提示气泡与模态弹窗（DESIGN.md 第 86 条）。 */
export function shouldDeferEscapeToTooltip(eventDetails?: {
  reason?: string;
  event?: Event;
}): boolean {
  if (eventDetails?.reason !== "escape-key") return false;
  return Boolean(
    eventDetails.event?.defaultPrevented ||
      (typeof document !== "undefined" && document.querySelector('[role="tooltip"]')),
  );
}

const floatingOverlayCleanups = new Set<() => void>();
const activeUiOverlays = new Map<
  string,
  { dismiss: OverlayDismissCallback; meta?: OverlayRegistrationMeta }
>();
const openDialogIds = new Set<string>();

function syncModalBodyLock(): void {
  if (typeof document === "undefined" || !document.body) return;
  document.body.classList.toggle("modal-open", openDialogIds.size > 0);
}

/** 注册正在打开或处于 120ms 退场过渡态的浮层即时卸载回调（供模态窗打开时强制清理）。 */
export function registerFloatingOverlayDismiss(cleanup: () => void): () => void {
  floatingOverlayCleanups.add(cleanup);
  return () => {
    floatingOverlayCleanups.delete(cleanup);
  };
}

/** 同步关闭并卸载所有非模态的活动/退场浮层，避免旧浮层压在打开中的模态弹窗上方。 */
export function dismissFloatingOverlays(): void {
  for (const [, entry] of [...activeUiOverlays.entries()]) {
    if (entry.meta?.kind === "dialog") continue;
    try {
      entry.dismiss("modal-open");
    } catch {
      // 单个浮层关闭异常不得阻断其余浮层清理与模态窗打开
    }
  }
  for (const cleanup of [...floatingOverlayCleanups]) {
    try {
      cleanup();
    } catch {
      // 单个浮层清理异常不得阻断其余浮层清理
    }
  }
}

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    const type = String(target.type || "text").toLowerCase();
    if (
      ["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image"].includes(
        type,
      )
    ) {
      return false;
    }
    return !target.readOnly && !target.disabled;
  }
  return Boolean(target.closest('[contenteditable="true"],[contenteditable=""]'));
}

function isKeyboardNavigationKey(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  if (event.key === "Tab" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
    return true;
  }
  if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    event.key === "ArrowDown" &&
    event.target instanceof HTMLElement &&
    Boolean(event.target.closest('[data-trigger-mode="icon"]'))
  ) {
    return true;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (
    ["ArrowUp", "ArrowDown"].includes(event.key) &&
    event.target instanceof HTMLElement &&
    event.target.classList.contains("elves-search-input")
  ) {
    return true;
  }
  if (
    ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(
      event.key,
    )
  ) {
    return !isTextEditableTarget(event.target);
  }
  return false;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isVisibleFocusable(node: HTMLElement): boolean {
  if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return false;
  if (node.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
  const style = window.getComputedStyle(node);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
    return false;
  }
  return node.getClientRects().length > 0;
}

/** 弹窗节点挂载进 DOM 时同步落焦，避免 Base UI Portal 二次提交期间首帧焦点滞留在 body 或刚卸载的菜单触发器上。 */
export function focusDialogOnMount(node: HTMLElement | null): void {
  if (!node || !node.isConnected) return;
  if (node.contains(document.activeElement)) return;
  if (node.matches('[role="dialog"]')) {
    const autoFocusTarget = Array.from(
      node.querySelectorAll<HTMLElement>("[autofocus]:not(:disabled)"),
    ).find(isVisibleFocusable);
    const firstFocusable =
      autoFocusTarget ??
      Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
        isVisibleFocusable,
      ) ??
      node;
    firstFocusable.focus({ preventScroll: true });
    return;
  }
  node.focus({ preventScroll: true });
}

/** 模态窗打开并卸载旧浮层后，防止被卸载菜单的回焦把焦点拉出弹窗，确保焦点同步落在最顶层弹窗内部（DESIGN.md 第 86 条）。 */
function ensureTopmostDialogFocused(): void {
  if (typeof document === "undefined") return;
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"]:not([data-ending-style])'),
  ).filter(isVisibleFocusable);
  const topDialog = dialogs.at(-1);
  if (topDialog) {
    focusDialogOnMount(topDialog);
  }
}

export function installManagerRuntime(): () => void {
  if (!document.documentElement.dataset.inputModality) {
    document.documentElement.dataset.inputModality = "pointer";
  }

  const handleCapturePointerDown = () => {
    document.documentElement.dataset.inputModality = "pointer";
  };

  const handleCaptureKeyDown = (event: KeyboardEvent) => {
    if (isKeyboardNavigationKey(event)) {
      document.documentElement.dataset.inputModality = "keyboard";
    }
  };

  const disposeHoverIntentGate = installHoverIntentGate({ win: window, doc: document });
  window.addEventListener("pointerdown", handleCapturePointerDown, true);
  window.addEventListener("keydown", handleCaptureKeyDown, true);
  document.addEventListener("pointerdown", handleCapturePointerDown, true);
  document.addEventListener("keydown", handleCaptureKeyDown, true);

  const unregisterObserver = registerOverlayObserver({
    onOpen(id, dismiss, meta) {
      activeUiOverlays.set(id, { dismiss, meta });
      if (meta?.kind === "dialog") {
        openDialogIds.add(id);
        syncModalBodyLock();
        dismissFloatingOverlays();
        ensureTopmostDialogFocused();
      }
    },
    onClose(id) {
      activeUiOverlays.delete(id);
      if (openDialogIds.delete(id)) {
        syncModalBodyLock();
      }
    },
  });

  return () => {
    disposeHoverIntentGate();
    window.removeEventListener("pointerdown", handleCapturePointerDown, true);
    window.removeEventListener("keydown", handleCaptureKeyDown, true);
    document.removeEventListener("pointerdown", handleCapturePointerDown, true);
    document.removeEventListener("keydown", handleCaptureKeyDown, true);
    unregisterObserver();
    activeUiOverlays.clear();
    openDialogIds.clear();
    syncModalBodyLock();
    dismissFloatingOverlays();
  };
}
