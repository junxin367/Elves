import { type VariantProps, cva } from "class-variance-authority";
import type { HTMLAttributes, Ref } from "react";
import { cn } from "../lib/cn";

/*
 * 统一状态徽章原语：
 * - 尺寸 sm(20px) / md(22px, 默认)，使用 tabular-nums 防止数字计数跳动；
 * - 语义色通过 color-mix 适配深浅双主题与自定义配色；可选 6px 状态圆点满足 DESIGN.md 第 13 条多维状态区分。
 */
export const badgeVariants = cva(
  ["inline-flex shrink-0 items-center gap-[5px] rounded-[6px] border", "font-medium leading-none whitespace-nowrap tabular-nums select-none"],
  {
    variants: {
      variant: {
        neutral: "bg-control-hover border-line text-fg-secondary",
        info: "bg-[color-mix(in_srgb,var(--info,#2563eb)_14%,transparent)] border-[color-mix(in_srgb,var(--info,#2563eb)_32%,transparent)] text-info",
        success:
          "bg-[color-mix(in_srgb,var(--green,#168350)_14%,transparent)] border-[color-mix(in_srgb,var(--green,#168350)_32%,transparent)] text-success-text",
        warning:
          "bg-[color-mix(in_srgb,var(--warning,#a56200)_14%,transparent)] border-[color-mix(in_srgb,var(--warning,#a56200)_32%,transparent)] text-warning-text",
        danger:
          "bg-[color-mix(in_srgb,var(--danger,#b42318)_14%,transparent)] border-[color-mix(in_srgb,var(--danger,#b42318)_32%,transparent)] text-danger-text",
        accent:
          "bg-[color-mix(in_srgb,var(--accent-solid,var(--primary-bg))_15%,transparent)] border-[color-mix(in_srgb,var(--accent-solid,var(--primary-bg))_34%,transparent)] text-accent-text",
      },
      size: {
        sm: "h-5 px-1.5 text-[length:var(--menu-description-font-size,11px)]",
        md: "h-[22px] px-2 text-[length:var(--control-font-size-sm,12px)]",
      },
    },
    defaultVariants: {
      variant: "neutral",
      size: "md",
    },
  },
);

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {
  /** 是否在文字前显示 6px 状态圆点 */
  dot?: boolean;
  ref?: Ref<HTMLSpanElement>;
}

export function Badge({ variant = "neutral", size = "md", dot = false, className, children, ref, ...props }: BadgeProps) {
  return (
    <span ref={ref} data-variant={variant ?? "neutral"} data-size={size ?? "md"} className={cn(badgeVariants({ variant, size }), className)} {...props}>
      {dot ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
