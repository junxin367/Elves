import { Switch as BaseSwitch } from "@base-ui/react/switch";
import type { Ref } from "react";
import { cn } from "../lib/cn";

export interface SwitchProps extends Omit<BaseSwitch.Root.Props, "className"> {
  /** 原生默认第三态：采用 role="checkbox" + aria-checked="mixed" 与居中滑块表达，避免屏幕阅读器误读为“关闭” */
  indeterminate?: boolean;
  /** 加载中态：阻止交互并在滑块显示轻脉冲提示 */
  loading?: boolean;
  className?: string;
  ref?: Ref<HTMLElement>;
}

/*
 * 用户要求开关与复选框收口到统一纯控件组件（Switch / Checkbox），不内置状态描述文字：
 * Switch 固定 34×20px 胶囊轨道与 14px 圆球，支持开启 / 关闭 / 原生默认三态（indeterminate 对应 role="checkbox" + aria-checked="mixed"）、
 * 加载脉冲（aria-busy）与单圈 1px 内描边；尊重 prefers-reduced-motion: reduce 关闭滑动过渡。
 */
export function Switch({
  checked,
  indeterminate = false,
  loading = false,
  disabled = false,
  role,
  "aria-checked": ariaChecked,
  className,
  ref,
  ...props
}: SwitchProps) {
  const isMixed = Boolean(indeterminate);
  // 与原 ui/switch.js 保持一致：同时传入 { checked: true, indeterminate: true } 时半选/原生默认三态优先并将 checked 归零，
  // 同时完全保留非受控双态（checked === undefined && !indeterminate）的默认行为。
  const checkedProps = isMixed ? { checked: false as const } : checked !== undefined ? { checked } : {};
  // 仅在 indeterminate 第三态或外部显式传值时才覆盖 Base UI 的默认 role="switch" / aria-checked，
  // 禁止传入 role={undefined} / aria-checked={undefined} 误清空普通双态开关的无障碍属性。
  const ariaOverrideProps: { role?: SwitchProps["role"]; "aria-checked"?: SwitchProps["aria-checked"] } = {};
  if (isMixed) {
    ariaOverrideProps.role = "checkbox";
    ariaOverrideProps["aria-checked"] = "mixed";
  } else {
    if (role !== undefined) ariaOverrideProps.role = role;
    if (ariaChecked !== undefined) ariaOverrideProps["aria-checked"] = ariaChecked;
  }

  return (
    <BaseSwitch.Root
      ref={ref}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      data-indeterminate={isMixed ? "true" : undefined}
      className={cn(
        "elves-focus-ring",
        "relative inline-flex h-5 w-[34px] min-w-[34px] shrink-0 items-center rounded-full border p-0",
        "border-[color-mix(in_srgb,var(--line)_82%,var(--muted))] bg-composer",
        "cursor-pointer select-none touch-manipulation align-middle",
        "transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))] motion-reduce:transition-none",
        // 用户要求（2026-12-21）：去除 Switch hover 边框变色，仅保留光标与开启/半选/加载/禁用态。
        "data-[checked]:border-accent-solid data-[checked]:bg-accent-solid",
        isMixed && "border-[color-mix(in_srgb,var(--line)_75%,var(--muted))] bg-control-hover",
        "data-[disabled]:opacity-45 data-[disabled]:cursor-not-allowed",
        loading && !disabled && "data-[disabled]:opacity-100 data-[disabled]:cursor-wait",
        className,
      )}
      {...checkedProps}
      {...props}
      {...ariaOverrideProps}
    >
      <BaseSwitch.Thumb
        data-indeterminate={isMixed ? "true" : undefined}
        className={cn(
          "block h-3.5 w-3.5 rounded-full bg-muted",
          "translate-x-[2px] transition-[transform,background-color,opacity] duration-150 ease-out motion-reduce:transition-none",
          "data-[checked]:translate-x-[16px] data-[checked]:bg-on-accent",
          isMixed && "translate-x-[9px] bg-fg-secondary opacity-85",
          loading && "animate-pulse opacity-60",
        )}
      />
    </BaseSwitch.Root>
  );
}
