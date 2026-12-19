import { type VariantProps, cva } from "class-variance-authority";
import type { ButtonHTMLAttributes, MouseEvent, ReactNode, Ref } from "react";
import { cn } from "../lib/cn";
import { Spinner } from "./Spinner";

/*
 * 用户要求普通按钮统一收口到公共按钮组件（Button）：
 * 遵循根 DESIGN.md 普通 Button 规范：宽度按内容自适应居中，最小宽度为高度的 1.5 倍（48px / 54px / 60px）确保紧凑/短字始终宽大于高，
 * 左右内边距通过 --ui-control-pad-x 在 360px～760px 视口连续线性收缩（10px→5px；紧凑模式固定 5px），图标与当前按钮文字等大（1em）
 * 且整体水平垂直居中、图文间距 5px，高度档位 32px / 36px（默认）/ 40px；图标按钮（iconOnly）为正方形热区豁免 1.5× 比例规则；
 * 遵循操作控件禁选文字（select-none）与 1px 内描边焦点（.elves-focus-ring），最外缘与原外框对齐不跳动。
 * 按 v0.1.3 基线还原（UIP-0014 / UIP-0281 / UIP-0350）：移除 Tailwind transition 覆盖，统一沿用 motion-overlays.css @layer base button 规则（background-color/border-color/opacity 0.15s ease）。
 */
export const buttonVariants = cva(
  [
    "elves-focus-ring",
    "relative inline-flex shrink-0 items-center justify-center gap-[5px] max-w-full",
    "rounded-[var(--radius-control,8px)] border py-0 font-medium leading-[1.2] whitespace-nowrap",
    "select-none touch-manipulation cursor-pointer",
    "[&_svg]:shrink-0",
  ],
  {
    variants: {
      variant: {
        primary: [
          "bg-button-bg text-button-fg border-[var(--surface-button-outline,var(--button-outline,transparent))]",
          "hover:enabled:bg-button-hover active:enabled:bg-button-active",
          "disabled:hover:bg-button-bg disabled:active:bg-button-bg disabled:border-[var(--surface-button-outline,var(--button-outline,transparent))]",
        ],
        secondary: ["bg-control text-fg border-line", "hover:enabled:bg-control-hover active:enabled:bg-hover"],
        accent: [
          "bg-accent-solid text-on-accent border-accent-solid",
          "hover:enabled:bg-accent-solid-hover active:enabled:bg-accent-solid-active",
          "disabled:hover:bg-accent-solid disabled:active:bg-accent-solid",
        ],
        danger: [
          "bg-danger-solid text-on-danger-solid border-danger-solid",
          "hover:enabled:bg-danger-solid-hover active:enabled:bg-danger-solid-active",
          "disabled:hover:bg-danger-solid disabled:active:bg-danger-solid",
        ],
        "danger-soft": [
          "border-[color-mix(in_srgb,var(--danger)_45%,transparent)] bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-danger",
          "hover:enabled:bg-[color-mix(in_srgb,var(--danger)_20%,transparent)] active:enabled:bg-[color-mix(in_srgb,var(--danger)_26%,transparent)]",
          "disabled:hover:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] disabled:active:bg-[color-mix(in_srgb,var(--danger)_12%,transparent)]",
        ],
        ghost: ["bg-transparent text-fg border-transparent", "hover:enabled:bg-hover active:enabled:bg-hover"],
        // 用户要求（2026-12-18，对齐 6072e9be6 shared-ui.css:26、tokens.css:142 与 conversation.css:4）：
        // Harness 纯图标及透明行内按钮悬停/按压保持透明无灰底，仅按需改变前景色并在按压时降透至 0.65，不继承 ghost 的 hover:bg-hover。
        plain: ["bg-transparent text-fg border-transparent", "active:enabled:opacity-65"],
        text: ["bg-transparent text-fg border-transparent", "hover:enabled:bg-control-hover active:enabled:bg-hover"],
      },
      size: {
        sm: "h-8 min-h-8 min-w-[48px] text-[length:var(--control-font-size-sm,12px)]",
        md: "h-9 min-h-9 min-w-[54px] text-[length:var(--control-font-size-md,13px)]",
        lg: "h-10 min-h-10 min-w-[60px] text-[length:var(--control-font-size-lg,14px)]",
      },
      compact: {
        false: "px-[var(--ui-control-pad-x,10px)]",
        true: "px-[5px]",
      },
      iconOnly: {
        false: "",
        true: "p-0",
      },
    },
    compoundVariants: [
      { iconOnly: true, size: "sm", className: "w-8 min-w-8" },
      { iconOnly: true, size: "md", className: "w-9 min-w-9" },
      { iconOnly: true, size: "lg", className: "w-10 min-w-10" },
    ],
    defaultVariants: {
      variant: "secondary",
      size: "md",
      compact: false,
      iconOnly: false,
    },
  },
);

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color">, VariantProps<typeof buttonVariants> {
  /** 加载态：锁定按钮原有宽度防抖动、阻止重复点击并在居中叠放星轨指示器（DESIGN.md 第 30/49 条） */
  loading?: boolean;
  /** 前置图标（与文字等大 1em，间距 5px） */
  leadingIcon?: ReactNode;
  /** 后置图标（与文字等大 1em，间距 5px） */
  trailingIcon?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = "secondary",
  size = "md",
  compact = false,
  iconOnly = false,
  loading = false,
  disabled = false,
  leadingIcon,
  trailingIcon,
  type = "button",
  className,
  children,
  onClick,
  ref,
  "aria-busy": ariaBusyProp,
  ...props
}: ButtonProps) {
  const isBusy = Boolean(loading || ariaBusyProp === true || ariaBusyProp === "true");
  const isBlocked = disabled || loading;

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    // 按 6072e9be6 恢复（LP-0801）：旧位置 assets/harness/ui/button.js:170
    const domBusy = typeof event.currentTarget?.getAttribute === "function" && event.currentTarget.getAttribute("aria-busy") === "true";
    if (isBlocked || isBusy || domBusy) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (typeof onClick === "function") {
      onClick(event);
    }
  };

  return (
    <button
      ref={ref}
      type={type}
      disabled={isBlocked}
      aria-busy={isBusy ? "true" : undefined}
      data-loading={loading ? "true" : undefined}
      data-variant={variant ?? "secondary"}
      data-size={size ?? "md"}
      onClick={handleClick}
      className={cn(
        buttonVariants({ variant, size, compact, iconOnly }),
        // 对齐 6072e9be6 基线：加载态（含外部直传 aria-busy="true" 或同时传 loading+disabled）保留 100% 不透明与 wait 光标，普通禁用态统一 0.45
        isBusy ? "disabled:opacity-100 disabled:cursor-wait" : "disabled:opacity-45 disabled:cursor-not-allowed",
        className,
      )}
      {...props}
    >
      {/* 保留原有子节点排版占位（visibility: hidden），确保切入 loading 零宽度跳动；
          对齐 6072e9be6 shared-ui.css:27,37：带文字按钮内图标严格等大 1em，而 iconOnly 纯图标按钮保留传入 Icon 的真实尺寸（16/18/20px）不得被 1em 压小 */}
      <span className={cn("inline-flex min-w-0 items-center justify-center gap-[5px]", !iconOnly && "[&>svg]:h-[1em] [&>svg]:w-[1em]", loading && "invisible")}>
        {leadingIcon ? (
          <span className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full">{leadingIcon}</span>
        ) : null}
        {children !== undefined && children !== null ? iconOnly ? children : <span className="min-w-0 truncate">{children}</span> : null}
        {trailingIcon ? (
          <span className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full">{trailingIcon}</span>
        ) : null}
      </span>
      {loading ? (
        <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
          <Spinner size={16} />
        </span>
      ) : null}
    </button>
  );
}
