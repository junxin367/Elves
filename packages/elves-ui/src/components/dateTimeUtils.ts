/*
 * 日期时间选择器纯函数与类型真源（零 DOM / React 依赖）：
 * 严格对齐 assets/harness/ui/datetime.js 与 DESIGN.md 第 55 条，
 * 覆盖格式解析（含闰年与当月真实天数防溢出校验）、展示格式化、边界夹紧、跨年翻月、
 * 固定 6×7 = 42 格单月网格生成及日/时/分可选范围判定。
 */

export const DATETIME_HEIGHTS = Object.freeze({ sm: 32, md: 36, lg: 40 } as const);
export const DATETIME_SIZES = Object.freeze(["sm", "md", "lg"] as const);
export const DATETIME_MODES = Object.freeze(["datetime", "date", "date-range"] as const);
export const DATETIME_TRIGGER_MODES = Object.freeze(["icon", "trigger"] as const);

export const CALENDAR_GRID_CELL_COUNT = 42;
export const CALENDAR_WEEKDAY_LABELS_MONDAY = Object.freeze(["一", "二", "三", "四", "五", "六", "日"] as const);
export const CALENDAR_WEEKDAY_LABELS_SUNDAY = Object.freeze(["日", "一", "二", "三", "四", "五", "六"] as const);

export type DateTimeSize = (typeof DATETIME_SIZES)[number];
export type DateTimeMode = (typeof DATETIME_MODES)[number];
export type DateTimeTriggerMode = (typeof DATETIME_TRIGGER_MODES)[number];
export type DateTimeInput = Date | number | string | null | undefined;
export type CalendarWeekStart = 0 | 1;

export interface CalendarMonthRef {
  year: number;
  month: number;
}

export interface CalendarGridCell {
  year: number;
  month: number;
  day: number;
  dayMs: number;
  dateKey: string;
  outside: boolean;
  weekday: number;
}

export function pad2(value: number): string {
  return String(Math.trunc(value)).padStart(2, "0");
}

export function normalizeDateTimeMode(mode?: string | null): DateTimeMode {
  if (mode === "date" || mode === "date-range" || mode === "datetime") {
    return mode;
  }
  return "datetime";
}

export function normalizeDateTimeTriggerMode(triggerMode?: string | null): DateTimeTriggerMode {
  if (triggerMode === "trigger" || triggerMode === "icon") {
    return triggerMode;
  }
  return "icon";
}

export function normalizeDateTimeSize(size?: string | null): DateTimeSize {
  if (size === "sm" || size === "md" || size === "lg") {
    return size;
  }
  return "md";
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function getDaysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 0 || month > 11) {
    return 0;
  }
  if (month === 1) {
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 3 || month === 5 || month === 8 || month === 10) {
    return 30;
  }
  return 31;
}

function isValidCalendarYmd(year: number, monthIndex: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || !Number.isInteger(day)) {
    return false;
  }
  if (monthIndex < 0 || monthIndex > 11) {
    return false;
  }
  const maxDay = getDaysInMonth(year, monthIndex);
  return day >= 1 && day <= maxDay;
}

function effectiveGranularity(mode: DateTimeMode): "date" | "datetime" {
  return mode === "date" || mode === "date-range" ? "date" : "datetime";
}

export function normalizeTimestamp(ms: number, mode: DateTimeMode = "datetime"): number | null {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  if (effectiveGranularity(mode) === "date") {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
  }
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), 0, 0).getTime();
}

const LOCAL_DATETIME_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/;
const LEADING_YMD_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[T\s])/;

/**
 * 解析日期时间输入为归一化毫秒时间戳：
 * 支持 YYYY-MM-DD HH:mm、YYYY/M/D H:m、YYYY-MM-DDTHH:mm、YYYY-MM-DD、时间戳与 Date，
 * 严格校验闰年与每月真实天数，防止 2026-02-29 / 2026-02-30 / 2026-04-31 静默溢出。
 */
export function parseDateTimeMs(value: DateTimeInput, mode: DateTimeMode = "datetime"): number | null {
  const safeMode = effectiveGranularity(normalizeDateTimeMode(mode));
  if (value == null || value === "") return null;

  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? normalizeTimestamp(ms, safeMode) : null;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? normalizeTimestamp(value, safeMode) : null;
  }

  const text = String(value).trim();
  if (!text) return null;

  const match = text.match(LOCAL_DATETIME_RE);
  if (match) {
    const year = Number(match[1]);
    const monthIndex = Number(match[2]) - 1;
    const day = Number(match[3]);
    if (safeMode === "datetime" && (match[4] == null || match[5] == null)) {
      return null;
    }
    const hour = safeMode === "date" ? 0 : Number(match[4] ?? 0);
    const minute = safeMode === "date" ? 0 : Number(match[5] ?? 0);
    const second = match[6] == null ? 0 : Number(match[6]);
    if (!isValidCalendarYmd(year, monthIndex, day) || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      return null;
    }
    const date = new Date(year, monthIndex, day, hour, minute, 0, 0);
    if (date.getFullYear() !== year || date.getMonth() !== monthIndex || date.getDate() !== day) {
      return null;
    }
    return date.getTime();
  }

  if (safeMode === "date") {
    return null;
  }

  // 防护带时区偏移的 ISO 字符串（如 2026-02-30T12:00:00Z）被 Date.parse 静默滚动到下月
  const leadingYmd = text.match(LEADING_YMD_RE);
  if (leadingYmd) {
    const year = Number(leadingYmd[1]);
    const monthIndex = Number(leadingYmd[2]) - 1;
    const day = Number(leadingYmd[3]);
    if (!isValidCalendarYmd(year, monthIndex, day)) {
      return null;
    }
  }

  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? normalizeTimestamp(parsed, safeMode) : null;
}

export function formatInputValue(ms: number | null | undefined, mode: DateTimeMode = "datetime"): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const datePart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (effectiveGranularity(normalizeDateTimeMode(mode)) === "date") {
    return datePart;
  }
  return `${datePart}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatDisplayValue(ms: number | null | undefined, mode: DateTimeMode = "datetime"): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const datePart = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (effectiveGranularity(normalizeDateTimeMode(mode)) === "date") {
    return datePart;
  }
  return `${datePart} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatRangeDisplay(startMs: number | null | undefined, endMs: number | null | undefined, emptyLabel = "全部时间"): string {
  const validStart = startMs != null && Number.isFinite(startMs) && startMs > 0 ? startMs : null;
  const validEnd = endMs != null && Number.isFinite(endMs) && endMs > 0 ? endMs : null;
  if (validStart == null && validEnd == null) {
    return emptyLabel || "全部时间";
  }
  const left = validStart != null ? formatDisplayValue(validStart, "date") : "不限";
  const right = validEnd != null ? formatDisplayValue(validEnd, "date") : "不限";
  return `${left} ~ ${right}`;
}

export function clampToBounds(ms: number | null | undefined, minMs?: number | null, maxMs?: number | null, mode: DateTimeMode = "datetime"): number | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  const safeMode = effectiveGranularity(normalizeDateTimeMode(mode));
  let next = normalizeTimestamp(ms, safeMode);
  if (next == null) return null;
  if (minMs != null && Number.isFinite(minMs) && next < minMs) {
    next = normalizeTimestamp(minMs, safeMode);
  }
  if (next != null && maxMs != null && Number.isFinite(maxMs) && next > maxMs) {
    next = normalizeTimestamp(maxMs, safeMode);
  }
  return next;
}

export function stepCalendarMonth(year: number, month: number, delta: number): CalendarMonthRef {
  const total = year * 12 + month + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12;
  return { year: nextYear, month: nextMonth };
}

/**
 * 生成固定 6×7 = 42 格单月网格，保证跨月翻页高度零抖动（DESIGN.md 第 26 / 55 条）。
 * 默认 weekStartsOn = 1（周一起始，与 assets/harness/ui/datetime.js 一致），可选传 0（周日起始）。
 */
export function buildCalendarMonthGrid(year: number, month: number, weekStartsOn: CalendarWeekStart = 1): CalendarGridCell[] {
  const firstOfMonth = new Date(year, month, 1);
  const firstWeekday = firstOfMonth.getDay();
  const startOffset = weekStartsOn === 1 ? (firstWeekday + 6) % 7 : firstWeekday;
  const gridStart = new Date(year, month, 1 - startOffset);
  const cells: CalendarGridCell[] = [];

  for (let index = 0; index < CALENDAR_GRID_CELL_COUNT; index += 1) {
    const cellDate = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index, 0, 0, 0, 0);
    const cellYear = cellDate.getFullYear();
    const cellMonth = cellDate.getMonth();
    const cellDay = cellDate.getDate();
    cells.push({
      year: cellYear,
      month: cellMonth,
      day: cellDay,
      dayMs: cellDate.getTime(),
      dateKey: `${cellYear}-${pad2(cellMonth + 1)}-${pad2(cellDay)}`,
      outside: cellMonth !== month,
      weekday: cellDate.getDay(),
    });
  }

  return cells;
}

export function isDayAllowed(year: number, month: number, day: number, minMs?: number | null, maxMs?: number | null): boolean {
  const start = new Date(year, month, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, month, day, 23, 59, 59, 999).getTime();
  if (minMs != null && Number.isFinite(minMs) && end < minMs) return false;
  if (maxMs != null && Number.isFinite(maxMs) && start > maxMs) return false;
  return true;
}

export function isHourAllowed(year: number, month: number, day: number, hour: number, minMs?: number | null, maxMs?: number | null): boolean {
  const start = new Date(year, month, day, hour, 0, 0, 0).getTime();
  const end = new Date(year, month, day, hour, 59, 59, 999).getTime();
  if (minMs != null && Number.isFinite(minMs) && end < minMs) return false;
  if (maxMs != null && Number.isFinite(maxMs) && start > maxMs) return false;
  return true;
}

export function isMinuteAllowed(year: number, month: number, day: number, hour: number, minute: number, minMs?: number | null, maxMs?: number | null): boolean {
  const target = new Date(year, month, day, hour, minute, 0, 0).getTime();
  if (minMs != null && Number.isFinite(minMs) && target < minMs) return false;
  if (maxMs != null && Number.isFinite(maxMs) && target > maxMs) return false;
  return true;
}
