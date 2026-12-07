// 代理管理器中 Harness 公共弹层（ui/popup.js）与日期时间浮层（ui/datetime.js）的全局交互桥接：
// 与 Harness features/global-input.js 保持一致的外部点击关闭、焦点离开关闭、Tab 模态切换、Esc 分层关闭与视口重定位。

import {
  activeDateTimePicker,
  closeDateTimePicker,
  fitDateTimePicker,
  isDateTimeOwnedPopup,
} from "@harness-ui/datetime.js";
import { activePopup, closePopup, fitPopup, registerAppMenuCloser } from "@harness-ui/popup.js";

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    const type = String(target.type || "text").toLowerCase();
    if (["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image"].includes(type)) {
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
    event.target.classList.contains("ui-datetime-input")
  ) {
    return true;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (
    ["ArrowUp", "ArrowDown"].includes(event.key) &&
    event.target instanceof HTMLElement &&
    event.target.classList.contains("menu-search")
  ) {
    return true;
  }
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
    return !isTextEditableTarget(event.target);
  }
  return false;
}

export function installHarnessOverlayBridge(): () => void {
  if (!document.documentElement.dataset.inputModality) {
    document.documentElement.dataset.inputModality = "pointer";
  }
  // 打开通用 Select/菜单弹层前自动收起日期浮层（但日期浮层内部时分 Select 不得反向关闭所属日期浮层）。
  registerAppMenuCloser(() => {
    if (activeDateTimePicker && !isDateTimeOwnedPopup(activePopup)) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
    }
  });

  const handleCapturePointerDown = () => {
    document.documentElement.dataset.inputModality = "pointer";
  };

  const handlePointerDown = (event: PointerEvent) => {
    document.documentElement.dataset.inputModality = "pointer";
    const target = event.target instanceof Node ? event.target : null;
    if (!target) return;
    const ownedDateTimePopup = Boolean(
      isDateTimeOwnedPopup(activePopup) && activePopup?.node.contains(target),
    );
    if (activePopup && !activePopup.node.contains(target) && !activePopup.trigger.contains(target)) {
      closePopup(false);
    }
    if (
      activeDateTimePicker &&
      !activeDateTimePicker.node.contains(target) &&
      !activeDateTimePicker.trigger.contains(target) &&
      !ownedDateTimePopup
    ) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
    }
  };

  const handleFocusIn = (event: FocusEvent) => {
    const target = event.target instanceof Node ? event.target : null;
    if (!target) return;
    const ownedDateTimePopup = Boolean(
      isDateTimeOwnedPopup(activePopup) && activePopup?.node.contains(target),
    );
    if (activePopup && !activePopup.node.contains(target) && !activePopup.trigger.contains(target)) {
      closePopup(false);
    }
    if (
      activeDateTimePicker &&
      !activeDateTimePicker.node.contains(target) &&
      !activeDateTimePicker.trigger.contains(target) &&
      !ownedDateTimePopup
    ) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    // 与 Harness global-input.js 对齐：仅键盘导航键切入 keyboard 模态，弹窗内打字/Enter/Esc 不误切。
    if (isKeyboardNavigationKey(event)) {
      document.documentElement.dataset.inputModality = "keyboard";
      if (event.key === "Tab") return;
    }
    if (event.key === "Escape") {
      // 分层关闭：先关最顶层 Select 弹层，再关日期浮层，避免单次 Esc 直接关闭外层业务模态窗。
      if (activePopup) {
        event.preventDefault();
        event.stopPropagation();
        closePopup(true);
        return;
      }
      if (activeDateTimePicker) {
        event.preventDefault();
        event.stopPropagation();
        closeDateTimePicker({ restoreFocus: true, revert: true });
      }
    }
  };

  const handleViewportChange = () => {
    if (activePopup) fitPopup();
    if (activeDateTimePicker) fitDateTimePicker();
  };

  const handleCaptureKeyDown = (event: KeyboardEvent) => {
    if (isKeyboardNavigationKey(event)) {
      document.documentElement.dataset.inputModality = "keyboard";
    }
  };

  window.addEventListener("pointerdown", handleCapturePointerDown, true);
  window.addEventListener("keydown", handleCaptureKeyDown, true);
  document.addEventListener("pointerdown", handleCapturePointerDown, true);
  document.addEventListener("pointerdown", handlePointerDown);
  document.addEventListener("focusin", handleFocusIn);
  document.addEventListener("keydown", handleKeyDown, true);
  window.addEventListener("resize", handleViewportChange);
  window.addEventListener("scroll", handleViewportChange, true);

  return () => {
    window.removeEventListener("pointerdown", handleCapturePointerDown, true);
    window.removeEventListener("keydown", handleCaptureKeyDown, true);
    document.removeEventListener("pointerdown", handleCapturePointerDown, true);
    document.removeEventListener("pointerdown", handlePointerDown);
    document.removeEventListener("focusin", handleFocusIn);
    document.removeEventListener("keydown", handleKeyDown, true);
    window.removeEventListener("resize", handleViewportChange);
    window.removeEventListener("scroll", handleViewportChange, true);
    closePopup(false);
    closeDateTimePicker({ restoreFocus: false, revert: false });
  };
}
