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

function syncSelectTooltip(node: HarnessSelectTrigger) {
  // 清除 ui/select.js 写入的原生 title，改由管理器 data-tooltip 提供，避免系统白底 title 气泡与深色主题冲突。
  const computedTitle = node.title;
  node.removeAttribute("title");
  if (computedTitle) node.dataset.tooltip = computedTitle;
  else delete node.dataset.tooltip;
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
  const lastOptionsSyncKeyRef = React.useRef<string | null>(null);
  const lastSyncedDomValueRef = React.useRef<string | null>(null);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  const resolvedId = id || `harness-select-${autoId.replace(/:/g, "")}`;
  const resolvedTriggerClass = [
    `select-trigger--${size}`,
    compact ? "select-trigger--compact" : "",
    triggerClassName,
  ]
    .filter(Boolean)
    .join(" ");

  const optionsSyncKey = React.useMemo(
    () =>
      JSON.stringify({
        ariaLabel,
        allowEmpty,
        value,
        options: options.map((opt) => [
          opt.value,
          opt.label,
          opt.description ?? "",
          opt.descriptionPlacement ?? "",
          opt.searchText ?? "",
          opt.icon ?? "",
          Boolean(opt.disabled),
          Boolean(opt.danger),
          Boolean(opt.footer),
          Boolean(opt.separatorBefore),
        ]),
      }),
    [ariaLabel, allowEmpty, value, options],
  );

  React.useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const node = selectControl(resolvedId, ariaLabel, options, value, resolvedTriggerClass);
    syncSelectTooltip(node);
    const handleChange = () => {
      const nextSelected = node.value as T;
      syncSelectTooltip(node);
      onChangeRef.current(nextSelected);
      // 父组件受控拒绝变更且未触发重渲染时，在微任务中核对最新受控 value 并还原 DOM 展示与 tooltip。
      queueMicrotask(() => {
        if (triggerRef.current !== node) return;
        const controlled = String(valueRef.current ?? "");
        if (node.value !== controlled && node.value !== lastSyncedDomValueRef.current) {
          setSelectOptions(node, optionsRef.current, valueRef.current);
          lastSyncedDomValueRef.current = node.value;
          syncSelectTooltip(node);
        } else if (node.hasAttribute("title")) {
          syncSelectTooltip(node);
        }
      });
    };
    node.addEventListener("change", handleChange);
    triggerRef.current = node;
    lastOptionsSyncKeyRef.current = null;
    lastSyncedDomValueRef.current = node.value;
    host.replaceChildren(node);

    return () => {
      node.removeEventListener("change", handleChange);
      if (activePopup?.trigger === node) closePopup(false);
      if (triggerRef.current === node) triggerRef.current = null;
      lastOptionsSyncKeyRef.current = null;
      lastSyncedDomValueRef.current = null;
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
    if (disabled && activePopup?.trigger === node) {
      closePopup(false);
    }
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

    // 仅在选项元信息变化，或 DOM 值与受控 value 失步（如父组件拒绝变更后重渲染）时同步 DOM，
    // 避免轮询重渲染导致已展开的下拉菜单重建闪烁。
    const controlledValue = String(value ?? "");
    const domValueOutOfSync =
      node.value !== controlledValue && node.value !== lastSyncedDomValueRef.current;
    if (lastOptionsSyncKeyRef.current !== optionsSyncKey || domValueOutOfSync) {
      setSelectOptions(node, options, value);
      lastOptionsSyncKeyRef.current = optionsSyncKey;
      lastSyncedDomValueRef.current = node.value;
      syncSelectTooltip(node);
    } else if (node.hasAttribute("title")) {
      syncSelectTooltip(node);
    }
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
    optionsSyncKey,
  ]);

  return <div className={["harness-select-host", className].filter(Boolean).join(" ")} ref={hostRef} />;
}
