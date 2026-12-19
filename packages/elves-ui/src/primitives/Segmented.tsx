import { type KeyboardEvent, type ReactNode, type Ref, useRef, useState } from "react";
import { cn } from "../lib/cn";

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
  // 按 6072e9be6 恢复（LP-0826）：旧位置 assets/harness/ui/segmented.js:141-142
  ariaLabel?: string;
  ariaControls?: string;
}

export interface SegmentedProps<T extends string = string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value?: T;
  defaultValue?: T;
  onValueChange?: (value: T) => void;
  /** sm(22px) / md(28px, 默认)，对齐 Elves 分段切换器方案 B 规格 */
  size?: "sm" | "md";
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

/*
 * 分段切换器原语（role="tablist" / role="tab"）：
 * - 尺寸 sm(22px) / md(28px)，选中滑块采用 --control-bg 与柔和内描边投影（方案 B）；
 * - 支持 ArrowLeft / ArrowRight / Home / End 键盘漫游并自动跳过禁用项。
 */
export function Segmented<T extends string = string>({
  options,
  value,
  defaultValue,
  onValueChange,
  size = "md",
  disabled = false,
  ariaLabel,
  className,
  ref,
}: SegmentedProps<T>) {
  const isControlled = value !== undefined;
  const fallbackValue = defaultValue ?? options.find(item => !item.disabled)?.value ?? options[0]?.value;
  const [internalValue, setInternalValue] = useState<T | undefined>(fallbackValue);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeValue = isControlled ? value : internalValue;

  const selectOption = (next: SegmentedOption<T>) => {
    if (disabled || next.disabled) return;
    if (!isControlled) {
      setInternalValue(next.value);
    }
    if (next.value !== activeValue) {
      onValueChange?.(next.value);
    }
  };

  const findNextEnabledIndex = (startIndex: number, step: 1 | -1): number => {
    const count = options.length;
    if (count === 0) return -1;
    for (let offset = 1; offset <= count; offset += 1) {
      const candidateIndex = (startIndex + step * offset + count) % count;
      const option = options[candidateIndex];
      if (option && !option.disabled) return candidateIndex;
    }
    return -1;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (disabled) return;
    let targetIndex = -1;
    if (event.key === "ArrowRight") {
      targetIndex = findNextEnabledIndex(currentIndex, 1);
    } else if (event.key === "ArrowLeft") {
      targetIndex = findNextEnabledIndex(currentIndex, -1);
    } else if (event.key === "Home") {
      targetIndex = options.findIndex(item => !item.disabled);
    } else if (event.key === "End") {
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (!options[i]?.disabled) {
          targetIndex = i;
          break;
        }
      }
    } else {
      return;
    }

    if (targetIndex < 0) return;
    const targetOption = options[targetIndex];
    if (!targetOption) return;
    event.preventDefault();
    if (typeof document !== "undefined" && document.documentElement?.dataset) {
      document.documentElement.dataset.inputModality = "keyboard";
    }
    tabRefs.current[targetIndex]?.focus();
    selectOption(targetOption);
  };

  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      data-size={size}
      className={cn(
        "inline-flex max-w-full items-center gap-0.5 border border-line bg-side select-none",
        size === "sm" ? "rounded-[6px] p-[1px]" : "rounded-[var(--radius-control,8px)] p-0.5",
        className,
      )}
    >
      {(() => {
        // 按 6072e9be6 恢复（LP-0826）：旧位置 assets/harness/ui/segmented.js:36-44,141-142
        const hasSelectedEnabled = options.some(item => item.value === activeValue && !disabled && !item.disabled);
        const firstEnabledIndex = disabled ? -1 : options.findIndex(item => !item.disabled);
        return options.map((option, index) => {
          const selected = option.value === activeValue;
          const itemDisabled = disabled || Boolean(option.disabled);
          const tabIndex = !itemDisabled && (selected || (!hasSelectedEnabled && index === firstEnabledIndex)) ? 0 : -1;
          return (
            <button
              key={option.value}
              ref={node => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-label={option.ariaLabel}
              aria-controls={option.ariaControls}
              disabled={itemDisabled}
              tabIndex={tabIndex}
              title={option.title}
              onClick={() => selectOption(option)}
              onKeyDown={event => handleKeyDown(event, index)}
              className={cn(
                "elves-focus-ring",
                "inline-flex items-center justify-center gap-[5px] border-0 bg-transparent py-0 font-medium leading-none whitespace-nowrap",
                "text-muted cursor-pointer select-none touch-manipulation",
                "transition-[background-color,color,box-shadow] duration-[var(--duration-control-color,var(--duration-control,150ms))] motion-reduce:transition-none",
                size === "sm"
                  ? "h-[22px] rounded-[4px] px-2 text-[length:var(--menu-description-font-size,11px)]"
                  : "h-7 rounded-[6px] px-2.5 text-[length:var(--control-font-size-sm,12px)]",
                !selected && !itemDisabled && "hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-fg",
                selected && "bg-control text-fg shadow-[0_1px_2px_rgba(0,0,0,0.18),inset_0_0_0_1px_color-mix(in_srgb,var(--text)_8%,transparent)]",
                "disabled:opacity-45 disabled:cursor-not-allowed",
              )}
            >
              {option.icon ? (
                <span className="inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full">{option.icon}</span>
              ) : null}
              <span>{option.label}</span>
            </button>
          );
        });
      })()}
    </div>
  );
}
