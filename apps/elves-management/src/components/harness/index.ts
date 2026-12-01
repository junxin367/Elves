// 代理管理器统一的 Harness 公共组件导出入口：
// 全部复用 assets/harness/ui/* 源码与 assets/harness/style.css 标记的共享样式真源。

import { notice } from "@harness-ui/notice.js";

export { confirmAction } from "@harness-ui/dialog.js";
export { HarnessBadge, type HarnessBadgeProps, type HarnessBadgeSize, type HarnessBadgeVariant } from "./HarnessBadge";
export { HarnessButton, HarnessIconButton, type HarnessButtonProps, type HarnessButtonSize, type HarnessButtonVariant, type HarnessIconButtonProps } from "./HarnessButton";
export { HarnessCheckbox, type HarnessCheckboxProps } from "./HarnessCheckbox";
export { HarnessModalDialog, type HarnessModalDialogProps } from "./HarnessModalDialog";
export {
  HarnessSegmented,
  type HarnessSegmentedOption,
  type HarnessSegmentedProps,
  type HarnessSegmentedSize,
} from "./HarnessSegmented";
export { HarnessSwitch, type HarnessSwitchProps } from "./HarnessSwitch";
export { HarnessTextarea, type HarnessTextareaProps } from "./HarnessTextarea";
export {
  HarnessActionInput,
  HarnessInput,
  HarnessInputActionButton,
  HarnessUnitInput,
  type HarnessActionInputProps,
  type HarnessInputActionButtonProps,
  type HarnessInputProps,
  type HarnessInputSize,
  type HarnessUnitInputProps,
} from "./HarnessInput";
export { HarnessSelect, type HarnessSelectOption, type HarnessSelectProps } from "./HarnessSelect";
export {
  HarnessStateBlock,
  type HarnessStateBlockDensity,
  type HarnessStateBlockKind,
  type HarnessStateBlockProps,
} from "./HarnessStateBlock";
export {
  HarnessDateTimePicker,
  type HarnessDateTimeMode,
  type HarnessDateTimePickerProps,
  type HarnessDateTimePreset,
  type HarnessDateTimeSize,
  type HarnessDateTimeTriggerMode,
} from "./HarnessDateTimePicker";
export { installHarnessOverlayBridge } from "./overlay-bridge";

/**
 * 复用 Harness ui/notice.js 顶部提示条（#notice）；若宿主页面尚未挂载 #notice 节点则按需补建。
 */
export function showHarnessNotice(title: string, message: string, error = false): void {
  const cleanTitle = title.trim();
  const cleanMessage = message.trim();
  if (!cleanMessage && !cleanTitle) return;
  if (typeof document !== "undefined" && !document.getElementById("notice")) {
    const node = document.createElement("div");
    node.id = "notice";
    node.setAttribute("role", "status");
    node.setAttribute("aria-live", "polite");
    document.body.append(node);
  }
  const combined =
    cleanTitle && cleanMessage && !cleanMessage.startsWith(cleanTitle)
      ? `${cleanTitle}：${cleanMessage}`
      : cleanMessage || cleanTitle;
  notice(combined, error);
}
