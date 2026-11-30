// 代理管理器中 Harness 公共弹层（ui/popup.js）与日期时间浮层（ui/datetime.js）的全局交互桥接：
// 与 Harness features/global-input.js 保持一致的外部点击关闭、焦点离开关闭、Tab 模态切换、Esc 分层关闭与视口重定位。

import {
  activeDateTimePicker,
  closeDateTimePicker,
  fitDateTimePicker,
  isDateTimeOwnedPopup,
} from "@harness-ui/datetime.js";
import { activePopup, closePopup, fitPopup, registerAppMenuCloser } from "@harness-ui/popup.js";

export function installHarnessOverlayBridge(): () => void {
  // 打开通用 Select/菜单弹层前自动收起日期浮层（但日期浮层内部时分 Select 不得反向关闭所属日期浮层）。
  registerAppMenuCloser(() => {
    if (activeDateTimePicker && !isDateTimeOwnedPopup(activePopup)) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
    }
  });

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
    if (event.key === "Tab") {
      document.documentElement.dataset.inputModality = "keyboard";
      return;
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

  document.addEventListener("pointerdown", handlePointerDown);
  document.addEventListener("focusin", handleFocusIn);
  document.addEventListener("keydown", handleKeyDown, true);
  window.addEventListener("resize", handleViewportChange);
  window.addEventListener("scroll", handleViewportChange, true);

  return () => {
    document.removeEventListener("pointerdown", handlePointerDown);
    document.removeEventListener("focusin", handleFocusIn);
    document.removeEventListener("keydown", handleKeyDown, true);
    window.removeEventListener("resize", handleViewportChange);
    window.removeEventListener("scroll", handleViewportChange, true);
    closePopup(false);
    closeDateTimePicker({ restoreFocus: false, revert: false });
  };
}
