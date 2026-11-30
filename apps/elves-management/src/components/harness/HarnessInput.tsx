// 代理管理器输入框适配层：直接复用 Harness ui/input.js 的普通单行输入、带单位后缀数字框与后置操作图标输入框。

import * as React from "react";
import {
  applyActionInput,
  applyTextInput,
  applyUnitInput,
  type HarnessInputSize,
} from "@harness-ui/input.js";

export type { HarnessInputSize };

function assignRef<T>(ref: React.ForwardedRef<T>, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

export interface HarnessInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size" | "width"> {
  size?: HarnessInputSize;
  width?: number | string | null;
  compact?: boolean;
}

export const HarnessInput = React.forwardRef<HTMLInputElement, HarnessInputProps>(
  ({ size = "md", width = null, compact = false, className = "", type = "text", ...rest }, forwardedRef) => {
    const innerRef = React.useRef<HTMLInputElement | null>(null);

    React.useLayoutEffect(() => {
      if (!innerRef.current) return;
      applyTextInput(innerRef.current, { size, width, compact, className });
    }, [size, width, compact, className]);

    const initialClassName = [
      "ui-input",
      `ui-input--${size}`,
      compact ? "ui-input--compact" : "",
      className,
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <input
        {...rest}
        ref={(node) => {
          innerRef.current = node;
          assignRef(forwardedRef, node);
        }}
        className={initialClassName}
        type={type}
      />
    );
  },
);
HarnessInput.displayName = "HarnessInput";

export interface HarnessUnitInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size" | "width"> {
  unit: string;
  size?: HarnessInputSize;
  width?: number | string | null;
  compact?: boolean;
  wrapClassName?: string;
  unitClassName?: string;
}

export const HarnessUnitInput = React.forwardRef<HTMLInputElement, HarnessUnitInputProps>(
  (
    {
      unit,
      size = "md",
      width = null,
      compact = false,
      className = "",
      wrapClassName = "",
      unitClassName = "",
      type = "number",
      inputMode = "numeric",
      ...rest
    },
    forwardedRef,
  ) => {
    const wrapRef = React.useRef<HTMLSpanElement | null>(null);

    React.useLayoutEffect(() => {
      if (!wrapRef.current) return;
      applyUnitInput(wrapRef.current, {
        size,
        width,
        compact,
        className: wrapClassName,
        inputClassName: className,
        unitClassName,
      });
    }, [size, width, compact, wrapClassName, className, unitClassName]);

    const initialWrapClass = [
      "ui-input-unit",
      `ui-input-unit--${size}`,
      compact ? "ui-input-unit--compact" : "",
      wrapClassName,
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <span className={initialWrapClass} ref={wrapRef}>
        <input
          {...rest}
          ref={forwardedRef}
          className={["ui-input-unit-field", className].filter(Boolean).join(" ")}
          inputMode={inputMode}
          type={type}
        />
        <span className={["ui-input-unit-suffix", unitClassName].filter(Boolean).join(" ")} aria-hidden="true">
          {unit}
        </span>
      </span>
    );
  },
);
HarnessUnitInput.displayName = "HarnessUnitInput";

export interface HarnessActionInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size" | "width"> {
  size?: HarnessInputSize;
  width?: number | string | null;
  compact?: boolean;
  wrapClassName?: string;
  actions: React.ReactNode;
}

// 遵循 DESIGN.md 第 12.1 / 56.1 条：带后置图标（显隐/复制等）的输入框由外层 Flex 边框容器承载统一高度、边框与焦点，
// 操作按钮使用 .ui-input-action-btn 撑满容器全高、最小宽 32px、图标固定 16px。
export const HarnessActionInput = React.forwardRef<HTMLInputElement, HarnessActionInputProps>(
  (
    {
      size = "md",
      width = null,
      compact = false,
      className = "",
      wrapClassName = "",
      actions,
      type = "text",
      ...rest
    },
    forwardedRef,
  ) => {
    const wrapRef = React.useRef<HTMLDivElement | null>(null);

    React.useLayoutEffect(() => {
      if (!wrapRef.current) return;
      applyActionInput(wrapRef.current, {
        size,
        width,
        compact,
        className: wrapClassName,
        inputClassName: className,
      });
    }, [size, width, compact, wrapClassName, className]);

    const initialWrapClass = [
      "ui-input-action-wrap",
      `ui-input-action-wrap--${size}`,
      compact ? "ui-input-action-wrap--compact" : "",
      wrapClassName,
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div className={initialWrapClass} ref={wrapRef}>
        <input
          {...rest}
          ref={forwardedRef}
          className={["ui-input-action-field", className].filter(Boolean).join(" ")}
          type={type}
        />
        <div className="ui-input-action-buttons">{actions}</div>
      </div>
    );
  },
);
HarnessActionInput.displayName = "HarnessActionInput";

export interface HarnessInputActionButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  title?: string;
}

export const HarnessInputActionButton = React.forwardRef<HTMLButtonElement, HarnessInputActionButtonProps>(
  ({ type = "button", title, className = "", "aria-label": ariaLabel, children, ...rest }, ref) => {
    const tooltip = typeof title === "string" && title.trim() ? title.trim() : undefined;
    return (
      <button
        {...rest}
        ref={ref}
        aria-label={ariaLabel ?? tooltip}
        className={["ui-input-action-btn", className].filter(Boolean).join(" ")}
        data-tooltip={rest["data-tooltip" as keyof typeof rest] ?? tooltip}
        type={type}
      >
        {children}
      </button>
    );
  },
);
HarnessInputActionButton.displayName = "HarnessInputActionButton";
