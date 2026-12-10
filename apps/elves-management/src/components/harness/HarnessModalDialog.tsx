// 代理管理器标准容器弹窗壳：直接复用 Harness 共享 .ui-modal 样式与 ui/dialog.js 遮罩完整指针序列校验，
// 遵循 DESIGN.md 第 86/87/88/91/92.1 条：固定头部、可滚动正文、可选右对齐底栏、防拖选误关与关闭回焦。

import { X } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";
import { closeDateTimePicker } from "@harness-ui/datetime.js";
import { bindDialogBackdropClose } from "@harness-ui/dialog.js";
import { flushClosingMenus } from "@harness-ui/menu-parts.js";
import { MOTION_EXIT_FALLBACK_MS, prefersReducedMotion } from "@harness-ui/motion.js";
import { activePopup, closePopup } from "@harness-ui/popup.js";
import { HarnessIconButton } from "./HarnessButton";

export interface HarnessModalDialogProps {
  open?: boolean;
  titleId?: string;
  title?: React.ReactNode;
  headerContent?: React.ReactNode;
  closeLabel?: string;
  closeOnBackdrop?: boolean;
  closeOnEscape?: boolean;
  returnFocus?:
    | HTMLElement
    | null
    | { readonly current: HTMLElement | null }
    | ((previousFocus: HTMLElement | null) => HTMLElement | null);
  className?: string;
  headClassName?: string;
  bodyClassName?: string;
  footClassName?: string;
  footer?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isElementVisible(node: HTMLElement): boolean {
  if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return false;
  if (node.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
  const style = window.getComputedStyle(node);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
    return false;
  }
  if (node.offsetParent === null && style.position !== "fixed") return false;
  return node.getClientRects().length > 0;
}

function isFocusableRestoreTarget(node: HTMLElement | null): node is HTMLElement {
  if (!node || !node.isConnected) return false;
  if ("disabled" in node && Boolean((node as HTMLButtonElement).disabled)) return false;
  return isElementVisible(node);
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    isElementVisible,
  );
}

function isTopMostBackdrop(backdrop: HTMLDivElement | null): boolean {
  if (!backdrop || backdrop.classList.contains("ui-modal-closing")) return false;
  // 原生 <dialog open>（如 confirmAction）位于顶层，优先处理键盘事件，不穿透给下层容器弹窗。
  if (document.querySelector("dialog[open]")) return false;
  const backdrops = document.querySelectorAll(".ui-modal-backdrop:not(.ui-modal-closing)");
  return backdrops.length > 0 && backdrops[backdrops.length - 1] === backdrop;
}

export function HarnessModalDialog({
  open = true,
  titleId,
  title,
  headerContent,
  closeLabel = "关闭弹窗",
  closeOnBackdrop = false,
  closeOnEscape = true,
  returnFocus,
  className = "",
  headClassName = "",
  bodyClassName = "",
  footClassName = "",
  footer,
  onClose,
  children,
}: HarnessModalDialogProps) {
  const autoTitleId = React.useId();
  const resolvedTitleId =
    titleId ?? (title != null ? `harness-modal-title-${autoTitleId.replace(/:/g, "")}` : undefined);
  const [rendered, setRendered] = React.useState(open);
  const [closing, setClosing] = React.useState(false);
  if (open && !rendered) {
    setRendered(true);
    if (closing) setClosing(false);
  }
  const backdropRef = React.useRef<HTMLDivElement | null>(null);
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRef = React.useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  const isClosing = closing && !open;

  // 关闭时保留 DOM 播放 165ms 微缩放 + 遮罩淡出动画（prefers-reduced-motion 直接卸载）。
  React.useEffect(() => {
    if (open) {
      if (closing) setClosing(false);
      return;
    }
    if (!rendered) return;
    if (prefersReducedMotion()) {
      setClosing(false);
      setRendered(false);
      return;
    }
    // 退场期间移除弹窗内焦点并配合外层 inert 防止退场中误触后台或内部按钮。
    const active = document.activeElement;
    if (active instanceof HTMLElement && backdropRef.current?.contains(active)) {
      active.blur();
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setClosing(false);
      setRendered(false);
    }, MOTION_EXIT_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);

  // 背景滚动锁与焦点捕获/恢复绑定到 [rendered]，保证 165ms 退场期间不提前解除滚锁或误把焦点交回后台按钮；
  // 真正退场卸载（rendered -> false）或组件销毁时再释放滚锁并恢复触发焦点。
  React.useEffect(() => {
    if (!rendered) return;
    const backdrop = backdropRef.current;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.classList.add("modal-open");

    return () => {
      const hasOtherModal = Boolean(
        document.querySelector("dialog[open]") ||
          Array.from(document.querySelectorAll(".ui-modal-backdrop:not(.ui-modal-closing)")).some(
            (node) => node !== backdrop,
          ),
      );
      if (!hasOtherModal) {
        document.body.classList.remove("modal-open");
      }
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      const active = document.activeElement;
      if (!active || active === document.body || (backdrop && backdrop.contains(active))) {
        const resolveTarget = (): HTMLElement | null => {
          const custom = returnFocusRef.current;
          if (typeof custom === "function") return custom(previousFocus);
          if (custom && typeof custom === "object" && "current" in custom) return custom.current;
          if (custom instanceof HTMLElement) return custom;
          return previousFocus;
        };
        const restoreFocus = () => {
          const currentActive = document.activeElement;
          if (
            currentActive &&
            currentActive !== document.body &&
            !(backdrop && backdrop.contains(currentActive))
          ) {
            return;
          }
          const target = resolveTarget();
          if (isFocusableRestoreTarget(target)) {
            target.focus({ preventScroll: true });
          } else if (target !== previousFocus && isFocusableRestoreTarget(previousFocus)) {
            previousFocus.focus({ preventScroll: true });
          }
        };
        const target = resolveTarget();
        if (isFocusableRestoreTarget(target)) {
          target.focus({ preventScroll: true });
        } else {
          // 触发按钮若在同帧刚解除 disabled（如异步详情加载按钮），在微任务中再次核对并恢复焦点。
          queueMicrotask(restoreFocus);
        }
      }
    };
  }, [rendered]);

  // 退场期间同步给外层遮罩挂载 DOM inert 属性，防止退场窗口内键盘与指针穿透交互。
  React.useEffect(() => {
    const backdrop = backdropRef.current;
    if (backdrop) backdrop.inert = isClosing;
  }, [isClosing, rendered]);

  // 打开交互态依赖 [open, rendered]，确保首次 open: false -> true 且 Portal 已挂载时精准入焦与绑定 Tab 守卫。
  React.useEffect(() => {
    if (!open || !rendered) return;
    // 打开模态窗前立即清理打开中及淡出中的 top-layer 下拉与日期浮层，避免旧 popover 在 120ms 内浮于普通文档流模态弹窗之上。
    closePopup(false, { immediate: true });
    closeDateTimePicker({ restoreFocus: false, revert: false, immediate: true });
    flushClosingMenus();

    const backdrop = backdropRef.current;
    const panel = panelRef.current;

    // 遵循 DESIGN.md 第 86 条：打开后将键盘焦点移入弹窗内部，并通过 Tab 守卫把焦点限制在当前最顶层弹窗。
    if (panel && !panel.contains(document.activeElement)) {
      const autoFocusNode = Array.from(
        panel.querySelectorAll<HTMLElement>("[autofocus]:not(:disabled)"),
      ).find(isElementVisible);
      const firstFocusable = autoFocusNode ?? getFocusableElements(panel)[0] ?? panel;
      firstFocusable.focus({ preventScroll: true });
    }

    const onTabKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || activePopup) return;
      if (event.key !== "Tab" || !panel || !isTopMostBackdrop(backdrop)) return;
      const focusables = getFocusableElements(panel);
      if (focusables.length === 0) {
        event.preventDefault();
        panel.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onTabKeyDown);

    return () => {
      window.removeEventListener("keydown", onTabKeyDown);
    };
  }, [open, rendered]);

  React.useEffect(() => {
    if (!open || !rendered || !closeOnEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (!isTopMostBackdrop(backdropRef.current)) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, rendered, closeOnEscape]);

  React.useEffect(() => {
    if (!open || !rendered || !closeOnBackdrop) return;
    return bindDialogBackdropClose(backdropRef.current, {
      isBackdrop: (event) => event.target === backdropRef.current,
      onClose: () => onCloseRef.current(),
    });
  }, [open, rendered, closeOnBackdrop]);

  if (!rendered) return null;

  return createPortal(
    <div
      ref={backdropRef}
      className={isClosing ? "ui-modal-backdrop ui-modal-closing" : "ui-modal-backdrop"}
      role="dialog"
      aria-modal="true"
      aria-labelledby={resolvedTitleId}
      onAnimationEnd={(event) => {
        if (isClosing && event.target === panelRef.current && event.animationName === "ui-modal-out") {
          setClosing(false);
          setRendered(false);
        }
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={["ui-modal-panel", className].filter(Boolean).join(" ")}
      >
        <div className={["ui-modal-head", headClassName].filter(Boolean).join(" ")}>
          {headerContent ?? (
            <div className="ui-modal-title-group">
              {title != null ? <h2 id={resolvedTitleId}>{title}</h2> : null}
            </div>
          )}
          <HarnessIconButton
            className="ui-modal-close"
            onClick={() => onCloseRef.current()}
            size="sm"
            title={closeLabel}
            variant="ghost"
          >
            <X aria-hidden="true" />
          </HarnessIconButton>
        </div>
        <div className={["ui-modal-body", bodyClassName].filter(Boolean).join(" ")}>{children}</div>
        {footer ? (
          <div className={["ui-modal-foot", footClassName].filter(Boolean).join(" ")}>{footer}</div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
