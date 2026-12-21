import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  type FocusEvent,
  type InputHTMLAttributes,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn";

export type InputControlSize = "sm" | "md" | "lg";
export type InputWidthPreset = 80 | 100 | 120 | 160 | 200 | 240 | "full" | "auto";

const controlHeightClasses: Record<InputControlSize, string> = {
  sm: "h-8 min-h-8 text-[length:var(--control-font-size-sm,12px)]",
  md: "h-9 min-h-9 text-[length:var(--control-font-size-md,13px)]",
  lg: "h-10 min-h-10 text-[length:var(--control-font-size-lg,14px)]",
};

function resolveControlWidthStyle(width: InputWidthPreset | number | undefined): CSSProperties | undefined {
  if (width === undefined || width === "full" || width === "auto") return undefined;
  if (typeof width === "number" && Number.isFinite(width)) {
    // 像素定宽接入 360px～760px 视口连续线性收缩公式（100%→75%，最小宽 60px 兜底）
    return { width: `calc(${width} * var(--ui-narrow-unit, 1px))` };
  }
  return undefined;
}

function assignRef<T>(target: Ref<T> | undefined, value: T | null) {
  if (!target) return;
  if (typeof target === "function") {
    target(value);
  } else {
    target.current = value;
  }
}

export interface ActionInputButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  /** 可访问名称（图标按钮必须具备可访问名称，DESIGN.md 第 56 条） */
  label: string;
  ref?: Ref<HTMLButtonElement>;
}

/*
 * 遵循 Elves 方案 C（纯净透明无底框后置动作按钮）：
 * 保持 ≥32px × 全高透明热区，Hover 与 Active 不铺贴边灰块，仅图标提亮至 --text / 按压微缩 0.9；
 * 键盘 Tab 聚焦时外框承接单一 1px 内描边，按钮自身以 22×22px 居中轻圆环提示当前落点。
 */
export function ActionInputButton({ label, title, className, children, disabled, ref, ...props }: ActionInputButtonProps) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      className={cn(
        "relative inline-flex h-full min-h-0 min-w-8 shrink-0 items-center justify-center",
        "border-0 bg-transparent px-2 py-0 text-muted cursor-pointer select-none touch-manipulation",
        // 用户要求（2026-12-21）：去除动作按钮 hover 视觉变化，仅保留光标与 Active/Focus-visible 状态。
        "transition-[color,opacity] duration-150 motion-reduce:transition-none",
        "active:not-disabled:opacity-70",
        "[&>svg]:relative [&>svg]:z-[1] [&>svg]:transition-transform [&>svg]:duration-150 motion-reduce:[&>svg]:transition-none",
        "active:not-disabled:[&>svg]:scale-90 motion-reduce:active:not-disabled:[&>svg]:scale-100",
        "focus-visible:outline-none focus-visible:text-fg",
        "focus-visible:before:content-[''] focus-visible:before:pointer-events-none focus-visible:before:absolute focus-visible:before:h-[22px] focus-visible:before:w-[22px] focus-visible:before:rounded-full focus-visible:before:border focus-visible:before:border-focus-ring focus-visible:before:bg-[color-mix(in_srgb,var(--focus-ring)_12%,transparent)]",
        "disabled:opacity-45 disabled:cursor-not-allowed",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

export interface ActionInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  /** 高度档位：sm(32px) | md(36px, 默认) | lg(40px) */
  size?: InputControlSize;
  /** 宽度档位，默认 "full" 弹性撑满父容器 */
  width?: InputWidthPreset | number;
  /** 紧凑模式固定 5px 水平内边距 */
  compact?: boolean;
  /** 校验无效态：单圈错误色 1px 内描边（DESIGN.md 第 42.1 / 42.2 条） */
  invalid?: boolean;
  /** 可选前置图标 */
  leadingIcon?: ReactNode;
  /** 后置透明操作按钮槽（如密钥显隐、复制等，建议使用 ActionInputButton） */
  actions?: ReactNode;
  /** 内部 <input> 额外类名 */
  inputClassName?: string;
  /** 后置操作区额外类名 */
  actionsClassName?: string;
  ref?: Ref<HTMLInputElement>;
}

/*
 * 带后置透明操作按钮槽的单行输入框（对齐 assets/harness/ui/input.js createActionInput）：
 * - 外层 Flex 容器承载统一边框、悬停与单圈 1px 内描边，内部输入区弹性伸缩不被挤压；
 * - 显式维护 data-input-focused 状态：指针态点击复制/显隐按钮不令整框滞留焦点框，
 *   键盘聚焦输入或后置按钮时外框统一呈现单圈 1px 内描边，消除双层套框。
 */
export function ActionInput({
  size = "md",
  width = "full",
  compact = false,
  invalid = false,
  leadingIcon,
  actions,
  type = "text",
  disabled = false,
  className,
  inputClassName,
  actionsClassName,
  style,
  onFocus,
  onBlur,
  ref,
  ...props
}: ActionInputProps) {
  const [inputFocused, setInputFocused] = useState(false);
  const padX = compact ? "5px" : "var(--ui-control-pad-x, 10px)";
  const widthStyle = resolveControlWidthStyle(width);

  const handleInputFocus = (event: FocusEvent<HTMLInputElement>) => {
    setInputFocused(true);
    onFocus?.(event);
  };

  const handleInputBlur = (event: FocusEvent<HTMLInputElement>) => {
    setInputFocused(false);
    onBlur?.(event);
  };

  return (
    <div
      data-input-focused={inputFocused ? "true" : undefined}
      data-invalid={invalid ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      style={{ ...widthStyle, ...style }}
      className={cn(
        "flex min-w-[60px] max-w-full items-center rounded-[var(--radius-control,8px)] border border-line",
        "bg-composer text-fg font-sans leading-[1.4]",
        "transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))] motion-reduce:transition-none",
        width === "full" && "w-full",
        width === "auto" && "w-auto",
        // 用户要求（2026-12-21）：去除 ActionInput 外框 hover 视觉变化，仅保留光标与 Focus/Invalid/Disabled 状态。
        // 输入框聚焦或键盘 Tab 聚焦内部动作按钮时，外框承接单一 1px 内描边（DESIGN.md 第 42.1 / 42.2 条）
        inputFocused && "outline outline-1 -outline-offset-1 outline-focus-ring border-transparent",
        "has-[:focus-visible]:outline has-[:focus-visible]:outline-1 has-[:focus-visible]:-outline-offset-1 has-[:focus-visible]:outline-focus-ring has-[:focus-visible]:border-transparent",
        invalid && "border-danger",
        invalid && inputFocused && "outline-danger border-transparent",
        invalid && "has-[:focus-visible]:outline-danger has-[:focus-visible]:border-transparent",
        disabled && "opacity-45 cursor-not-allowed",
        controlHeightClasses[size],
        className,
      )}
    >
      {leadingIcon ? (
        <span
          className="inline-flex shrink-0 items-center justify-center text-muted [&>svg]:h-[15px] [&>svg]:w-[15px]"
          style={{ paddingLeft: padX }}
          aria-hidden="true"
        >
          {leadingIcon}
        </span>
      ) : null}

      <input
        ref={ref}
        type={type}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onFocus={handleInputFocus}
        onBlur={handleInputBlur}
        style={{
          paddingLeft: leadingIcon ? "var(--ui-control-gap-tight, 6px)" : padX,
          paddingRight: actions ? "0px" : padX,
        }}
        className={cn(
          "h-full min-h-0 min-w-0 flex-1 border-0 bg-transparent text-inherit",
          "font-inherit text-[length:inherit] leading-[1.4] outline-none shadow-none",
          "placeholder:text-muted disabled:cursor-not-allowed",
          type === "number" && "elves-number-input",
          inputClassName,
        )}
        {...props}
      />

      {actions ? (
        <div
          className={cn(
            "inline-flex h-full shrink-0 items-stretch",
            "[&>*:last-child]:pr-[var(--ui-control-pad-x,10px)]",
            compact && "[&>*:last-child]:pr-[5px]",
            actionsClassName,
          )}
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
}

export interface UnitInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "type"> {
  /** 右侧内嵌单位后缀（如 "ms"、"tokens"、"%"、"px"） */
  unit: ReactNode;
  /** 高度档位：sm(32px) | md(36px, 默认) | lg(40px) */
  size?: InputControlSize;
  /** 宽度档位，遵循 DESIGN.md 普通单行 Input 未指定默认 100px */
  width?: InputWidthPreset | number;
  /** 紧凑模式固定 5px 水平内边距与 4px 间距 */
  compact?: boolean;
  /** 校验无效态：单圈错误色 1px 内描边（DESIGN.md 第 42.1 / 42.2 条） */
  invalid?: boolean;
  /** 允许覆盖原生 input type，默认 "number"（隐藏原生 spin button） */
  type?: "number" | "text";
  inputClassName?: string;
  unitClassName?: string;
  ref?: Ref<HTMLInputElement>;
}

/*
 * 用户要求设置页带单位后缀数字框统一收口到公共组件（UnitInput）：
 * 遵循根 DESIGN.md 普通单行 Input 规范：三档高度 32/36（默认）/40px，宽度档位 80/100（默认）/120/160/200/240px（最小宽 60px），
 * 宽度与左右内边距在 360px～760px 视口连续线性收缩（宽度 100%→75%、内边距 10px→5px、图文间距 6px→4px；紧凑模式固定 5px/4px），
 * 输入数值统一左对齐、单位后缀靠右内嵌并以静音辅助色呈现，隐藏原生上下微调箭头，
 * 焦点与校验无效统一采用单圈 1px 内描边（Inside Stroke），状态切换不改变外框尺寸；
 * 点击单位后缀区域自动将焦点转发到内部输入框。
 */
export function UnitInput({
  unit,
  size = "md",
  width = 100,
  compact = false,
  invalid = false,
  type = "number",
  inputMode = "numeric",
  disabled = false,
  className,
  inputClassName,
  unitClassName,
  style,
  ref,
  ...props
}: UnitInputProps) {
  const internalRef = useRef<HTMLInputElement | null>(null);
  const padX = compact ? "5px" : "var(--ui-control-pad-x, 10px)";
  const gap = compact ? "4px" : "var(--ui-control-gap-tight, 6px)";
  const widthStyle = resolveControlWidthStyle(width);

  const setInputRef = (node: HTMLInputElement | null) => {
    internalRef.current = node;
    assignRef(ref, node);
  };

  const handleContainerPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const input = internalRef.current;
    if (!input || disabled || event.target === input) return;
    event.preventDefault();
    input.focus({ preventScroll: true });
  };

  return (
    <div
      data-invalid={invalid ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      onPointerDown={handleContainerPointerDown}
      style={{ paddingInline: padX, gap, ...widthStyle, ...style }}
      className={cn(
        "inline-flex min-w-[60px] max-w-full shrink-0 items-center rounded-[var(--radius-control,8px)] border border-line",
        "bg-composer text-fg font-sans leading-[1.4] tabular-nums cursor-text",
        "transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))] motion-reduce:transition-none",
        width === "full" && "w-full",
        width === "auto" && "w-auto",
        // 用户要求（2026-12-21）：去除 UnitInput 外框 hover 视觉变化，仅保留光标与 Focus/Invalid/Disabled 状态。
        // DESIGN.md 第 42.1 / 42.2 条：单圈 1px 内描边
        "focus-within:outline focus-within:outline-1 focus-within:-outline-offset-1 focus-within:outline-focus-ring focus-within:border-transparent",
        invalid && "border-danger focus-within:outline-danger focus-within:border-transparent",
        disabled && "opacity-45 cursor-not-allowed",
        controlHeightClasses[size],
        className,
      )}
    >
      <input
        ref={setInputRef}
        type={type}
        inputMode={inputMode}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        className={cn(
          "elves-number-input h-full min-h-0 min-w-0 flex-1 border-0 bg-transparent p-0 text-left text-inherit",
          "font-inherit text-[length:inherit] leading-[1.4] tabular-nums outline-none shadow-none",
          "placeholder:text-muted disabled:cursor-not-allowed",
          inputClassName,
        )}
        {...props}
      />
      <span
        aria-hidden="true"
        className={cn("shrink-0 whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] leading-none text-muted select-none", unitClassName)}
      >
        {unit}
      </span>
    </div>
  );
}
