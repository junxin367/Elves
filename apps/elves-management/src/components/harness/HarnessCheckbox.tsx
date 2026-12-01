// 代理管理器复选框适配层：直接复用 Harness ui/checkbox.js 纯控件与共享样式，不内置描述文字。

import * as React from "react";
import { applyCheckbox } from "@harness-ui/checkbox.js";

export interface HarnessCheckboxProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "onChange"> {
  checked?: boolean;
  indeterminate?: boolean;
  onCheckedChange?: (checked: boolean, event: React.ChangeEvent<HTMLInputElement>) => void;
  onChange?: React.ChangeEventHandler<HTMLInputElement>;
}

export const HarnessCheckbox = React.forwardRef<HTMLInputElement, HarnessCheckboxProps>(
  (
    {
      checked = false,
      indeterminate = false,
      disabled = false,
      className = "",
      onCheckedChange,
      onChange,
      "aria-label": ariaLabel,
      ...rest
    },
    forwardedRef,
  ) => {
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    // indeterminate=true 时强制传入 checked=false，避免底层 setCheckboxState 用 checked 覆盖掉半选的未勾选底值。
    const effectiveChecked = indeterminate ? false : checked;

    React.useLayoutEffect(() => {
      if (!innerRef.current) return;
      applyCheckbox(innerRef.current, {
        checked: effectiveChecked,
        indeterminate,
        disabled,
        ariaLabel,
        className,
      });
    }, [effectiveChecked, indeterminate, disabled, ariaLabel, className]);

    return (
      <input
        {...rest}
        ref={(node) => {
          innerRef.current = node;
          if (typeof forwardedRef === "function") forwardedRef(node);
          else if (forwardedRef) forwardedRef.current = node;
        }}
        type="checkbox"
        aria-label={ariaLabel}
        checked={effectiveChecked}
        disabled={disabled}
        className={["ui-checkbox", className].filter(Boolean).join(" ")}
        onChange={(event) => {
          const input = event.currentTarget;
          const nextChecked = input.checked;
          onChange?.(event);
          onCheckedChange?.(nextChecked, event);
          // 原生点击会清除 input.indeterminate；若外部受控 prop 尚未（或拒绝）切换，需先恢复 DOM 半选态直到 prop 真正更新。
          if (indeterminate) {
            applyCheckbox(input, {
              checked: false,
              indeterminate: true,
              disabled,
              ariaLabel,
              className,
            });
          }
        }}
      />
    );
  },
);
HarnessCheckbox.displayName = "HarnessCheckbox";
