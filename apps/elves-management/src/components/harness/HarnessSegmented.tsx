// 代理管理器分段切换器适配层：直接复用 Harness ui/segmented.js 语义、键盘导航与共享 .ui-segmented 样式。

import * as React from "react";
import { applySegmented, setSegmentedValue, type HarnessSegmentedSize } from "@harness-ui/segmented.js";

export type { HarnessSegmentedSize };

export interface HarnessSegmentedOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  id?: string;
  title?: string;
  ariaLabel?: string;
  ariaControls?: string;
  disabled?: boolean;
  className?: string;
}

export interface HarnessSegmentedProps<T extends string = string> {
  options: readonly HarnessSegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: HarnessSegmentedSize;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  itemClassName?: string;
}

export function HarnessSegmented<T extends string = string>({
  options,
  value,
  onChange,
  size = "md",
  ariaLabel,
  disabled = false,
  className = "",
  itemClassName = "",
}: HarnessSegmentedProps<T>) {
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const disabledRef = React.useRef(disabled);
  disabledRef.current = disabled;

  const restoreControlledFocus = React.useCallback((root: HTMLDivElement | null) => {
    if (!root || !root.isConnected || disabledRef.current) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !root.contains(active)) return;
    const currentValue = String(valueRef.current ?? "");
    if ((active.getAttribute("data-segmented-value") ?? "") === currentValue) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>(".ui-segmented-item"));
    const target =
      items.find(
        (item) => !item.disabled && (item.getAttribute("data-segmented-value") ?? "") === currentValue,
      ) ?? items.find((item) => !item.disabled && item.tabIndex === 0);
    target?.focus({ preventScroll: true });
  }, []);

  React.useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    applySegmented(root, {
      size,
      ariaLabel,
      className,
      disabled,
      onSelect: (nextValue) => {
        // 底层 applySegmented 在键盘导航时会先改写 DOM 选中态并移动焦点；此处立即按受控 value 还原，
        // 过滤 Home/End 同值重复触发，并在父组件受控拒绝切换时于微任务恢复焦点到受控选中项。
        if (rootRef.current) {
          setSegmentedValue(rootRef.current, valueRef.current);
        }
        if (disabledRef.current || nextValue === valueRef.current) {
          queueMicrotask(() => restoreControlledFocus(rootRef.current));
          return;
        }
        onChangeRef.current(nextValue as T);
        queueMicrotask(() => restoreControlledFocus(rootRef.current));
      },
    });
    setSegmentedValue(root, value);
  }, [size, ariaLabel, className, disabled, value, options, restoreControlledFocus]);

  const hasSelectedFocusable = options.some(
    (opt) => opt.value === value && !disabled && !opt.disabled,
  );
  // 仅在存在可用项时指定回退可聚焦项，整体禁用时不给任何项分配 tabIndex=0。
  const fallbackFocusableValue = !hasSelectedFocusable
    ? options.find((opt) => !disabled && !opt.disabled)?.value
    : undefined;

  return (
    <div
      ref={rootRef}
      role="tablist"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={["ui-segmented", size !== "md" ? `ui-segmented--${size}` : "", className]
        .filter(Boolean)
        .join(" ")}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        const itemDisabled = Boolean(disabled || opt.disabled);
        const tabIndex =
          !itemDisabled && (selected || (!hasSelectedFocusable && opt.value === fallbackFocusableValue))
            ? 0
            : -1;
        return (
          <button
            key={opt.value}
            id={opt.id}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-label={opt.ariaLabel}
            aria-controls={opt.ariaControls}
            title={opt.title}
            tabIndex={tabIndex}
            disabled={itemDisabled}
            data-segmented-value={opt.value}
            className={["ui-segmented-item", itemClassName, opt.className].filter(Boolean).join(" ")}
            onClick={() => {
              if (itemDisabled || opt.value === value) return;
              onChange(opt.value);
              queueMicrotask(() => restoreControlledFocus(rootRef.current));
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
