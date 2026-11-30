// 独立代理管理器统一的 Token、耗时与日期时间格式化工具。
// 与工作区 assets/harness/format.js 保持同一展示口径：
// - Token 简写统一为 k / M / B（至多 1 位小数去尾零，边界自动进位，如 999、12.4k、1M、1.2B）；
// - 耗时默认使用紧凑英文 d/h/m/s/ms，并支持通过 locale="zh" 切换中文单位 天/小时/分/秒/毫秒
//   （精确模式 <1s 显示毫秒、<60s 至多 2 位小数秒、>=60s 进位日/时/分/秒）；
// - 绝对日期时间统一为 24 小时制补零的 YYYY-MM-DD HH:mm:ss（无秒场景 YYYY-MM-DD HH:mm，列表紧凑 MM-DD HH:mm:ss）。

const MAX_TIMESTAMP_MS = 8640000000000000;
// 用户要求统一耗时工具支持显式指定英文（默认）或中文单位；须与工作区 assets/harness/format.js 同步维护。
export type DurationLocale = "en" | "zh";
const DURATION_UNITS = {
  en: { day: "d", hour: "h", minute: "m", second: "s", millisecond: "ms" },
  zh: { day: "天", hour: "小时", minute: "分", second: "秒", millisecond: "毫秒" },
} as const;

function resolveDurationUnits(locale?: DurationLocale) {
  return locale === "zh" ? DURATION_UNITS.zh : DURATION_UNITS.en;
}

function pad2(value: number | string): string {
  return String(value).padStart(2, "0");
}

function isValidNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function toValidDate(value: number | Date | null | undefined): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMESTAMP_MS) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function formatTokenCount(
  value: number | null | undefined,
  options: { fallback?: string } = {},
): string {
  const { fallback = "-" } = options;
  if (!isValidNonNegativeNumber(value)) return fallback;
  if (value >= 999_950_000) return `${Number((value / 1e9).toFixed(1))}B`;
  if (value >= 999_950) return `${Number((value / 1e6).toFixed(1))}M`;
  if (value >= 999.5) return `${Number((value / 1e3).toFixed(1))}k`;
  return String(Math.round(value));
}

export function formatExactTokenCount(
  value: number | null | undefined,
  options: { fallback?: string } = {},
): string {
  const { fallback = "-" } = options;
  if (!isValidNonNegativeNumber(value)) return fallback;
  return Math.round(value).toLocaleString("zh-CN");
}

export function formatDuration(
  seconds: number | null | undefined,
  options: { minSeconds?: number; locale?: DurationLocale; fallback?: string } = {},
): string {
  const { minSeconds = 0, locale = "en", fallback = "-" } = options;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return fallback;
  const units = resolveDurationUnits(locale);
  let remaining = Math.max(minSeconds, Math.floor(seconds));
  const days = Math.floor(remaining / 86400); remaining %= 86400;
  const hours = Math.floor(remaining / 3600); remaining %= 3600;
  const minutes = Math.floor(remaining / 60); remaining %= 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}${units.day}`);
  if (hours || days) parts.push(`${hours}${units.hour}`);
  if (minutes || hours || days) parts.push(`${minutes}${units.minute}`);
  if (remaining || !parts.length) parts.push(`${remaining}${units.second}`);
  return parts.join("");
}

export function formatDurationMs(
  milliseconds: number | null | undefined,
  options: { precision?: "auto" | "seconds"; minSeconds?: number; locale?: DurationLocale; fallback?: string } = {},
): string {
  const { precision = "auto", minSeconds = 0, locale = "en", fallback = "-" } = options;
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0) return fallback;
  if (precision === "seconds") return formatDuration(milliseconds / 1000, { minSeconds, locale, fallback });
  const units = resolveDurationUnits(locale);
  const roundedMs = Math.round(milliseconds);
  if (roundedMs < 1000) return `${roundedMs}${units.millisecond}`;
  if (milliseconds < 60_000) {
    const roundedSeconds = Math.round(milliseconds / 10) / 100;
    return roundedSeconds < 60
      ? `${roundedSeconds}${units.second}`
      : formatDuration(60, { minSeconds, locale, fallback });
  }
  return formatDuration(milliseconds / 1000, { minSeconds, locale, fallback });
}

export function formatDateTime(
  value: number | Date | null | undefined,
  options: { includeSeconds?: boolean; includeYear?: boolean; fallback?: string } = {},
): string {
  const { includeSeconds = true, includeYear = true, fallback = "-" } = options;
  const date = toValidDate(value);
  if (!date) return fallback;
  const year = String(date.getFullYear());
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hour = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  const second = pad2(date.getSeconds());
  const datePart = includeYear ? `${year}-${month}-${day}` : `${month}-${day}`;
  const timePart = includeSeconds ? `${hour}:${minute}:${second}` : `${hour}:${minute}`;
  return `${datePart} ${timePart}`;
}

export function formatDate(
  value: number | Date | null | undefined,
  options: { includeYear?: boolean; fallback?: string } = {},
): string {
  const { includeYear = true, fallback = "" } = options;
  const date = toValidDate(value);
  if (!date) return fallback;
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  return includeYear ? `${date.getFullYear()}-${month}-${day}` : `${month}-${day}`;
}

export function formatTimeOnly(
  value: number | Date | null | undefined,
  options: { includeSeconds?: boolean; fallback?: string } = {},
): string {
  const { includeSeconds = true, fallback = "-" } = options;
  const date = toValidDate(value);
  if (!date) return fallback;
  const hour = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  const second = pad2(date.getSeconds());
  return includeSeconds ? `${hour}:${minute}:${second}` : `${hour}:${minute}`;
}
