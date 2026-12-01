// 代理管理器开关适配层：直接复用 Harness ui/switch.js 纯控件与共享样式，不内置状态描述文字。

import * as React from "react";
import { applySwitch } from "@harness-ui/switch.js";

export interface HarnessSwitchProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "onChange"> {
  checked?: boolean;
  indeterminate?: boolean;
  busy?: boolean;
  onCheckedChange?: (checked: boolean, event: React.ChangeEvent<HTMLInputElement>) => void;
  onChange?: React.ChangeEventHandler<HTMLInputElement>;
}

export const HarnessSwitch = React.forwardRef<HTMLInputElement, HarnessSwitchProps>(
  (
    {
      checked = false,
      indeterminate = false,
      disabled = false,
      busy = false,
      className = "",
      onCheckedChange,
      onChange,
      "aria-label": ariaLabel,
      ...rest
    },
    forwardedRef,
  ) => {
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    // indeterminate=true 时强制传入 checked=false，避免底层 setSwitchState 用 checked 覆写清掉三态的 false。
    const effectiveChecked = indeterminate ? false : checked;
    const latestSwitchPropsRef = React.useRef({
      checked: effectiveChecked,
      indeterminate,
      disabled,
      busy,
      ariaLabel,
      className,
    });
    latestSwitchPropsRef.current = {
      checked: effectiveChecked,
      indeterminate,
      disabled,
      busy,
      ariaLabel,
      className,
    };

    React.useLayoutEffect(() => {
      if (!innerRef.current) return;
      applySwitch(innerRef.current, {
        checked: effectiveChecked,
        indeterminate,
        disabled,
        busy,
        ariaLabel,
        className,
      });
    }, [effectiveChecked, indeterminate, disabled, busy, ariaLabel, className]);

    return (
      <input
        {...rest}
        ref={(node) => {
          innerRef.current = node;
          if (typeof forwardedRef === "function") forwardedRef(node);
          else if (forwardedRef) forwardedRef.current = node;
        }}
        type="checkbox"
        role={indeterminate ? "checkbox" : "switch"}
        aria-label={ariaLabel}
        aria-checked={indeterminate ? "mixed" : checked}
        aria-busy={busy || undefined}
        checked={effectiveChecked}
        disabled={disabled}
        className={["ui-switch", className].filter(Boolean).join(" ")}
        onChange={(event) => {
          const input = event.currentTarget;
          const nextChecked = input.checked;
          onChange?.(event);
          onCheckedChange?.(nextChecked, event);
          // ui/switch.js 原生 change 监听会先改写 DOM 的 aria-checked/role，原生点击也会清除 indeterminate；
          // 此处先按当前受控 prop 还原并在微任务中核对最新受控状态，防止父组件拒绝变更未重渲染导致状态失步。
          applySwitch(input, latestSwitchPropsRef.current);
          queueMicrotask(() => {
            if (innerRef.current !== input || !input.isConnected) return;
            applySwitch(input, latestSwitchPropsRef.current);
          });
        }}
      />
    );
  },
);
HarnessSwitch.displayName = "HarnessSwitch";
