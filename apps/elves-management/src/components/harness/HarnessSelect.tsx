// 代理管理器公共 Select 适配层：直接挂载 Harness ui/select.js + ui/popup.js + ui/menu-parts.js。

import * as React from "react";
import { configureModelMenuWidth } from "@harness-ui/menu-parts.js";
import { activePopup, closePopup } from "@harness-ui/popup.js";
import {
  selectControl,
  setSelectOptions,
  type HarnessSelectOption,
  type HarnessSelectTrigger,
} from "@harness-ui/select.js";

export type { HarnessSelectOption };

export interface HarnessSelectProps<T extends string = string> {
  id?: string;
  value: T;
  options: Array<Omit<HarnessSelectOption, "value"> & { value: T }>;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: "sm" | "md" | "lg";
  compact?: boolean;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  searchMode?: "off" | "auto" | "on";
  searchLabel?: string;
  searchPlaceholder?: string;
  focusSearch?: boolean;
  modelMenu?: boolean;
  allowEmpty?: boolean;
  popupWidth?: number;
  popupMaxWidth?: number;
  popupAutoWidth?: boolean;
  popupMaxHeight?: number;
  popupClassName?: string;
  popupEmptyText?: string;
}

export function HarnessSelect<T extends string = string>({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  size = "md",
  compact = false,
  disabled = false,
  className = "",
  triggerClassName = "",
  searchMode = "off",
  searchLabel,
  searchPlaceholder,
  focusSearch = false,
  modelMenu = false,
  allowEmpty = false,
  popupWidth,
  popupMaxWidth,
  popupAutoWidth,
  popupMaxHeight,
  popupClassName,
  popupEmptyText,
}: HarnessSelectProps<T>) {
  const autoId = React.useId();
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HarnessSelectTrigger | null>(null);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  const resolvedId = id || `harness-select-${autoId.replace(/:/g, "")}`;
  const resolvedTriggerClass = [
    `select-trigger--${size}`,
    compact ? "select-trigger--compact" : "",
    triggerClassName,
  ]
    .filter(Boolean)
    .join(" ");

  React.useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const node = selectControl(resolvedId, ariaLabel, options, value, resolvedTriggerClass);
    const handleChange = () => {
      onChangeRef.current(node.value as T);
    };
    node.addEventListener("change", handleChange);
    triggerRef.current = node;
    host.replaceChildren(node);

    return () => {
      node.removeEventListener("change", handleChange);
      if (activePopup?.trigger === node) closePopup(false);
      if (triggerRef.current === node) triggerRef.current = null;
      host.replaceChildren();
    };
    // 仅在挂载和 id 变更时创建原生 Select 触发器；其余属性通过下方 effect 原位同步，不打断打开中的菜单。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedId]);

  React.useLayoutEffect(() => {
    const node = triggerRef.current;
    if (!node) return;
    node.className = `select-trigger ${resolvedTriggerClass}`.trim();
    node.setAttribute("aria-label", ariaLabel);
    node.disabled = disabled;
    node.selectAllowEmpty = allowEmpty;
    node.searchMode = searchMode;
    node.selectSearchLabel = searchLabel;
    node.selectSearchPlaceholder = searchPlaceholder;
    node.selectFocusSearch = focusSearch ? () => true : undefined;
    node.popupClassName = popupClassName;
    node.popupEmptyText = popupEmptyText;
    node.popupMaxHeight = popupMaxHeight;

    if (modelMenu) {
      configureModelMenuWidth(node);
    } else {
      node.popupWidth = popupWidth;
      node.popupMaxWidth = popupMaxWidth;
      node.popupAutoWidth = popupAutoWidth;
    }

    setSelectOptions(node, options, value);
    // 清除原生 title 改由管理器 data-tooltip 或无障碍属性提供，避免系统白底 title 气泡与深色主题冲突。
    const computedTitle = node.title;
    node.removeAttribute("title");
    if (computedTitle) node.dataset.tooltip = computedTitle;
    else delete node.dataset.tooltip;
  }, [
    resolvedTriggerClass,
    ariaLabel,
    disabled,
    allowEmpty,
    searchMode,
    searchLabel,
    searchPlaceholder,
    focusSearch,
    modelMenu,
    popupWidth,
    popupMaxWidth,
    popupAutoWidth,
    popupMaxHeight,
    popupClassName,
    popupEmptyText,
    options,
    value,
  ]);

  return <div className={["harness-select-host", className].filter(Boolean).join(" ")} ref={hostRef} />;
}
