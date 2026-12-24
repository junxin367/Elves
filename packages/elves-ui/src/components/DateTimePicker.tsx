import { Popover as BasePopover } from "@base-ui/react/popover";
import { Select as BaseSelect } from "@base-ui/react/select";
import { type ChangeEvent, type FocusEvent, type KeyboardEvent, type Ref, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { useAutoMenuHorizontalAlign } from "../lib/useAutoMenuAlign";
import { Button } from "../primitives/Button";
import { useOverlayRegistration, useOverlayZIndex } from "../primitives/OverlayLayerContext";
import {
  CALENDAR_WEEKDAY_LABELS_MONDAY,
  CALENDAR_WEEKDAY_LABELS_SUNDAY,
  type CalendarWeekStart,
  type DateTimeInput,
  type DateTimeMode,
  type DateTimeSize,
  type DateTimeTriggerMode,
  buildCalendarMonthGrid,
  clampToBounds,
  formatDisplayValue,
  formatRangeDisplay,
  isDayAllowed,
  isHourAllowed,
  isMinuteAllowed,
  normalizeDateTimeMode,
  normalizeDateTimeSize,
  normalizeDateTimeTriggerMode,
  normalizeTimestamp,
  pad2,
  parseDateTimeMs,
  stepCalendarMonth,
} from "./dateTimeUtils";

/*
 * 统一日期时间选择组件（方案 C 变体）：
 * 用户要求 Harness 日期时间选择统一收口到公共组件 DateTimePicker：
 * 1. 触发器高度档位与 Button / 单行 Input / Select 保持一致（sm=32 / md=36 默认 / lg=40px），最小宽 60px，
 *    左右内边距与间距在 360px～760px 视口连续线性收缩（10px→5px、8px→4px；紧凑模式固定 5px），右侧 1em 主题线性日历图标，
 *    单圈 1px 内描边与错误态（DESIGN.md 第 42.1 / 42.2 条）；
 * 2. 用户要求支持两种触发方式并默认采用 icon 触发方式：
 *    - triggerMode="icon"（默认）：仅点击右侧日历图标按钮展开浮层，左侧显示区域支持直接编辑时间文本；
 *    - triggerMode="trigger"：点击整个触发器即可展开浮层；
 * 3. 浮层采用用户确认的方案 C 变体：左侧无标题快捷选择列（118px，无预设自动隐藏），右侧单月日历（326×273px，
 *    日期格 38×28px 宽大于高，列距 6px > 行距 3px，固定 6×7 = 42 格零跳动）；日期时间模式的「时间双公共 Select（左对齐）+ 确定按钮（固定右侧）」
 *    位于日历列底栏同一行（32px 等高），不超出到左侧快捷区，且不展示冗长格式/时区/范围文案；
 * 4. 用户要求（OPT-002 & DESIGN.md 第 99.5 条）：日期时间浮层属于高频效率菜单，打开 0ms 即时显示，
 *    与菜单组件统一使用 120ms 关闭淡出（Ease-In 微缩放 + 透明度），逻辑态立即关闭，视觉节点淡出后卸载。
 */

export interface DateTimePresetRange {
  start?: DateTimeInput;
  end?: DateTimeInput;
  startMs?: number | null;
  endMs?: number | null;
}

export interface DateTimePreset {
  id?: string;
  label: string;
  value?: DateTimeInput;
  start?: DateTimeInput;
  end?: DateTimeInput;
  startMs?: number | null;
  endMs?: number | null;
  resolve?: () => DateTimeInput | DateTimePresetRange;
}

export interface DateTimePickerProps {
  id?: string;
  /** 模式：datetime（日期时间）/ date（单日期）/ date-range（日期区间） */
  mode?: DateTimeMode;
  /** 触发方式：icon（默认：左侧文本直接编辑、仅点右侧日历图标展开浮层）/ trigger（点击整块展开）；date-range 固定为 trigger */
  triggerMode?: DateTimeTriggerMode;
  /** 高度档位：sm=32px / md=36px（默认）/ lg=40px */
  size?: DateTimeSize;
  /** 紧凑水平内边距（5px） */
  compact?: boolean;
  /** 单值模式受控值（支持 Date / 时间戳 / 格式化字符串） */
  value?: DateTimeInput;
  /** 单值模式非受控初始值 */
  defaultValue?: DateTimeInput;
  /** 单值变更回调 */
  onChange?: (valueMs: number | null, formatted: string) => void;
  /** 日期范围模式受控起始时间戳 */
  startMs?: number | null;
  /** 日期范围模式受控结束时间戳 */
  endMs?: number | null;
  /** 日期范围模式非受控起始时间戳 */
  defaultStartMs?: number | null;
  /** 日期范围模式非受控结束时间戳 */
  defaultEndMs?: number | null;
  /** 日期范围变更回调 */
  onRangeChange?: (startMs: number | null, endMs: number | null) => void;
  /** 可选下限时间戳（毫秒） */
  minMs?: number | null;
  /** 可选上限时间戳（毫秒） */
  maxMs?: number | null;
  /** 左侧无标题快捷预设列 */
  presets?: ReadonlyArray<DateTimePreset>;
  placeholder?: string;
  label?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** 校验无效态：失焦显示错误边框，聚焦或展开时改为错误色单圈 1px 内描边（DESIGN.md 第 42.1 条） */
  invalid?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: BasePopover.Positioner.Props["side"];
  align?: BasePopover.Positioner.Props["align"];
  /** 周起始日：1 为周一（默认，对齐既有 Harness 规范），0 为周日 */
  weekStartsOn?: CalendarWeekStart;
  className?: string;
  popoverClassName?: string;
  ref?: Ref<HTMLDivElement>;
}

const triggerSizeClasses: Record<DateTimeSize, string> = {
  sm: "h-8 min-h-8 text-[length:var(--control-font-size-sm,12px)]",
  md: "h-9 min-h-9 text-[length:var(--control-font-size-md,13px)]",
  lg: "h-10 min-h-10 text-[length:var(--control-font-size-lg,14px)]",
};

function CalendarIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("h-[1em] w-[1em] shrink-0", className)}
    >
      <rect x={3} y={4.5} width={18} height={16.5} rx={2.5} />
      <path d="M8 2.5v4M16 2.5v4M3 9.5h18" />
    </svg>
  );
}

function ClockIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("h-[1em] w-[1em] shrink-0", className)}
    >
      <circle cx={12} cy={12} r={9} />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function ChevronIcon({ direction, className }: { direction: "left" | "right" | "down"; className?: string }) {
  const path = direction === "left" ? "m15 18-6-6 6-6" : direction === "right" ? "m9 6 6 6-6 6" : "m6 9 6 6 6-6";
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("h-4 w-4 shrink-0", className)}
    >
      <path d={path} />
    </svg>
  );
}

interface TimeUnitOption {
  value: string;
  label: string;
  disabled: boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0103）：旧位置 assets/harness/ui/datetime.js:1165-1190 & core/overlay-coordinator.js（分层关闭 popup(20) -> datetime(30) 与归属子下拉防互斥）。
 */
export function resolveDateTimeOverlayDismiss({
  reason,
  openTimePopupCount,
}: {
  reason?: string;
  openTimePopupCount: number;
}): "ignore" | "close-time-popup" | "close-escape" | "close" {
  if (reason === "superseded" && openTimePopupCount > 0) return "ignore";
  if (reason === "escape" || reason === "escape-key") {
    return openTimePopupCount > 0 ? "close-time-popup" : "close-escape";
  }
  return "close";
}

/**
 * 按 6072e9be6 恢复（LP-0260）：旧位置 assets/harness/ui/datetime.js:847-858（输入合法日期即时同步、失焦规范化，输入非法日期立即置空值并保留原文）。
 */
export function resolveDirectTextEdit(
  rawText: string,
  {
    mode,
    minMs,
    maxMs,
    currentValueMs,
    normalizeOnValid,
  }: {
    mode: "date" | "datetime";
    minMs: number | null;
    maxMs: number | null;
    currentValueMs: number | null;
    normalizeOnValid: boolean;
  },
): {
  kind: "empty" | "invalid" | "valid";
  nextValueMs: number | null;
  emitChange: boolean;
  nextInputText: string;
  invalid: boolean;
  preserveInvalidText: boolean;
} {
  const raw = rawText.trim();
  if (!raw) {
    return {
      kind: "empty",
      nextValueMs: null,
      emitChange: currentValueMs !== null,
      nextInputText: normalizeOnValid ? "" : rawText,
      invalid: false,
      preserveInvalidText: false,
    };
  }
  const parsed = parseDateTimeMs(raw, mode);
  if (parsed == null) {
    return {
      kind: "invalid",
      nextValueMs: null,
      emitChange: currentValueMs !== null,
      nextInputText: rawText,
      invalid: normalizeOnValid,
      preserveInvalidText: true,
    };
  }
  const clamped = clampToBounds(parsed, minMs, maxMs, mode);
  if (clamped == null) {
    return {
      kind: "invalid",
      nextValueMs: null,
      emitChange: currentValueMs !== null,
      nextInputText: rawText,
      invalid: normalizeOnValid,
      preserveInvalidText: true,
    };
  }
  return {
    kind: "valid",
    nextValueMs: clamped,
    emitChange: clamped !== currentValueMs,
    nextInputText: normalizeOnValid ? formatDisplayValue(clamped, mode) : rawText,
    invalid: false,
    preserveInvalidText: false,
  };
}

/**
 * 日历底栏专用的小时/分钟公共 Select（基于 Base UI Select，禁用原生 <select>），
 * 固定 32px 高度与底栏「确定」按钮严格等高对齐，单列紧凑宽度确保 326px 日历列内不越界。
 */
function TimeUnitSelect({
  ariaLabel,
  value,
  options,
  onValueChange,
  onOpenChange,
  registerCloser,
}: {
  ariaLabel: string;
  value: string;
  options: ReadonlyArray<TimeUnitOption>;
  onValueChange: (nextValue: string) => void;
  onOpenChange?: (nextOpen: boolean) => void;
  registerCloser?: (closer: (() => void) | null) => void;
}) {
  const overlayZ = useOverlayZIndex();
  const [unitOpen, setUnitOpen] = useState(false);
  const unitOpenRef = useRef(false);
  const unitTriggerRef = useRef<HTMLButtonElement | null>(null);
  const unitPopupRef = useRef<HTMLDivElement | null>(null);
  const activeOption = options.find(opt => opt.value === value);

  const setUnitOpenTracked = (nextOpen: boolean) => {
    if (unitOpenRef.current !== nextOpen) {
      unitOpenRef.current = nextOpen;
      onOpenChange?.(nextOpen);
    }
    setUnitOpen(nextOpen);
  };

  useEffect(() => {
    registerCloser?.(() => setUnitOpenTracked(false));
    return () => {
      registerCloser?.(null);
      if (unitOpenRef.current) {
        unitOpenRef.current = false;
        onOpenChange?.(false);
      }
    };
  }, [onOpenChange, registerCloser]);

  useOverlayRegistration(
    unitOpen,
    () => {
      setUnitOpenTracked(false);
    },
    {
      kind: "menu",
      containsNode: node => Boolean(unitPopupRef.current?.contains(node) || unitTriggerRef.current?.contains(node)),
    },
  );

  return (
    <BaseSelect.Root
      open={unitOpen}
      onOpenChange={setUnitOpenTracked}
      value={value}
      onValueChange={next => {
        if (typeof next === "string") onValueChange(next);
      }}
      modal={false}
    >
      <BaseSelect.Trigger
        ref={unitTriggerRef}
        aria-label={ariaLabel}
        className={cn(
          "elves-focus-ring inline-flex h-8 min-h-8 w-[72px] min-w-[64px] shrink-0 items-center justify-between gap-1",
          "rounded-[var(--radius-control,8px)] border border-line bg-composer px-2 py-0 text-left text-fg",
          "text-[length:var(--control-font-size-sm,12px)] leading-[1.2] tabular-nums whitespace-nowrap select-none cursor-pointer",
          "transition-[background-color,border-color] duration-[var(--duration-control-color,var(--duration-control,150ms))]",
          "data-[popup-open]:outline data-[popup-open]:outline-1 data-[popup-open]:-outline-offset-1 data-[popup-open]:outline-focus-ring data-[popup-open]:border-transparent data-[popup-open]:bg-composer-hover",
        )}
      >
        <BaseSelect.Value className="min-w-0 truncate">{activeOption ? activeOption.label : value}</BaseSelect.Value>
        <BaseSelect.Icon className="inline-flex shrink-0 items-center justify-center text-muted">
          <ChevronIcon direction="down" className="h-3 w-3" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner side="bottom" align="start" sideOffset={4} collisionPadding={8} alignItemWithTrigger={false} className={overlayZ.nestedSelect}>
          <BaseSelect.Popup
            ref={unitPopupRef}
            data-datetime-time-popup="true"
            className={cn(
              "elves-menu-popup flex max-h-[224px] w-[96px] flex-col overflow-hidden outline-none tabular-nums",
              "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
            )}
          >
            <BaseSelect.List className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
              {options.map(option => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className={cn(
                    "flex min-h-8 w-full shrink-0 items-center justify-between gap-1 rounded-[var(--radius-control,8px)] px-2 py-1",
                    "text-left text-[length:var(--control-font-size-sm,12px)] text-fg select-none cursor-pointer outline-none",
                    "data-[highlighted]:bg-hover data-[disabled]:opacity-35 data-[disabled]:cursor-not-allowed",
                  )}
                >
                  <BaseSelect.ItemText className="truncate">{option.label}</BaseSelect.ItemText>
                  <BaseSelect.ItemIndicator className="shrink-0 text-[length:var(--menu-description-font-size,11px)] text-fg">✓</BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

function resolveSinglePresetMs(preset: DateTimePreset, mode: DateTimeMode): number | null {
  const raw = typeof preset.resolve === "function" ? preset.resolve() : preset.value;
  if (raw && typeof raw === "object" && !(raw instanceof Date)) return null;
  return parseDateTimeMs(raw as DateTimeInput, mode);
}

function resolveRangePreset(preset: DateTimePreset): { startMs: number | null; endMs: number | null } {
  const raw = typeof preset.resolve === "function" ? preset.resolve() : preset;
  if (!raw || typeof raw !== "object" || raw instanceof Date) return { startMs: null, endMs: null };
  const rangeLike = raw as DateTimePresetRange;
  return {
    startMs: parseDateTimeMs(rangeLike.start ?? rangeLike.startMs ?? null, "date"),
    endMs: parseDateTimeMs(rangeLike.end ?? rangeLike.endMs ?? null, "date"),
  };
}

function isRangeOutOfBounds(startMs: number | null, endMs: number | null, minMs?: number | null, maxMs?: number | null): boolean {
  const startOut =
    startMs != null && ((minMs != null && Number.isFinite(minMs) && startMs < minMs) || (maxMs != null && Number.isFinite(maxMs) && startMs > maxMs));
  const endOut = endMs != null && ((minMs != null && Number.isFinite(minMs) && endMs < minMs) || (maxMs != null && Number.isFinite(maxMs) && endMs > maxMs));
  return Boolean(startOut || endOut);
}

const presetItemClass = cn(
  "elves-focus-ring flex min-h-8 w-full items-center rounded-[var(--radius-control,8px)] border-0 bg-transparent px-2 py-[5px]",
  "text-left text-[length:var(--control-font-size-md,13px)] leading-[1.3] text-fg whitespace-nowrap select-none cursor-pointer",
  "disabled:opacity-35 disabled:cursor-not-allowed",
  "max-[760px]:min-h-[26px] max-[760px]:w-auto max-[760px]:border max-[760px]:border-line max-[760px]:bg-control max-[760px]:py-0 max-[760px]:text-[length:var(--control-font-size-sm,12px)]",
);

/** 用户要求（方案 C）：快捷按钮放在日历左侧（宽 118px），不显示“快捷选择”标题；无预设时自动隐藏左侧栏。 */
function DateTimePresetRail({
  presets,
  mode,
  placeholder,
  minMs,
  maxMs,
  onSelectSingle,
  onSelectRange,
}: {
  presets: ReadonlyArray<DateTimePreset>;
  mode: DateTimeMode;
  placeholder: string;
  minMs: number | null;
  maxMs: number | null;
  onSelectSingle: (ms: number) => void;
  onSelectRange: (startMs: number | null, endMs: number | null) => void;
}) {
  if (presets.length === 0) return null;
  const isRange = mode === "date-range";

  return (
    <div
      data-datetime-presets="true"
      className={cn(
        // 用户要求（2026-12-22 方案 B 柔和微抬层）：基于浮层表面 --control-bg 叠加 3.2% 前景色与 9% 细分隔线，
        // 修复深色模式下混用 --side 与 --bg 掉成黑槽（#1c1c1c vs #2a2a2a）的割裂问题，并兼容全部自定义主题色。
        "flex w-[118px] shrink-0 flex-col gap-[3px] border-r border-[color-mix(in_srgb,var(--text)_9%,transparent)] px-2 py-3",
        "bg-[color-mix(in_srgb,var(--text)_3.2%,var(--control-bg))]",
        "max-[760px]:w-full max-[760px]:flex-row max-[760px]:flex-wrap max-[760px]:items-center max-[760px]:gap-[6px] max-[760px]:border-r-0 max-[760px]:border-b max-[760px]:px-3 max-[760px]:py-2",
      )}
    >
      {presets.map((preset, index) => {
        const key = preset.id || `${preset.label}-${index}`;
        if (isRange) {
          const range = resolveRangePreset(preset);
          const presetDisabled = isRangeOutOfBounds(range.startMs, range.endMs, minMs, maxMs);
          return (
            <button
              key={key}
              type="button"
              disabled={presetDisabled}
              title={`${preset.label}（${formatRangeDisplay(range.startMs, range.endMs, placeholder)}）`}
              onClick={() => {
                if (!presetDisabled) onSelectRange(range.startMs, range.endMs);
              }}
              className={presetItemClass}
            >
              <span className="truncate">{preset.label}</span>
            </button>
          );
        }

        const targetMs = resolveSinglePresetMs(preset, mode);
        const presetDisabled =
          targetMs == null || (minMs != null && Number.isFinite(minMs) && targetMs < minMs) || (maxMs != null && Number.isFinite(maxMs) && targetMs > maxMs);
        return (
          <button
            key={key}
            type="button"
            disabled={presetDisabled}
            title={targetMs != null ? `${preset.label}（${formatDisplayValue(targetMs, mode)}）` : preset.label}
            onClick={() => {
              if (!presetDisabled && targetMs != null) onSelectSingle(targetMs);
            }}
            className={presetItemClass}
          >
            <span className="truncate">{preset.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** DESIGN.md 第 55 条：326×273px 单月日历面板，日期格 38×28px（宽大于高），水平列距 6px > 垂直行距 3px。 */
function DateTimeCalendarPanel({
  viewYear,
  viewMonth,
  weekStartsOn,
  mode,
  currentValueMs,
  currentStartMs,
  currentEndMs,
  selectedYear,
  selectedMonth,
  selectedDay,
  minMs,
  maxMs,
  dayButtonRefs,
  onStepMonth,
  onSelectDay,
  onNavigateDay,
}: {
  viewYear: number;
  viewMonth: number;
  weekStartsOn: CalendarWeekStart;
  mode: DateTimeMode;
  currentValueMs: number | null;
  currentStartMs: number | null;
  currentEndMs: number | null;
  selectedYear: number;
  selectedMonth: number;
  selectedDay: number;
  minMs: number | null;
  maxMs: number | null;
  dayButtonRefs: RefObject<Map<string, HTMLButtonElement>>;
  onStepMonth: (delta: number) => void;
  onSelectDay: (year: number, month: number, day: number, dayMs: number) => void;
  onNavigateDay: (nextDate: Date) => void;
}) {
  const isRange = mode === "date-range";
  const today = new Date();
  const todayYear = today.getFullYear();
  const todayMonth = today.getMonth();
  const todayDay = today.getDate();

  const weekdayLabels = weekStartsOn === 1 ? CALENDAR_WEEKDAY_LABELS_MONDAY : CALENDAR_WEEKDAY_LABELS_SUNDAY;
  const calendarCells = useMemo(() => buildCalendarMonthGrid(viewYear, viewMonth, weekStartsOn), [viewYear, viewMonth, weekStartsOn]);
  const calendarWeeks = useMemo(() => Array.from({ length: 6 }, (_, rowIdx) => calendarCells.slice(rowIdx * 7, rowIdx * 7 + 7)), [calendarCells]);

  const handleDayKeyDown = (event: KeyboardEvent<HTMLButtonElement>, cellYear: number, cellMonth: number, cellDay: number, cellWeekday: number) => {
    if (event.nativeEvent.isComposing) return;
    let nextDate: Date | null = null;
    if (event.key === "ArrowLeft") nextDate = new Date(cellYear, cellMonth, cellDay - 1);
    else if (event.key === "ArrowRight") nextDate = new Date(cellYear, cellMonth, cellDay + 1);
    else if (event.key === "ArrowUp") nextDate = new Date(cellYear, cellMonth, cellDay - 7);
    else if (event.key === "ArrowDown") nextDate = new Date(cellYear, cellMonth, cellDay + 7);
    else if (event.key === "PageUp") nextDate = new Date(cellYear, cellMonth - 1, cellDay);
    else if (event.key === "PageDown") nextDate = new Date(cellYear, cellMonth + 1, cellDay);
    else if (event.key === "Home") {
      const offset = weekStartsOn === 1 ? (cellWeekday + 6) % 7 : cellWeekday;
      nextDate = new Date(cellYear, cellMonth, cellDay - offset);
    } else if (event.key === "End") {
      const offset = weekStartsOn === 1 ? 6 - ((cellWeekday + 6) % 7) : 6 - cellWeekday;
      nextDate = new Date(cellYear, cellMonth, cellDay + offset);
    }
    if (!nextDate) return;
    event.preventDefault();
    onNavigateDay(nextDate);
  };

  return (
    <div className="flex w-[326px] flex-col p-3 max-[760px]:w-full">
      <div className="mb-2 flex h-[30px] items-center justify-between gap-[6px]">
        <button
          type="button"
          aria-label="上个月"
          onClick={() => onStepMonth(-1)}
          className="elves-focus-ring inline-grid h-[30px] w-[30px] place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted cursor-pointer select-none"
        >
          <ChevronIcon direction="left" />
        </button>
        <span className="text-[length:var(--control-font-size-md,13px)] font-semibold text-fg select-none">
          {viewYear} 年 {viewMonth + 1} 月
        </span>
        <button
          type="button"
          aria-label="下个月"
          onClick={() => onStepMonth(1)}
          className="elves-focus-ring inline-grid h-[30px] w-[30px] place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted cursor-pointer select-none"
        >
          <ChevronIcon direction="right" />
        </button>
      </div>

      {/* 响应式 7 列网格：在 326px 日历列内每格精确 38×28px，超窄屏（<342px）等比收缩不裁切周日列；遵循 ARIA grid/row/gridcell 语义 */}
      <div role="grid" aria-label={`${viewYear} 年 ${viewMonth + 1} 月`} className="flex flex-col">
        <div role="row" className="mb-[6px] grid grid-cols-7 gap-x-[6px]">
          {weekdayLabels.map(dayName => (
            <span
              key={dayName}
              role="columnheader"
              className="grid h-5 min-w-0 place-items-center text-[length:var(--menu-description-font-size,11px)] font-medium text-muted select-none"
            >
              {dayName}
            </span>
          ))}
        </div>

        <div className="flex flex-col gap-y-[3px]">
          {calendarWeeks.map((week, weekIdx) => (
            <div key={week[0]?.dateKey ?? `week-${weekIdx}`} role="row" className="grid grid-cols-7 gap-x-[6px]">
              {week.map(cell => {
                const isToday = cell.year === todayYear && cell.month === todayMonth && cell.day === todayDay;
                const isSelected = isRange
                  ? (currentStartMs != null && cell.dayMs === currentStartMs) || (currentEndMs != null && cell.dayMs === currentEndMs)
                  : currentValueMs != null && cell.year === selectedYear && cell.month === selectedMonth && cell.day === selectedDay;
                const isInRange = isRange && currentStartMs != null && currentEndMs != null && cell.dayMs > currentStartMs && cell.dayMs < currentEndMs;
                const allowed = isDayAllowed(cell.year, cell.month, cell.day, minMs, maxMs);

                return (
                  <div key={cell.dateKey} role="gridcell" className="flex min-w-0 items-center justify-center">
                    <button
                      ref={node => {
                        if (node) dayButtonRefs.current.set(cell.dateKey, node);
                        else dayButtonRefs.current.delete(cell.dateKey);
                      }}
                      type="button"
                      disabled={!allowed}
                      data-date={cell.dateKey}
                      data-outside={cell.outside ? "true" : undefined}
                      data-today={isToday ? "true" : undefined}
                      data-selected={isSelected ? "true" : undefined}
                      data-in-range={isInRange ? "true" : undefined}
                      data-variant={isSelected ? "primary" : undefined}
                      aria-label={`${cell.year}年${cell.month + 1}月${cell.day}日`}
                      aria-pressed={isSelected}
                      onClick={() => {
                        if (allowed) onSelectDay(cell.year, cell.month, cell.day, cell.dayMs);
                      }}
                      onKeyDown={event => handleDayKeyDown(event, cell.year, cell.month, cell.day, cell.weekday)}
                      className={cn(
                        "elves-focus-ring inline-flex h-[28px] w-full max-w-[38px] min-w-0 items-center justify-center rounded-[6px] border-0 bg-transparent p-0",
                        "text-[length:var(--control-font-size-sm,12px)] leading-none text-fg select-none cursor-pointer",
                        cell.outside && !isSelected && "text-muted opacity-55",
                        isToday && !isSelected && "font-semibold shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--focus-ring)_65%,transparent)]",
                        isInRange && !isSelected && "bg-[color-mix(in_srgb,var(--accent-solid,var(--focus-ring))_16%,transparent)] text-fg",
                        // 用户要求（2026-12-22）：日期格彼此紧挨、没有分界，按 DESIGN.md 第 43.1 条恢复悬停底色，标出当前指向哪一天；
                        // 只作用于静止时没有底色的可选日期：已选与区间内日期自带底色，悬停时保持原样（否则区间内会变浅，像被挖掉一格）；禁用日期不响应，触屏不显示。
                        !isSelected && !isInRange && allowed && "hover:bg-control-hover",
                        isSelected && "bg-button-bg text-button-fg font-semibold opacity-100",
                        !allowed && "opacity-28 cursor-not-allowed",
                      )}
                    >
                      {cell.day}
                    </button>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 日历列底栏（严格位于右侧 326px 日历列内部，绝不侵入左侧快捷列，双时间 Select 与确定按钮均 32px 等高）。 */
/*
 * 用户要求：时间选择使用公共 Select 组件（禁用原生 <select>），与“确定”按钮同一底栏且严格限定在日历列宽内，
 * 时间左对齐、确定按钮固定右侧，全部 32px 等高，不展示冗长格式/时区/范围文案。
 */
function DateTimePopoverFooter({
  mode,
  selectedHour,
  selectedMinute,
  hourOptions,
  minuteOptions,
  currentStartMs,
  currentEndMs,
  placeholder,
  onHourChange,
  onMinuteChange,
  onClearRange,
  onConfirm,
  onTimePopupOpenChange,
  registerTimePopupCloser,
}: {
  mode: DateTimeMode;
  selectedHour: number;
  selectedMinute: number;
  hourOptions: ReadonlyArray<TimeUnitOption>;
  minuteOptions: ReadonlyArray<TimeUnitOption>;
  currentStartMs: number | null;
  currentEndMs: number | null;
  placeholder: string;
  onHourChange: (nextHour: number) => void;
  onMinuteChange: (nextMinute: number) => void;
  onClearRange: () => void;
  onConfirm: () => void;
  onTimePopupOpenChange?: (nextOpen: boolean) => void;
  registerTimePopupCloser?: (slot: "hour" | "minute", closer: (() => void) | null) => void;
}) {
  if (mode === "datetime") {
    return (
      <div className="flex items-center justify-between gap-2 border-t border-[color-mix(in_srgb,var(--text)_9%,transparent)] bg-[color-mix(in_srgb,var(--text)_3.2%,var(--control-bg))] px-3 py-[10px]">
        <div className="inline-flex min-w-0 items-center gap-[6px]">
          <span className="inline-flex shrink-0 items-center gap-1 text-[length:var(--control-font-size-sm,12px)] font-medium text-muted whitespace-nowrap select-none">
            <ClockIcon />
            <span>时间</span>
          </span>
          <div className="inline-flex items-center gap-1">
            <TimeUnitSelect
              ariaLabel="选择小时"
              value={String(selectedHour)}
              options={hourOptions}
              onOpenChange={onTimePopupOpenChange}
              registerCloser={closer => registerTimePopupCloser?.("hour", closer)}
              onValueChange={nextStr => {
                const nextHour = Number(nextStr);
                if (Number.isInteger(nextHour)) onHourChange(nextHour);
              }}
            />
            <span aria-hidden="true" className="text-[length:var(--control-font-size-md,13px)] font-semibold text-muted select-none">
              :
            </span>
            <TimeUnitSelect
              ariaLabel="选择分钟"
              value={String(selectedMinute)}
              options={minuteOptions}
              onOpenChange={onTimePopupOpenChange}
              registerCloser={closer => registerTimePopupCloser?.("minute", closer)}
              onValueChange={nextStr => {
                const nextMinute = Number(nextStr);
                if (Number.isInteger(nextMinute)) onMinuteChange(nextMinute);
              }}
            />
          </div>
        </div>
        <Button variant="primary" size="sm" aria-label="确定选择的时间" onClick={onConfirm}>
          确定
        </Button>
      </div>
    );
  }

  if (mode === "date-range") {
    const summary = formatRangeDisplay(currentStartMs, currentEndMs, placeholder);
    return (
      <div className="flex items-center justify-between gap-[10px] border-t border-[color-mix(in_srgb,var(--text)_9%,transparent)] bg-[color-mix(in_srgb,var(--text)_3.2%,var(--control-bg))] px-3 py-[10px]">
        <span title={summary} className="min-w-0 flex-1 truncate text-[length:var(--control-font-size-sm,12px)] text-muted">
          {summary}
        </span>
        <div className="inline-flex shrink-0 items-center gap-[6px]">
          <Button variant="secondary" size="sm" aria-label="清空日期范围" disabled={currentStartMs == null && currentEndMs == null} onClick={onClearRange}>
            清空
          </Button>
          <Button variant="primary" size="sm" aria-label="确定选择的日期范围" onClick={onConfirm}>
            确定
          </Button>
        </div>
      </div>
    );
  }

  return null;
}

/** 统一日期时间触发器（icon 模式：左侧文本直接编辑 + 右侧方案 C 透明日历按钮；trigger 模式：整块按钮触发）。 */
function DateTimeTrigger({
  id,
  controlId,
  triggerMode,
  size,
  compact,
  disabled,
  isInvalid,
  isOpen,
  inputFocused,
  inputText,
  displayText,
  placeholder,
  ariaLabel,
  className,
  setContainerRef,
  iconButtonRef,
  triggerButtonRef,
  onInputFocus,
  onInputBlur,
  onInputChange,
  onInputKeyDown,
  onTriggerArrowOpen,
}: {
  id?: string;
  controlId: string;
  triggerMode: DateTimeTriggerMode;
  size: DateTimeSize;
  compact: boolean;
  disabled: boolean;
  isInvalid: boolean;
  isOpen: boolean;
  inputFocused: boolean;
  inputText: string;
  displayText: string;
  placeholder: string;
  ariaLabel: string;
  className?: string;
  setContainerRef: (node: HTMLDivElement | null) => void;
  iconButtonRef: RefObject<HTMLButtonElement | null>;
  triggerButtonRef: RefObject<HTMLButtonElement | null>;
  onInputFocus: () => void;
  onInputBlur: (event: FocusEvent<HTMLInputElement>) => void;
  onInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onInputKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onTriggerArrowOpen: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const triggerActiveRing = isOpen || inputFocused;
  const padX = compact ? "5px" : "var(--ui-control-pad-x, 10px)";
  const isEmpty = !displayText;

  // DESIGN.md 第 42.1 / 42.2 条：外框统一承接单一 1px 内描边，错误态聚焦改用错误色单圈描边且绝不双框
  const triggerOutlineClass = isInvalid
    ? triggerActiveRing
      ? "outline outline-1 -outline-offset-1 outline-danger border-transparent"
      : "border-danger"
    : triggerActiveRing
      ? "outline outline-1 -outline-offset-1 outline-focus-ring border-transparent"
      : "border-line";

  if (triggerMode === "icon") {
    return (
      <div
        ref={setContainerRef}
        id={id}
        data-trigger-mode="icon"
        data-size={size}
        data-disabled={disabled ? "true" : undefined}
        data-invalid={isInvalid ? "true" : undefined}
        // 按 6072e9be6 恢复（LP-0260）：旧位置 assets/harness/ui/datetime.js:247-255（icon 模式同步在根容器与内部输入框透传 aria-invalid）
        aria-invalid={isInvalid ? "true" : undefined}
        // 按 6072e9be6 恢复（LP-0085 C2-0023）：旧位置 assets/harness/ui/datetime.js & scripts/conversation-pane-dom.test.mjs:5366（icon 模式根容器与日历图标按钮同步维护 aria-expanded）
        aria-expanded={isOpen ? "true" : "false"}
        data-empty={!inputText.trim() ? "true" : "false"}
        className={cn(
          "relative inline-flex w-full min-w-[60px] max-w-full items-center",
          "rounded-[var(--radius-control,8px)] border bg-composer text-fg font-sans leading-[1.2] tabular-nums",
          "transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))]",
          // 用户要求（2026-12-21）：去除 DateTimePicker 触发器及内部控件 hover 视觉变化，仅保留光标与展开/选中/禁用态；日期格除外（2026-12-22 恢复，见日历网格处注释）。
          disabled && "opacity-45 cursor-not-allowed",
          triggerSizeClasses[size],
          triggerOutlineClass,
          className,
        )}
      >
        <input
          id={`${controlId}-input`}
          type="text"
          value={inputText}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          aria-label={ariaLabel}
          aria-invalid={isInvalid || undefined}
          onFocus={onInputFocus}
          onBlur={onInputBlur}
          onChange={onInputChange}
          onKeyDown={onInputKeyDown}
          style={{ paddingLeft: padX }}
          className={cn(
            // 按 6072e9be6 恢复（LP-0806）：旧位置 assets/harness/ui/datetime.js:831（保留 ui-datetime-input 类名以联动 Alt+ArrowDown 键盘导航模态切换）
            "ui-datetime-input",
            "h-full min-h-0 min-w-0 flex-1 border-0 bg-transparent pr-0 text-inherit font-inherit text-[length:inherit]",
            "leading-[1.2] tabular-nums outline-none shadow-none placeholder:text-muted disabled:cursor-not-allowed",
          )}
        />
        {/* 方案 C 纯净透明无底框日历图标按钮，保持 ≥32px × 全高透明热区 */}
        <BasePopover.Trigger
          ref={iconButtonRef}
          type="button"
          disabled={disabled}
          aria-label={`打开${ariaLabel}选择器`}
          aria-haspopup="dialog"
          onKeyDown={onTriggerArrowOpen}
          style={{ paddingRight: padX }}
          className={cn(
            "elves-focus-ring relative inline-flex h-full min-w-8 shrink-0 items-center justify-center py-0 pl-2",
            "border-0 bg-transparent text-muted cursor-pointer select-none touch-manipulation",
            "transition-[color,opacity] duration-150 active:enabled:opacity-70",
            isOpen && "text-fg",
            "disabled:cursor-not-allowed",
          )}
        >
          <CalendarIcon />
        </BasePopover.Trigger>
      </div>
    );
  }

  return (
    <div ref={setContainerRef} className={cn("inline-flex w-full min-w-[60px] max-w-full", className)}>
      <BasePopover.Trigger
        ref={triggerButtonRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-invalid={isInvalid || undefined}
        data-trigger-mode="trigger"
        data-size={size}
        data-empty={isEmpty ? "true" : "false"}
        onKeyDown={onTriggerArrowOpen}
        style={{ paddingLeft: padX, paddingRight: padX }}
        className={cn(
          "elves-focus-ring relative inline-flex w-full min-w-[60px] max-w-full items-center justify-between gap-[var(--ui-select-gap,8px)]",
          "rounded-[var(--radius-control,8px)] border bg-composer py-0 text-left text-fg font-sans leading-[1.2] tabular-nums whitespace-nowrap",
          "select-none touch-manipulation cursor-pointer transition-[background-color,border-color,opacity] duration-[var(--duration-control-color,var(--duration-control,150ms))]",
          isOpen && "bg-composer-hover",
          disabled && "opacity-45 cursor-not-allowed",
          triggerSizeClasses[size],
          triggerOutlineClass,
        )}
      >
        <span className={cn("min-w-0 flex-1 truncate leading-[1.2]", isEmpty && "text-muted")}>{isEmpty ? placeholder : displayText}</span>
        <CalendarIcon className={cn("text-muted", isOpen && "text-fg")} />
      </BasePopover.Trigger>
    </div>
  );
}

interface SnapshotState {
  valueMs: number | null;
  startMs: number | null;
  endMs: number | null;
  inputText: string;
}

export function DateTimePicker({
  id,
  mode = "datetime",
  // 用户要求默认采用 icon 触发模式：左侧支持直接键入修改时间，仅点击右侧图标按钮打开浮层。
  triggerMode = "icon",
  size = "md",
  compact = false,
  value,
  defaultValue = null,
  onChange,
  startMs,
  endMs,
  defaultStartMs = null,
  defaultEndMs = null,
  onRangeChange,
  minMs = null,
  maxMs = null,
  presets = [],
  placeholder,
  label = "选择日期时间",
  ariaLabel,
  disabled = false,
  invalid = false,
  open,
  defaultOpen = false,
  onOpenChange,
  side = "bottom",
  align,
  weekStartsOn = 1,
  className,
  popoverClassName,
  ref,
}: DateTimePickerProps) {
  const overlayZ = useOverlayZIndex();
  const safeMode = normalizeDateTimeMode(mode);
  const isRange = safeMode === "date-range";
  // 日期范围模式以整块触发器展示区间摘要，固定使用 trigger 模式展开浮层（对齐 assets/harness/ui/datetime.js）。
  const safeTriggerMode: DateTimeTriggerMode = isRange ? "trigger" : normalizeDateTimeTriggerMode(triggerMode);
  const safeSize = normalizeDateTimeSize(size);
  const resolvedAria = ariaLabel ?? label;
  const resolvedPlaceholder = placeholder || (isRange ? "全部时间" : safeMode === "date" ? "YYYY-MM-DD" : "YYYY-MM-DD HH:mm");
  const generatedId = useId();
  const controlId = id || generatedId;
  const effectiveGranularity: "date" | "datetime" = isRange || safeMode === "date" ? "date" : "datetime";

  const isSingleControlled = value !== undefined;
  const isRangeControlled = startMs !== undefined || endMs !== undefined;
  const isOpenControlled = open !== undefined;

  const parsedControlledValue = useMemo(
    () => (isSingleControlled ? parseDateTimeMs(value, effectiveGranularity) : null),
    [isSingleControlled, value, effectiveGranularity],
  );
  const [uncontrolledValueMs, setUncontrolledValueMs] = useState<number | null>(() => parseDateTimeMs(defaultValue, effectiveGranularity));
  const currentValueMs = isSingleControlled ? parsedControlledValue : uncontrolledValueMs;

  const parsedControlledStart = useMemo(() => (startMs === undefined ? null : parseDateTimeMs(startMs, "date")), [startMs]);
  const parsedControlledEnd = useMemo(() => (endMs === undefined ? null : parseDateTimeMs(endMs, "date")), [endMs]);
  const [uncontrolledStartMs, setUncontrolledStartMs] = useState<number | null>(() => parseDateTimeMs(defaultStartMs, "date"));
  const [uncontrolledEndMs, setUncontrolledEndMs] = useState<number | null>(() => parseDateTimeMs(defaultEndMs, "date"));
  const currentStartMs = isRangeControlled ? parsedControlledStart : uncontrolledStartMs;
  const currentEndMs = isRangeControlled ? parsedControlledEnd : uncontrolledEndMs;

  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const currentOpen = isOpenControlled ? Boolean(open) : uncontrolledOpen;
  const [inputText, setInputText] = useState<string>(() => formatDisplayValue(currentValueMs, safeMode));
  const [inputFocused, setInputFocused] = useState(false);
  const [textParseInvalid, setTextParseInvalid] = useState(false);

  const initialAnchorMs = useMemo(() => {
    const base = isRange ? (currentEndMs ?? currentStartMs) : currentValueMs;
    if (base != null) return base;
    return clampToBounds(Date.now(), minMs, maxMs, effectiveGranularity) ?? normalizeTimestamp(Date.now(), effectiveGranularity) ?? Date.now();
  }, [isRange, currentEndMs, currentStartMs, currentValueMs, minMs, maxMs, effectiveGranularity]);

  const initialDate = new Date(initialAnchorMs);
  const [viewYear, setViewYear] = useState(initialDate.getFullYear());
  const [viewMonth, setViewMonth] = useState(initialDate.getMonth());
  const [pendingFocusDayKey, setPendingFocusDayKey] = useState("");

  const triggerContainerRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const iconButtonRef = useRef<HTMLButtonElement | null>(null);
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const dayButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const snapshotRef = useRef<SnapshotState>({ valueMs: currentValueMs, startMs: currentStartMs, endMs: currentEndMs, inputText });
  const prevOpenRef = useRef(currentOpen);
  const preserveInvalidInputRef = useRef(false);
  const openTimePopupCountRef = useRef(0);
  const timePopupClosersRef = useRef<{ hour: (() => void) | null; minute: (() => void) | null }>({ hour: null, minute: null });

  // 通用日期时间浮层未显式指定 align 时遵循可视区域 65%/35% 水平展开方向（管理器等显式传 align 的例外保持不变）。
  const { align: resolvedAlign, syncNow: syncAutoAlign } = useAutoMenuHorizontalAlign({
    open: currentOpen,
    explicitAlign: align,
    triggerRef: triggerContainerRef,
    side,
  });

  useEffect(() => {
    if (currentValueMs !== null) {
      preserveInvalidInputRef.current = false;
    }
    if (!inputFocused) {
      // 按 6072e9be6 恢复（LP-0260）：旧位置 assets/harness/ui/datetime.js:847-858（非法输入置空值后保留用户原文不被受控同步清空）
      if (preserveInvalidInputRef.current && currentValueMs === null) return;
      setInputText(formatDisplayValue(currentValueMs, safeMode));
      setTextParseInvalid(false);
    }
  }, [currentValueMs, safeMode, inputFocused]);

  // 受控 open 由外部置为 true 时同步当前视口月份与打开前草稿快照，防止停留在旧月份
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = currentOpen;
    if (!wasOpen && currentOpen) {
      // 按 6072e9be6 恢复（LP-0260）：输入非法日期置空值后点击日历图标展开浮层时，仍须保留用户输入原文与非法态不被受控空值覆盖。
      const preserveInvalid = preserveInvalidInputRef.current && currentValueMs === null;
      const syncedInputText = inputFocused || preserveInvalid ? inputText : formatDisplayValue(currentValueMs, safeMode);
      snapshotRef.current = {
        valueMs: currentValueMs,
        startMs: currentStartMs,
        endMs: currentEndMs,
        inputText: syncedInputText,
      };
      if (!inputFocused && !preserveInvalid) {
        setInputText(syncedInputText);
        setTextParseInvalid(false);
      }
      const targetMs =
        (isRange ? (currentEndMs ?? currentStartMs) : currentValueMs) ?? clampToBounds(Date.now(), minMs, maxMs, effectiveGranularity) ?? Date.now();
      const targetDate = new Date(targetMs);
      setViewYear(targetDate.getFullYear());
      setViewMonth(targetDate.getMonth());
    }
  }, [currentOpen, currentValueMs, currentStartMs, currentEndMs, effectiveGranularity, inputFocused, inputText, isRange, maxMs, minMs, safeMode]);

  useEffect(() => {
    if (!currentOpen || !pendingFocusDayKey) return;
    const node = dayButtonRefs.current.get(pendingFocusDayKey);
    if (node && !node.disabled) node.focus({ preventScroll: true });
    setPendingFocusDayKey("");
  }, [currentOpen, pendingFocusDayKey, viewYear, viewMonth]);

  const setOpenState = (nextOpen: boolean) => {
    if (!isOpenControlled) setUncontrolledOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  // 按 6072e9be6 恢复（LP-0260）：旧位置 assets/harness/ui/datetime.js:950-975（禁用状态切换为 true 时立即关闭已打开的日期浮层）
  useEffect(() => {
    if (disabled && currentOpen) setOpenState(false);
  }, [disabled, currentOpen]);

  const restoreTriggerFocus = () => {
    const target = safeTriggerMode === "icon" ? iconButtonRef.current : triggerButtonRef.current;
    target?.focus({ preventScroll: true });
  };

  const emitSingleChange = (nextMs: number | null) => {
    if (!isSingleControlled) setUncontrolledValueMs(nextMs);
    onChange?.(nextMs, formatDisplayValue(nextMs, safeMode));
  };

  const emitRangeChange = (nextStart: number | null, nextEnd: number | null) => {
    if (!isRangeControlled) {
      setUncontrolledStartMs(nextStart);
      setUncontrolledEndMs(nextEnd);
    }
    onRangeChange?.(nextStart, nextEnd);
  };

  const commitSingleMs = (candidateMs: number, { closeAfter = false }: { closeAfter?: boolean } = {}) => {
    const clamped = clampToBounds(candidateMs, minMs, maxMs, safeMode);
    if (clamped == null) return;
    const nextDate = new Date(clamped);
    setViewYear(nextDate.getFullYear());
    setViewMonth(nextDate.getMonth());
    preserveInvalidInputRef.current = false;
    setInputText(formatDisplayValue(clamped, safeMode));
    setTextParseInvalid(false);
    if (clamped !== currentValueMs) emitSingleChange(clamped);
    if (closeAfter) {
      setOpenState(false);
      restoreTriggerFocus();
    }
  };

  const commitRange = (nextStart: number | null, nextEnd: number | null, { syncView = false }: { syncView?: boolean } = {}) => {
    const normalizedStart = nextStart == null ? null : clampToBounds(nextStart, minMs, maxMs, "date");
    const normalizedEnd = nextEnd == null ? null : clampToBounds(nextEnd, minMs, maxMs, "date");
    if (syncView && (normalizedEnd != null || normalizedStart != null)) {
      const anchor = new Date((normalizedEnd ?? normalizedStart) as number);
      setViewYear(anchor.getFullYear());
      setViewMonth(anchor.getMonth());
    }
    if (normalizedStart !== currentStartMs || normalizedEnd !== currentEndMs) emitRangeChange(normalizedStart, normalizedEnd);
  };

  const handleOpenChange = (nextOpen: boolean, eventDetails?: BasePopover.Root.ChangeEventDetails) => {
    if (disabled && nextOpen) return;
    if (nextOpen) {
      syncAutoAlign();
      snapshotRef.current = { valueMs: currentValueMs, startMs: currentStartMs, endMs: currentEndMs, inputText };
      const targetMs =
        (isRange ? (currentEndMs ?? currentStartMs) : currentValueMs) ?? clampToBounds(Date.now(), minMs, maxMs, effectiveGranularity) ?? Date.now();
      const targetDate = new Date(targetMs);
      setViewYear(targetDate.getFullYear());
      setViewMonth(targetDate.getMonth());
      setOpenState(true);
      return;
    }

    // DESIGN.md 第 113 条：按 Esc 关闭时恢复打开前快照并回焦触发器
    if (eventDetails?.reason === "escape-key") {
      const snap = snapshotRef.current;
      if (isRange) {
        if (snap.startMs !== currentStartMs || snap.endMs !== currentEndMs) emitRangeChange(snap.startMs, snap.endMs);
      } else {
        preserveInvalidInputRef.current = false;
        if (snap.valueMs !== currentValueMs) emitSingleChange(snap.valueMs);
        setInputText(snap.inputText);
        setTextParseInvalid(false);
      }
      setOpenState(false);
      restoreTriggerFocus();
      return;
    }

    setOpenState(false);
  };

  const handleTimePopupOpenChange = (nextOpen: boolean) => {
    openTimePopupCountRef.current = Math.max(0, openTimePopupCountRef.current + (nextOpen ? 1 : -1));
  };

  const registerTimePopupCloser = (slot: "hour" | "minute", closer: (() => void) | null) => {
    timePopupClosersRef.current[slot] = closer;
  };

  useOverlayRegistration(
    currentOpen,
    reason => {
      const action = resolveDateTimeOverlayDismiss({ reason, openTimePopupCount: openTimePopupCountRef.current });
      if (action === "ignore") return false;
      if (action === "close-time-popup") {
        timePopupClosersRef.current.hour?.();
        timePopupClosersRef.current.minute?.();
        return true;
      }
      if (action === "close-escape") {
        handleOpenChange(false, { reason: "escape-key" } as BasePopover.Root.ChangeEventDetails);
      } else {
        handleOpenChange(false);
      }
      return true;
    },
    {
      kind: "popover",
      containsNode: node => {
        if (popupRef.current?.contains(node) || triggerContainerRef.current?.contains(node)) return true;
        if (node instanceof Element && node.closest('[data-datetime-time-popup="true"]')) return true;
        return false;
      },
    },
  );

  const applyDirectText = (rawText: string, normalizeOnValid: boolean) => {
    if (disabled) return;
    const result = resolveDirectTextEdit(rawText, {
      mode: effectiveGranularity,
      minMs,
      maxMs,
      currentValueMs,
      normalizeOnValid,
    });
    preserveInvalidInputRef.current = result.preserveInvalidText;
    if (result.kind === "empty") {
      setTextParseInvalid(false);
      if (result.emitChange) emitSingleChange(null);
      if (normalizeOnValid) setInputText(result.nextInputText);
      return;
    }
    if (result.kind === "invalid") {
      if (result.emitChange) emitSingleChange(null);
      if (normalizeOnValid) setTextParseInvalid(true);
      return;
    }
    setTextParseInvalid(false);
    const nextDate = new Date(result.nextValueMs as number);
    setViewYear(nextDate.getFullYear());
    setViewMonth(nextDate.getMonth());
    if (normalizeOnValid) setInputText(result.nextInputText);
    if (result.emitChange) emitSingleChange(result.nextValueMs);
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    setInputText(event.target.value);
    applyDirectText(event.target.value, false);
  };

  const handleInputBlur = (_event: FocusEvent<HTMLInputElement>) => {
    setInputFocused(false);
    applyDirectText(inputText, true);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled || event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      applyDirectText(inputText, true);
    } else if (event.altKey && event.key === "ArrowDown") {
      event.preventDefault();
      if (!currentOpen) handleOpenChange(true);
    }
  };

  const handleTriggerArrowOpen = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!currentOpen) handleOpenChange(true);
    }
  };

  const selectedDate = new Date((isRange ? (currentEndMs ?? currentStartMs) : currentValueMs) ?? initialAnchorMs);
  const selectedYear = selectedDate.getFullYear();
  const selectedMonth = selectedDate.getMonth();
  const selectedDay = selectedDate.getDate();
  const selectedHour = selectedDate.getHours();
  const selectedMinute = selectedDate.getMinutes();

  const hourOptions = useMemo<TimeUnitOption[]>(
    () =>
      safeMode !== "datetime"
        ? []
        : Array.from({ length: 24 }, (_, hour) => ({
            value: String(hour),
            label: `${pad2(hour)} 时`,
            disabled: !isHourAllowed(selectedYear, selectedMonth, selectedDay, hour, minMs, maxMs),
          })),
    [safeMode, selectedYear, selectedMonth, selectedDay, minMs, maxMs],
  );

  const minuteOptions = useMemo<TimeUnitOption[]>(
    () =>
      safeMode !== "datetime"
        ? []
        : Array.from({ length: 60 }, (_, minute) => ({
            value: String(minute),
            label: `${pad2(minute)} 分`,
            disabled: !isMinuteAllowed(selectedYear, selectedMonth, selectedDay, selectedHour, minute, minMs, maxMs),
          })),
    [safeMode, selectedYear, selectedMonth, selectedDay, selectedHour, minMs, maxMs],
  );

  const isInvalid = Boolean(invalid || textParseInvalid);
  const displayText = isRange
    ? currentStartMs == null && currentEndMs == null
      ? ""
      : formatRangeDisplay(currentStartMs, currentEndMs, resolvedPlaceholder)
    : formatDisplayValue(currentValueMs, safeMode);

  const setContainerRef = (node: HTMLDivElement | null) => {
    triggerContainerRef.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };

  return (
    <BasePopover.Root open={currentOpen} onOpenChange={handleOpenChange} modal={false}>
      <DateTimeTrigger
        id={id}
        controlId={controlId}
        triggerMode={safeTriggerMode}
        size={safeSize}
        compact={compact}
        disabled={disabled}
        isInvalid={isInvalid}
        isOpen={currentOpen}
        inputFocused={inputFocused}
        inputText={inputText}
        displayText={displayText}
        placeholder={resolvedPlaceholder}
        ariaLabel={resolvedAria}
        className={className}
        setContainerRef={setContainerRef}
        iconButtonRef={iconButtonRef}
        triggerButtonRef={triggerButtonRef}
        onInputFocus={() => setInputFocused(true)}
        onInputBlur={handleInputBlur}
        onInputChange={handleInputChange}
        onInputKeyDown={handleInputKeyDown}
        onTriggerArrowOpen={handleTriggerArrowOpen}
      />

      <BasePopover.Portal>
        {/* 对齐 6072e9be6 ui/datetime.js:322-334：日期面板仅在上下方向翻转，禁止极矮视口下翻到侧轴。 */}
        <BasePopover.Positioner
          anchor={triggerContainerRef}
          side={side}
          align={resolvedAlign}
          sideOffset={4}
          collisionPadding={8}
          collisionAvoidance={{ fallbackAxisSide: "none" }}
          className={overlayZ.menu}
        >
          {/*
           * 用户要求（OPT-002 & DESIGN.md 99.5）：日期时间浮层属于高频效率菜单，复用 .elves-menu-popup 实现
           * 打开 0ms 即时显示，与菜单组件统一使用 120ms 关闭淡出（Ease-In 微缩放 + 透明度）；
           * 逻辑态立即关闭，视觉节点淡出后卸载；覆盖内边距为 0 以对齐方案 C 贴边分栏分隔线。
           */}
          <BasePopover.Popup
            ref={popupRef}
            role="dialog"
            data-hover-instant="true"
            aria-label={isRange ? "选择日期范围" : safeMode === "date" ? "选择日期" : "选择日期与时间"}
            className={cn(
              "elves-menu-popup flex w-max max-w-[calc(100vw-16px)] flex-col overflow-hidden p-0 outline-none tabular-nums",
              "font-sans text-[length:var(--menu-font-size,13px)] leading-[1.4]",
              popoverClassName,
            )}
          >
            <div className="flex items-stretch max-[760px]:flex-col">
              <DateTimePresetRail
                presets={presets}
                mode={safeMode}
                placeholder={resolvedPlaceholder}
                minMs={minMs}
                maxMs={maxMs}
                onSelectSingle={ms => commitSingleMs(ms, { closeAfter: safeMode === "date" })}
                onSelectRange={(nextStart, nextEnd) => commitRange(nextStart, nextEnd, { syncView: true })}
              />

              <div className="flex w-[326px] flex-col max-[760px]:w-[min(326px,calc(100vw-16px))]">
                <DateTimeCalendarPanel
                  viewYear={viewYear}
                  viewMonth={viewMonth}
                  weekStartsOn={weekStartsOn}
                  mode={safeMode}
                  currentValueMs={currentValueMs}
                  currentStartMs={currentStartMs}
                  currentEndMs={currentEndMs}
                  selectedYear={selectedYear}
                  selectedMonth={selectedMonth}
                  selectedDay={selectedDay}
                  minMs={minMs}
                  maxMs={maxMs}
                  dayButtonRefs={dayButtonRefs}
                  onStepMonth={delta => {
                    const next = stepCalendarMonth(viewYear, viewMonth, delta);
                    setViewYear(next.year);
                    setViewMonth(next.month);
                  }}
                  onSelectDay={(year, month, day, dayMs) => {
                    if (isRange) {
                      if (currentStartMs == null || currentEndMs != null) commitRange(dayMs, null);
                      else if (dayMs < currentStartMs) commitRange(dayMs, currentStartMs);
                      else commitRange(currentStartMs, dayMs);
                      return;
                    }
                    const candidate = new Date(
                      year,
                      month,
                      day,
                      safeMode === "date" ? 0 : selectedHour,
                      safeMode === "date" ? 0 : selectedMinute,
                      0,
                      0,
                    ).getTime();
                    commitSingleMs(candidate, { closeAfter: safeMode === "date" });
                  }}
                  onNavigateDay={nextDate => {
                    const ny = nextDate.getFullYear();
                    const nm = nextDate.getMonth();
                    const nd = nextDate.getDate();
                    setViewYear(ny);
                    setViewMonth(nm);
                    setPendingFocusDayKey(`${ny}-${pad2(nm + 1)}-${pad2(nd)}`);
                  }}
                />

                <DateTimePopoverFooter
                  mode={safeMode}
                  selectedHour={selectedHour}
                  selectedMinute={selectedMinute}
                  hourOptions={hourOptions}
                  minuteOptions={minuteOptions}
                  currentStartMs={currentStartMs}
                  currentEndMs={currentEndMs}
                  placeholder={resolvedPlaceholder}
                  onHourChange={nextHour => commitSingleMs(new Date(selectedYear, selectedMonth, selectedDay, nextHour, selectedMinute, 0, 0).getTime())}
                  onMinuteChange={nextMinute => commitSingleMs(new Date(selectedYear, selectedMonth, selectedDay, selectedHour, nextMinute, 0, 0).getTime())}
                  onClearRange={() => commitRange(null, null)}
                  onConfirm={() => {
                    setOpenState(false);
                    restoreTriggerFocus();
                  }}
                  onTimePopupOpenChange={handleTimePopupOpenChange}
                  registerTimePopupCloser={registerTimePopupCloser}
                />
              </div>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
