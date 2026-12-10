// 代理管理器公共按钮适配层：直接复用 Harness ui/button.js 的类名契约、变体、高度档位与锁宽 Loading 行为。

import * as React from "react";
import { CometSpinnerSvg } from "./CometSpinnerSvg";
import {
  applyButton,
  BUTTON_SIZES,
  BUTTON_VARIANTS,
  type HarnessButtonSize,
  type HarnessButtonVariant,
} from "@harness-ui/button.js";

export type { HarnessButtonSize, HarnessButtonVariant };

export interface HarnessButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  variant?: HarnessButtonVariant;
  size?: HarnessButtonSize;
  compact?: boolean;
  loading?: boolean;
  busyLabel?: string;
  title?: string;
}

function assignRef<T>(ref: React.ForwardedRef<T>, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

const VALID_VARIANTS = new Set<string>(BUTTON_VARIANTS);
const VALID_SIZES = new Set<string>(BUTTON_SIZES);

export const HarnessButton = React.forwardRef<HTMLButtonElement, HarnessButtonProps>(
  (
    {
      variant = "secondary",
      size = "md",
      compact = false,
      loading = false,
      busyLabel,
      disabled = false,
      type = "button",
      title,
      className = "",
      onClick,
      children,
      "aria-label": ariaLabel,
      ...rest
    },
    forwardedRef,
  ) => {
    const innerRef = React.useRef<HTMLButtonElement | null>(null);
    const safeVariant: HarnessButtonVariant = VALID_VARIANTS.has(variant) ? variant : "secondary";
    const safeSize: HarnessButtonSize = VALID_SIZES.has(size) ? size : "md";

    React.useLayoutEffect(() => {
      if (!innerRef.current) return;
      applyButton(innerRef.current, {
        variant: safeVariant,
        size: safeSize,
        compact,
        type,
        className,
      });
    }, [safeVariant, safeSize, compact, type, className]);

    const isDisabled = Boolean(disabled || loading);
    const tooltip = typeof title === "string" && title.trim() ? title.trim() : undefined;
    const resolvedAriaLabel = loading && busyLabel ? busyLabel : ariaLabel;

    // 同步首帧类名以防闪烁；applyButton 在布局阶段补齐全部语义等价类（如 primary / text-button / danger-button）。
    const initialClassName = [
      "ui-button",
      `ui-button--${safeVariant}`,
      `ui-button--${safeSize}`,
      compact ? "ui-button--compact" : "",
      className,
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <button
        {...rest}
        ref={(node) => {
          innerRef.current = node;
          assignRef(forwardedRef, node);
        }}
        aria-busy={loading ? "true" : undefined}
        aria-label={resolvedAriaLabel}
        className={initialClassName}
        data-tooltip={rest["data-tooltip" as keyof typeof rest] ?? tooltip}
        disabled={isDisabled}
        onClick={(event) => {
          if (isDisabled) {
            event.preventDefault();
            return;
          }
          onClick?.(event);
        }}
        type={type}
      >
        <span className="ui-button-content">{children}</span>
        <span className="ui-button-spinner" aria-hidden="true">
          {loading ? <CometSpinnerSvg /> : null}
        </span>
      </button>
    );
  },
);
HarnessButton.displayName = "HarnessButton";

export interface HarnessIconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  variant?: "ghost" | "outline";
  size?: "sm" | "md";
  title?: string;
}

// 遵循 DESIGN.md 与 product-behavior.md#公共-button 豁免规则：纯图标按钮使用方形 .icon-button，不套用 1.5 倍最小宽。
export const HarnessIconButton = React.forwardRef<HTMLButtonElement, HarnessIconButtonProps>(
  (
    {
      variant = "ghost",
      size = "sm",
      type = "button",
      title,
      className = "",
      "aria-label": ariaLabel,
      children,
      ...rest
    },
    ref,
  ) => {
    const tooltip = typeof title === "string" && title.trim() ? title.trim() : undefined;
    const classes = [
      "icon-button",
      "manager-icon-button",
      size === "md" ? "manager-icon-button--md" : "",
      variant === "outline" ? "manager-icon-button--outline" : "",
      className,
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <button
        {...rest}
        ref={ref}
        aria-label={ariaLabel ?? tooltip}
        className={classes}
        data-tooltip={rest["data-tooltip" as keyof typeof rest] ?? tooltip}
        type={type}
      >
        {children}
      </button>
    );
  },
);
HarnessIconButton.displayName = "HarnessIconButton";
