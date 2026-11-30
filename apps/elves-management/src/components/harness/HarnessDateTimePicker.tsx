// 代理管理器公共日期时间组件适配层：直接挂载 Harness ui/datetime.js（支持 datetime / date / date-range）。

import * as React from "react";
import {
  activeDateTimePicker,
  closeDateTimePicker,
  createDateTimePicker,
  setDateTimeBounds,
  setDateTimeInvalid,
  setDateTimePresets,
  setDateTimeRange,
  setDateTimeValue,
  type HarnessDateTimeMode,
  type HarnessDateTimePreset,
  type HarnessDateTimeSize,
  type HarnessDateTimeTrigger,
  type HarnessDateTimeTriggerMode,
} from "@harness-ui/datetime.js";

export type { HarnessDateTimeMode, HarnessDateTimePreset, HarnessDateTimeSize, HarnessDateTimeTriggerMode };

export interface HarnessDateTimePickerProps {
  id?: string;
  ariaLabel: string;
  mode?: HarnessDateTimeMode;
  triggerMode?: HarnessDateTimeTriggerMode;
  size?: HarnessDateTimeSize;
  compact?: boolean;
  value?: string | number | Date | null;
  startMs?: number | null;
  endMs?: number | null;
  min?: string | number | Date | null;
  max?: string | number | Date | null;
  placeholder?: string;
  presets?: HarnessDateTimePreset[];
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
  triggerClassName?: string;
  onChange?: (value: string, valueMs: number) => void;
  onRangeChange?: (startMs: number | null, endMs: number | null) => void;
}

export function HarnessDateTimePicker({
  id,
  ariaLabel,
  mode = "datetime",
  triggerMode = "icon",
  size = "md",
  compact = false,
  value = "",
  startMs = null,
  endMs = null,
  min = null,
  max = null,
  placeholder = "",
  presets = [],
  disabled = false,
  invalid = false,
  className = "",
  triggerClassName = "",
  onChange,
  onRangeChange,
}: HarnessDateTimePickerProps) {
  const autoId = React.useId();
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HarnessDateTimeTrigger | null>(null);
  const onChangeRef = React.useRef(onChange);
  const onRangeChangeRef = React.useRef(onRangeChange);
  onChangeRef.current = onChange;
  onRangeChangeRef.current = onRangeChange;

  const resolvedId = id || `harness-datetime-${autoId.replace(/:/g, "")}`;

  React.useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const node = createDateTimePicker({
      id: resolvedId,
      ariaLabel,
      title: false,
      mode,
      triggerMode,
      size,
      compact,
      value,
      startValue: startMs,
      endValue: endMs,
      min,
      max,
      placeholder,
      presets,
      disabled,
      invalid,
      className: triggerClassName,
      onChange: (nextValue, nextMs) => onChangeRef.current?.(nextValue, nextMs),
      onRangeChange: (nextStart, nextEnd) => onRangeChangeRef.current?.(nextStart, nextEnd),
    });
    triggerRef.current = node;
    host.replaceChildren(node);

    return () => {
      if (activeDateTimePicker?.trigger === node) {
        closeDateTimePicker({ restoreFocus: false, revert: false });
      }
      if (triggerRef.current === node) triggerRef.current = null;
      host.replaceChildren();
    };
    // 仅在模式/触发方式/尺寸档位变化时重建触发器；值、范围、预设与禁用状态均原位同步，避免关闭正在操作的浮层。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedId, mode, triggerMode, size, compact, triggerClassName]);

  React.useLayoutEffect(() => {
    const node = triggerRef.current;
    if (!node) return;
    node.disabled = Boolean(disabled);
    setDateTimeInvalid(node, Boolean(invalid));
    setDateTimeBounds(node, { min, max });
    setDateTimePresets(node, presets);
    if (mode === "date-range") {
      setDateTimeRange(node, { start: startMs, end: endMs });
    } else {
      setDateTimeValue(node, value ?? "");
    }
  }, [mode, value, startMs, endMs, min, max, presets, disabled, invalid]);

  return <div className={["harness-datetime-host", className].filter(Boolean).join(" ")} ref={hostRef} />;
}
