import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "../lib/cn";

export type SkeletonRadius = "sm" | "md" | "lg" | "pill" | "control" | "switch";

const skeletonRadiusClasses: Record<SkeletonRadius, string> = {
  sm: "rounded-[4px]",
  md: "rounded-[6px]",
  lg: "rounded-[10px]",
  pill: "rounded-full",
  control: "rounded-[var(--radius-control,8px)] border border-[color-mix(in_srgb,var(--line)_68%,transparent)]",
  switch: "w-[34px] h-5 rounded-full shrink-0",
};

export interface SkeletonBoxProps extends HTMLAttributes<HTMLSpanElement> {
  width?: number | string;
  height?: number | string;
  rounded?: SkeletonRadius;
  ref?: Ref<HTMLSpanElement>;
}

/*
 * DESIGN.md 第 28 / 101 / 102 条：
 * - 骨架占位结构与尺寸必须贴近最终真实内容，避免加载完成后大幅位移；
 * - 待加载行必须整行纯骨架（禁止同行混搭实字/实控件与骨架），且不再叠加“正在读取…”冗余文字。
 */
export function SkeletonBox({ width, height, rounded = "md", className, style, ref, ...props }: SkeletonBoxProps) {
  const resolvedStyle: CSSProperties = {
    ...(width !== undefined ? { width: typeof width === "number" ? `${width}px` : width } : {}),
    ...(height !== undefined ? { height: typeof height === "number" ? `${height}px` : height } : {}),
    ...style,
  };

  return (
    <span
      ref={ref}
      aria-hidden="true"
      className={cn("elves-skeleton-shimmer inline-block max-w-full align-middle", skeletonRadiusClasses[rounded], className)}
      style={resolvedStyle}
      {...props}
    />
  );
}

export type SkeletonLineVariant = "title" | "sub" | "h2" | "sm";

/*
 * 严格对齐 assets/harness/styles/tokens.css 的四档行高与胶囊条高比例，
 * 确保骨架行与最终文字行 1:1 等高无跳动。
 */
const skeletonLineMetrics: Record<SkeletonLineVariant, { boxClass: string; barClass: string }> = {
  title: { boxClass: "h-[1.5em]", barClass: "h-[0.95em]" },
  sub: { boxClass: "h-[1.2em]", barClass: "h-[0.8em]" },
  h2: { boxClass: "h-[1.5em]", barClass: "h-[1em]" },
  sm: { boxClass: "h-[1.285em]", barClass: "h-[0.82em]" },
};

export interface SkeletonLineProps extends HTMLAttributes<HTMLDivElement> {
  /** 行高档位：title(默认) | sub | h2 | sm */
  variant?: SkeletonLineVariant;
  /** 单行宽度（多行时作为首行至倒数第二行宽度），默认 100% */
  width?: number | string;
  /** 行数，默认 1；>1 时末行自动收缩至 72% 模拟真实段落 */
  lines?: number;
  /** 末行宽度覆盖（多行模式有效） */
  lastLineWidth?: number | string;
  ref?: Ref<HTMLDivElement>;
}

export function SkeletonLine({ variant = "title", width = "100%", lines = 1, lastLineWidth = "72%", className, style, ref, ...props }: SkeletonLineProps) {
  const { boxClass, barClass } = skeletonLineMetrics[variant];
  const resolvedWidth = typeof width === "number" ? `${width}px` : width;
  const resolvedLastWidth = typeof lastLineWidth === "number" ? `${lastLineWidth}px` : lastLineWidth;
  const count = Math.max(1, Math.floor(lines));

  if (count === 1) {
    return (
      <div
        ref={ref}
        aria-hidden="true"
        data-variant={variant}
        className={cn("inline-flex max-w-full items-center align-middle", boxClass, className)}
        style={{ width: resolvedWidth, ...style }}
        {...props}
      >
        <span className={cn("elves-skeleton-shimmer block w-full rounded-[5px]", barClass)} />
      </div>
    );
  }

  return (
    <div ref={ref} aria-hidden="true" data-variant={variant} className={cn("flex w-full min-w-0 flex-col gap-1.5", className)} style={style} {...props}>
      {Array.from({ length: count }, (_, idx) => {
        const isLast = idx === count - 1;
        return (
          <span key={idx} className={cn("inline-flex max-w-full items-center", boxClass)} style={{ width: isLast ? resolvedLastWidth : resolvedWidth }}>
            <span className={cn("elves-skeleton-shimmer block w-full rounded-[5px]", barClass)} />
          </span>
        );
      })}
    </div>
  );
}

export interface RevalidatingContainerProps extends HTMLAttributes<HTMLDivElement> {
  /** 是否处于后台刷新态：保留原内容与滚动位置，顶部叠加 0px 占高 2px 扫描线并轻度降透主体 */
  revalidating: boolean;
  /** 主体容器额外类名 */
  bodyClassName?: string;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

/*
 * 遵循 DESIGN.md 第 29 条与 Elves 后台刷新规范：
 * 已有数据刷新时禁止先清空内容再显示 Loading；通过 0px 占高顶部 2px 扫描线（.ui-revalidating-bar）
 * 与主体轻度降透（opacity-68）表达后台静默刷新，保持布局与滚动位置纹丝不动。
 */
export function RevalidatingContainer({ revalidating, bodyClassName, className, children, ref, ...props }: RevalidatingContainerProps) {
  return (
    <div
      ref={ref}
      aria-busy={revalidating || undefined}
      data-revalidating={revalidating ? "true" : "false"}
      className={cn("ui-revalidating-host relative", revalidating && "is-revalidating", className)}
      {...props}
    >
      <div aria-hidden="true" data-active={revalidating ? "true" : "false"} className="ui-revalidating-bar elves-revalidating-bar" />
      <div
        className={cn("ui-revalidating-body transition-opacity duration-150 motion-reduce:transition-none", revalidating && "opacity-[0.68]", bodyClassName)}
      >
        {children}
      </div>
    </div>
  );
}
