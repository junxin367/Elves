import { type VariantProps, cva } from "class-variance-authority";
import {
  type ChangeEvent,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn";

/*
 * DESIGN.md 第 4.2 节普通 Input 规范与第 42.1 / 42.2 条单圈 1px 内描边：
 * - 三档高度 sm(32px) / md(36px, 默认) / lg(40px)，与同行 Button / Select 等高（第 39.4 条）；
 * - 水平内边距复用 360px～760px 连续线性收缩令牌（默认 10px → 5px），compact 模式固定 5px；
 * - 正常聚焦显示 1px focus-ring 内描边并隐藏原边框避免双圈；invalid 聚焦改用错误色单圈内描边；
 * - 数字类型隐藏浏览器原生 spin button，使用等宽数字（tabular-nums）。
 * 按 v0.1.3 基线还原（UIP-0057 / UIP-0058）：显式声明 py-0 消除跳过 Preflight 后的 UA 上下 1px 内边距，
 * 将 leading-[1.4] 置于各 size 档位字号类名之后防 tailwind-merge 剥离（13px 下恢复 18.2px 行高），
 * 并移除 Tailwind transition 覆盖以沿用 motion-overlays.css @layer base 的 0.15s ease 过渡。
 */
export const inputVariants = cva(
  [
    "block min-w-[60px] max-w-full rounded-[var(--radius-control,8px)] border border-line py-0",
    "bg-composer text-fg font-sans",
    "placeholder:text-muted",
    "hover:not-disabled:not-focus:bg-composer-hover hover:not-disabled:not-focus:placeholder:text-fg-secondary",
    "focus:outline focus:outline-1 focus:-outline-offset-1 focus:outline-focus-ring focus:border-transparent",
    "aria-[invalid=true]:border-danger aria-[invalid=true]:focus:outline-danger aria-[invalid=true]:focus:border-transparent",
    "disabled:opacity-45 disabled:cursor-not-allowed",
  ],
  {
    variants: {
      size: {
        sm: "h-8 min-h-8 text-[length:var(--control-font-size-sm,12px)] leading-[1.4]",
        md: "h-9 min-h-9 text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
        lg: "h-10 min-h-10 text-[length:var(--control-font-size-lg,14px)] leading-[1.4]",
      },
      compact: {
        false: "px-[var(--ui-control-pad-x,10px)]",
        true: "px-[5px]",
      },
      widthPreset: {
        full: "w-full",
        "80": "w-[calc(80*var(--ui-narrow-unit,1px))]",
        "100": "w-[calc(100*var(--ui-narrow-unit,1px))]",
        "120": "w-[calc(120*var(--ui-narrow-unit,1px))]",
        "160": "w-[calc(160*var(--ui-narrow-unit,1px))]",
        "200": "w-[calc(200*var(--ui-narrow-unit,1px))]",
        "240": "w-[calc(240*var(--ui-narrow-unit,1px))]",
      },
    },
    defaultVariants: {
      size: "md",
      compact: false,
      widthPreset: "full",
    },
  },
);

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size">, VariantProps<typeof inputVariants> {
  /** 校验无效态：失焦显示错误色边框，聚焦改用错误色 1px 单圈内描边（DESIGN.md 第 42.1 条） */
  invalid?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function Input({ size = "md", compact = false, widthPreset = "full", invalid = false, type = "text", className, ref, ...props }: InputProps) {
  return (
    <input
      ref={ref}
      type={type}
      aria-invalid={invalid || undefined}
      className={cn(inputVariants({ size, compact, widthPreset }), type === "number" && "elves-number-input", className)}
      {...props}
    />
  );
}

// 按 v0.1.3 基线还原（UIP-0089 / UIP-0090 / UIP-0325 / UIP-0348）：将 leading-[1.4] 置于各档字号之后，避免 tailwind-merge 剥离行高（12px 下保持 16.8px）。
const searchWrapperSizeClasses = {
  sm: "h-8 min-h-8 text-[length:var(--control-font-size-sm,12px)] leading-[1.4]",
  md: "h-9 min-h-9 text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
  lg: "h-10 min-h-10 text-[length:var(--control-font-size-lg,14px)] leading-[1.4]",
} as const;

export interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "type"> {
  size?: "sm" | "md" | "lg";
  compact?: boolean;
  invalid?: boolean;
  /** 是否显示前置搜索图标，默认 true */
  showSearchIcon?: boolean;
  /** 自定义前置图标 */
  leadingIcon?: ReactNode;
  /** 按下 Escape 且有输入内容时自动清空（默认 true；在菜单内传 false 以保留 Esc 关闭菜单） */
  clearOnEscape?: boolean;
  /** 是否启用未聚焦时的悬停高亮底色（默认 true；文件、变更页按用户要求关闭并保持常态底色） */
  hoverHighlight?: boolean;
  /** 清除按钮可访问名称 */
  clearLabel?: string;
  /** 值变更便捷回调 */
  onValueChange?: (value: string) => void;
  /** 点击清除或 Esc 清空时触发 */
  onClear?: () => void;
  /** 内部 <input> 的额外类名 */
  inputClassName?: string;
  ref?: Ref<HTMLInputElement>;
}

function assignRef<T>(target: Ref<T> | undefined, value: T | null) {
  if (!target) return;
  if (typeof target === "function") {
    target(value);
  } else {
    target.current = value;
  }
}

export function SearchInput({
  size = "md",
  compact = false,
  invalid = false,
  showSearchIcon = true,
  leadingIcon,
  clearOnEscape = true,
  hoverHighlight = true,
  clearLabel = "清除搜索",
  value,
  defaultValue = "",
  disabled = false,
  onChange,
  onValueChange,
  onClear,
  onKeyDown,
  className,
  inputClassName,
  ref,
  ...props
}: SearchInputProps) {
  const internalRef = useRef<HTMLInputElement | null>(null);
  const [uncontrolledValue, setUncontrolledValue] = useState(() => String(defaultValue ?? ""));
  const isControlled = value !== undefined;
  const currentValue = isControlled ? String(value ?? "") : uncontrolledValue;
  const hasValue = currentValue.length > 0;
  // 按 v0.1.3 基线还原（UIP-0090 / UIP-0114 / UIP-0325 / UIP-0348）：优先响应 .menu-search-wrap 等场景覆写的 --ui-input-pad-x（如 8px），默认回退 --ui-control-pad-x（桌面 10px，360px～760px 连续收缩至 5px）。
  const padX = compact ? "5px" : "var(--ui-input-pad-x, var(--ui-control-pad-x, 10px))";

  const setInputRef = (node: HTMLInputElement | null) => {
    internalRef.current = node;
    assignRef(ref, node);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextValue = event.target.value;
    if (!isControlled) {
      setUncontrolledValue(nextValue);
    }
    onChange?.(event);
    onValueChange?.(nextValue);
  };

  const performClear = () => {
    if (disabled) return;
    if (!isControlled) {
      setUncontrolledValue("");
    }
    onValueChange?.("");
    onClear?.();
    internalRef.current?.focus();
  };

  const handleClearClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    performClear();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const isImeComposing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (isImeComposing) {
      // 中文输入法组字期间按下 Esc 仅用于取消输入法候选框，阻止冒泡以免误关闭外层弹层或清空已有词。
      if (event.key === "Escape") {
        event.stopPropagation();
      }
      onKeyDown?.(event);
      return;
    }
    if (clearOnEscape && event.key === "Escape" && hasValue) {
      event.preventDefault();
      event.stopPropagation();
      performClear();
      return;
    }
    onKeyDown?.(event);
  };

  return (
    <div
      data-disabled={disabled ? "true" : undefined}
      data-invalid={invalid ? "true" : undefined}
      className={cn(
        "flex min-w-[60px] max-w-full w-full items-center rounded-[var(--radius-control,8px)] border border-line",
        "bg-composer text-fg font-sans",
        "transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))]",
        // 默认保留未聚焦悬停抬升至 --composer-hover；仅明确关闭悬停高亮的调用方（如文件、变更页搜索框）保持常态底色。
        !disabled && hoverHighlight && "hover:not-focus-within:bg-composer-hover",
        // DESIGN.md 第 42.1 / 42.2 条：外框统一承接单一 1px 内描边，内部 input 不再叠框
        "focus-within:outline focus-within:outline-1 focus-within:-outline-offset-1 focus-within:outline-focus-ring focus-within:border-transparent",
        invalid && "border-danger focus-within:outline-danger focus-within:border-transparent",
        disabled && "opacity-45 cursor-not-allowed",
        searchWrapperSizeClasses[size],
        className,
      )}
    >
      {showSearchIcon ? (
        <span className="inline-flex shrink-0 items-center justify-center text-muted" style={{ paddingLeft: padX }} aria-hidden="true">
          {leadingIcon ?? (
            <svg viewBox="0 0 16 16" width={15} height={15} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
              <circle cx={7.25} cy={7.25} r={4.75} />
              <path d="m10.75 10.75 3 3" />
            </svg>
          )}
        </span>
      ) : null}
      <input
        ref={setInputRef}
        type="search"
        value={currentValue}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        style={{
          paddingLeft: showSearchIcon ? "var(--ui-control-gap-tight, 6px)" : padX,
          paddingRight: hasValue ? "0px" : padX,
        }}
        className={cn(
          "elves-search-input h-full min-h-0 min-w-0 flex-1 border-0 bg-transparent py-0 text-inherit",
          "font-inherit text-[length:inherit] leading-[1.4] outline-none shadow-none",
          "placeholder:text-muted disabled:cursor-not-allowed",
          inputClassName,
        )}
        {...props}
      />
      {/* 遵循 Elves 方案 C：纯净透明无底框清除按钮，保持 ≥32px × 全高透明热区 */}
      {hasValue && !disabled ? (
        <button
          type="button"
          aria-label={clearLabel}
          title={clearLabel}
          onMouseDown={event => event.preventDefault()}
          onClick={handleClearClick}
          style={{ paddingRight: padX }}
          className={cn(
            "elves-focus-ring relative inline-flex h-full min-w-8 shrink-0 items-center justify-center",
            "border-0 bg-transparent py-0 pl-2 text-muted cursor-pointer select-none touch-manipulation",
            "transition-[color,opacity] duration-150 hover:text-fg active:opacity-70",
            "[&>svg]:transition-transform [&>svg]:duration-150 active:[&>svg]:scale-90",
          )}
        >
          <svg viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" aria-hidden="true">
            <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** 是否使用等宽代码字体 */
  mono?: boolean;
  /** 校验无效态：单圈错误色内描边（DESIGN.md 第 42.1 / 42.2 条） */
  invalid?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

/*
 * 用户要求多行文本框收口到公共输入组件（Textarea），默认与等宽（mono）双变体共用 8px 圆角、
 * 单圈 1px 内描边焦点与错误态（DESIGN.md 第 42.1 / 42.2 条）。
 * 按 v0.1.3 基线还原（UIP-0058 / UIP-0253 / UIP-0291）：移除 Tailwind transition 覆盖沿用 motion-overlays.css 的 0.15s ease，
 * 非等宽默认保持 leading-[1.4]（13px 下 18.2px）与原 Debug 提示词弹窗高度（421.39px）一致；mono 默认保留 leading-[1.6] 保障代理管理器外观一致。
 */
export function Textarea({ mono = false, invalid = false, className, ref, ...props }: TextareaProps) {
  return (
    <textarea
      ref={ref}
      aria-invalid={invalid || undefined}
      className={cn(
        "block min-h-[84px] w-full min-w-0 rounded-[var(--radius-control,8px)] border border-line",
        "bg-composer px-[10px] py-2 text-fg resize-y",
        "placeholder:text-muted",
        "hover:not-disabled:not-focus:bg-composer-hover hover:not-disabled:not-focus:placeholder:text-fg-secondary",
        "focus:outline focus:outline-1 focus:-outline-offset-1 focus:outline-focus-ring focus:border-transparent",
        "aria-[invalid=true]:border-danger aria-[invalid=true]:focus:outline-danger aria-[invalid=true]:focus:border-transparent",
        "disabled:opacity-45 disabled:cursor-not-allowed disabled:resize-none",
        mono ? "font-mono text-[length:var(--code-font-size,12px)] leading-[1.6]" : "font-sans text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
        className,
      )}
      {...props}
    />
  );
}
