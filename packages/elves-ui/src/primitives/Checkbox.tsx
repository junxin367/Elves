import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import type { Ref } from "react";
import { cn } from "../lib/cn";

export interface CheckboxProps extends Omit<BaseCheckbox.Root.Props, "className"> {
  className?: string;
  ref?: Ref<HTMLElement>;
}

/*
 * 用户要求开关与复选框收口到统一纯控件组件（Switch / Checkbox），不内置状态描述文字：
 * Checkbox 固定 16×16px 圆角 4px，支持已选 / 未选 / 半选（indeterminate）与单圈 1px 内描边；
 * 遵循 prefers-reduced-motion 降级与 UI-003 指针模态焦点抑制。
 */
export function Checkbox({ checked, indeterminate = false, className, ref, ...props }: CheckboxProps) {
  const isMixed = Boolean(indeterminate);
  // 按 LP-0802 与 Switch.tsx 保持一致：同时传入 { checked: true, indeterminate: true } 时半选态优先并将底层 checked 归零，
  // 保证半选点击切换向 onCheckedChange 报告 true，同时完整保留非受控双态（checked === undefined && !indeterminate）默认行为。
  const checkedProps = isMixed ? { checked: false as const } : checked !== undefined ? { checked } : {};

  return (
    <BaseCheckbox.Root
      ref={ref}
      indeterminate={isMixed}
      className={cn(
        "elves-focus-ring",
        "relative inline-grid h-4 w-4 min-w-4 shrink-0 place-items-center rounded-[4px] border p-0",
        "border-[color-mix(in_srgb,var(--line)_75%,var(--muted))] bg-composer text-on-accent",
        "cursor-pointer select-none touch-manipulation align-middle",
        "transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))] motion-reduce:transition-none",
        // 用户要求（2026-12-21）：去除 Checkbox hover 边框变色，仅保留光标与选中/半选/焦点/禁用态。
        "data-[checked]:border-accent-solid data-[checked]:bg-accent-solid",
        "data-[indeterminate]:border-accent-solid data-[indeterminate]:bg-accent-solid",
        "data-[disabled]:opacity-45 data-[disabled]:cursor-not-allowed",
        className,
      )}
      {...checkedProps}
      {...props}
    >
      <BaseCheckbox.Indicator className="inline-flex items-center justify-center text-current">
        {isMixed ? (
          <svg viewBox="0 0 12 12" width={10} height={10} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
            <path d="M2.5 6h7" />
          </svg>
        ) : (
          <svg
            viewBox="0 0 12 12"
            width={10}
            height={10}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M2.25 6.25 4.75 8.75 9.75 3.5" />
          </svg>
        )}
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
}
