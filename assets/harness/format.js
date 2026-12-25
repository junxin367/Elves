// 统一数值、Token 与时间格式化工具（无业务依赖，供工作区全部层复用）。
// 用户要求全部 Token 与时间展示均通过同一工具格式化：
// - Token 简写统一为 k / M / B（至多 1 位小数去尾零，边界自动进位，如 999、12.4k、1M、1.2B）；
// - 耗时默认使用紧凑英文 d/h/m/s/ms，并支持通过 locale="zh" 切换中文单位 天/小时/分/秒/毫秒
//   （精确模式 <1s 显示毫秒、<60s 至多 2 位小数秒、>=60s 进位日/时/分/秒；整秒模式日/时/分/秒）；
// - 绝对日期时间统一为 24 小时制补零的 YYYY-MM-DD HH:mm:ss（无秒场景为 YYYY-MM-DD HH:mm）。
// 与独立代理管理器 apps/elves-management/src/lib/format.ts 保持同口径。

/** @typedef {"en" | "zh"} DurationLocale */
/** @typedef {{ day: string, hour: string, minute: string, second: string, millisecond: string }} DurationUnits */
/** @typedef {{ fallback?: string }} FormatTokenOptions */
/** @typedef {{ units?: readonly string[], kiloDecimals?: number | null }} FormatByteSizeOptions */
/** @typedef {{ minSeconds?: number, locale?: DurationLocale, fallback?: string | null }} FormatDurationOptions */
/** @typedef {{ precision?: "auto" | "seconds", minSeconds?: number, locale?: DurationLocale, fallback?: string | null }} FormatDurationMsOptions */
/** @typedef {{ fullWindow?: string }} FormatQuotaResetOptions */
/** @typedef {{ includeSeconds?: boolean, includeYear?: boolean, timeZone?: string, includeTimeZoneName?: boolean, fallback?: string }} FormatDateTimeOptions */
/** @typedef {{ includeYear?: boolean, timeZone?: string, fallback?: string }} FormatDateOptions */
/** @typedef {{ includeSeconds?: boolean, timeZone?: string, fallback?: string }} FormatTimeOnlyOptions */
/** @typedef {{ year: string, month: string, day: string, hour: string, minute: string, second: string, timeZoneName: string }} DateTimeParts */
/** @typedef {{ fullDate: string, shortDate: string, time: string, full: string, iso: string }} ResponsiveDateTimeParts */
/** @typedef {{ text: string, title: string, iso: string }} MessageTimestamp */

const MAX_TIMESTAMP_MS = 8640000000000000;
const MS_PER_DAY = 86_400_000;
const ZH_WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
// 用户要求统一耗时工具支持显式指定英文（默认）或中文单位；两端与代理管理器保持一致。
/** @type {{ en: DurationUnits, zh: DurationUnits }} */
const DURATION_UNITS = {
  en: { day: "d", hour: "h", minute: "m", second: "s", millisecond: "ms" },
  zh: { day: "天", hour: "小时", minute: "分", second: "秒", millisecond: "毫秒" },
};

/**
 * @param {DurationLocale | string | undefined} locale
 * @returns {DurationUnits}
 */
function resolveDurationUnits(locale) {
  return locale === "zh" ? DURATION_UNITS.zh : DURATION_UNITS.en;
}

/**
 * @param {number | string} value
 * @returns {string}
 */
export function pad2(value) {
  return String(value).padStart(2, "0");
}

/**
 * 将媒体秒数格式化为 `m:ss`（无效值或非正数按 `0:00` 展示）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatMediaTime(value) {
  const seconds = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return `${Math.floor(seconds / 60)}:${pad2(seconds % 60)}`;
}

/**
 * 判断值是否为普通键值对象（字面量对象或无原型对象，拒绝 Date/Map/Set 等类实例；用户拍板 R26-Q4 统一采用此口径）。
 *
 * @param {unknown} value
 * @returns {value is { [key: string]: unknown }}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
export function finiteTime(value) {
  return Number.isFinite(value) && Number(value) >= 0;
}

/**
 * 用户要求全站耗时统一为紧凑英文 d/h/m/s，子智能体与后台任务执行时间复用 formatDurationMs 整秒模式。
 *
 * @param {unknown} ms
 * @returns {string}
 */
export function duration(ms) {
  return String(formatDurationMs(Math.max(0, Number(ms) || 0), { precision: "seconds", fallback: "0s" }) ?? "0s");
}

/**
 * 判断值是否为非负有限安全数字（0 <= value <= Number.MAX_SAFE_INTEGER）。
 *
 * @param {unknown} value
 * @returns {value is number}
 */
export function isValidNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

// 用户要求 MCP 与 Skills 分组里的 WSL 企鹅图标与 Open in 的原生 WSL 图标统一；
// 仅接受后端返回的安全 PNG data URL（与 open-in.js 口径一致），缺失或非法时回退内置矢量图标。
/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function nativePngIconData(value) {
  return typeof value === "string" && value.length <= 200000 && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

// 用户指定登录账号邮箱默认脱敏规则：@ 前仅保留前 3 个 Unicode 字符并固定追加 3 个 *，域名保持完整；
// 供额度弹窗与实例设置页共用，缺失 @ 时返回去首尾空白后的原串，非字符串返回空串。
/**
 * @param {unknown} account
 * @returns {string}
 */
export function maskAccountEmail(account) {
  const email = typeof account === "string" ? account.trim() : "";
  const at = email.lastIndexOf("@");
  return at < 0 ? email : `${[...email.slice(0, at)].slice(0, 3).join("")}***${email.slice(at)}`;
}

/**
 * 统计目标字符在字符串中出现的次数。
 *
 * @param {string} text
 * @param {string} target
 * @returns {number}
 */
export function countChar(text, target) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count++;
  }
  return count;
}

/**
 * 对 HTML 文本与属性值中的 5 个特殊字符（& < > " '）执行实体转义；空值（null/undefined）归一化为空串。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * 按 32768 字节分块将 Uint8Array 编码为 Base64 字符串，避免大数组展开触发调用栈溢出。
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeBase64Bytes(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/**
 * @param {unknown} value
 * @returns {Date | null}
 */
function toValidDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMESTAMP_MS) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * @param {Date} left
 * @param {Date} right
 * @returns {boolean}
 */
function sameLocalDay(left, right) {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();
}

// 按本地日历日计算 left 相对 right 的整天差值（使用 Date.UTC 消除夏令时 23/25 小时偏差）。
/**
 * @param {Date} left
 * @param {Date} right
 * @returns {number}
 */
function localCalendarDayDiff(left, right) {
  return (Date.UTC(left.getFullYear(), left.getMonth(), left.getDate()) - Date.UTC(right.getFullYear(), right.getMonth(), right.getDate())) / MS_PER_DAY;
}

// 用户要求 Token 简写统一支持到 B 单位，使用 k / M / B 且至多保留 1 位小数去尾零；
// 在 999.5 / 999,950 / 999,950,000 进位边界自动升档，避免出现 1000k 或 1000M。
/**
 * @param {unknown} value
 * @param {FormatTokenOptions} [options]
 * @returns {string}
 */
export function formatTokenCount(value, { fallback = "—" } = {}) {
  if (!isValidNonNegativeNumber(value)) return fallback;
  if (value >= 999_950_000) return `${Number((value / 1e9).toFixed(1))}B`;
  if (value >= 999_950) return `${Number((value / 1e6).toFixed(1))}M`;
  if (value >= 999.5) return `${Number((value / 1e3).toFixed(1))}k`;
  return String(Math.round(value));
}

// 精确千分位 Token 整数：供无障碍读屏（aria-label）与悬停 tooltip 按需保留完整精确值。
/**
 * @param {unknown} value
 * @param {FormatTokenOptions} [options]
 * @returns {string}
 */
export function formatExactTokenCount(value, { fallback = "—" } = {}) {
  if (!isValidNonNegativeNumber(value)) return fallback;
  return Math.round(value).toLocaleString("zh-CN");
}

// 统一按 1024 进制格式化字节数（非有限数或 <= 0 统一回退为 `0 <units[0]>`，字节档四舍五入取整）。
// 默认使用 IEC 单位 ["B", "KiB", "MiB"] 且千字节档 <10 保留 1 位小数 / >=10 取整 0 位小数；
// 可通过 units（如 ["B", "KB", "MB"] 或两档 ["B", "KiB"]）与 kiloDecimals（如固定 1 位小数）精确表达调用方文案约定。
/**
 * @param {unknown} bytes
 * @param {FormatByteSizeOptions} [options]
 * @returns {string}
 */
export function formatByteSize(bytes, { units = ["B", "KiB", "MiB"], kiloDecimals = null } = {}) {
  const byteUnit = units[0] || "B";
  const kiloUnit = units[1];
  const megaUnit = units[2];
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return `0 ${byteUnit}`;
  if (!kiloUnit || value < 1024) return `${Math.round(value)} ${byteUnit}`;
  if (!megaUnit || value < 1024 * 1024) {
    const digits = typeof kiloDecimals === "number" ? kiloDecimals : value < 10 * 1024 ? 1 : 0;
    return `${(value / 1024).toFixed(digits)} ${kiloUnit}`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} ${megaUnit}`;
}

// 用户要求整秒耗时默认使用紧凑英文 d/h/m/s（如 0s、1s、1m32s、1h37m56s、1d1h1m1s），
// 并支持通过 locale="zh" 输出中文格式（如 0秒、1秒、3分35秒、1小时37分56秒、1天1小时1分1秒）。
// minSeconds 用于需要展示下限的场景（如会话活动耗时按规范至少显示 1秒）。
/**
 * @param {unknown} seconds
 * @param {FormatDurationOptions} [options]
 * @returns {string | null}
 */
export function formatDuration(seconds, { minSeconds = 0, locale = "en", fallback = null } = {}) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return fallback;
  const units = resolveDurationUnits(locale);
  let remaining = Math.max(minSeconds, Math.floor(seconds));
  const days = Math.floor(remaining / 86400);
  remaining %= 86400;
  const hours = Math.floor(remaining / 3600);
  remaining %= 3600;
  const minutes = Math.floor(remaining / 60);
  remaining %= 60;
  const parts = [];
  if (days) parts.push(`${days}${units.day}`);
  if (hours || days) parts.push(`${hours}${units.hour}`);
  if (minutes || hours || days) parts.push(`${minutes}${units.minute}`);
  if (remaining || !parts.length) parts.push(`${remaining}${units.second}`);
  return parts.join("");
}

// 用户要求毫秒耗时默认走紧凑英文 d/h/m/s/ms，同时支持通过 locale="zh" 显式指定中文单位：
// - precision="auto"（默认）：<1s 显示毫秒（含 0ms / 0毫秒），<60s 显示至多 2 位小数去尾零秒，>=60s 进位为日/时/分/秒；
// - precision="seconds"：直接按整秒输出日/时/分/秒（支持 minSeconds 下限）。
/**
 * @param {unknown} milliseconds
 * @param {FormatDurationMsOptions} [options]
 * @returns {string | null}
 */
export function formatDurationMs(milliseconds, { precision = "auto", minSeconds = 0, locale = "en", fallback = "" } = {}) {
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0) return fallback;
  if (precision === "seconds") return formatDuration(milliseconds / 1000, { minSeconds, locale, fallback });
  const units = resolveDurationUnits(locale);
  const roundedMs = Math.round(milliseconds);
  if (roundedMs < 1000) return `${roundedMs}${units.millisecond}`;
  if (milliseconds < 60_000) {
    const roundedSeconds = Math.round(milliseconds / 10) / 100;
    return roundedSeconds < 60 ? `${roundedSeconds}${units.second}` : formatDuration(60, { minSeconds, locale, fallback });
  }
  return formatDuration(milliseconds / 1000, { minSeconds, locale, fallback });
}

// 额度窗口重置倒计时：保留产品规范对 5h/7d 弹层行内（xd xh / xh xm / xm）及 hover 详情（中文精确到分钟）的专用约定。
// 用户要求去掉“未开始”和“已到重置时间”文案：窗口已到重置时间后保持完整窗口时长不变（由调用方传入 fullWindow，如 5h / 7d、5小时 / 7天）。
/**
 * @param {number | null | undefined} resetAtMs
 * @param {number} [now]
 * @param {FormatQuotaResetOptions} [options]
 * @returns {string}
 */
export function formatQuotaResetCompact(resetAtMs, now = Date.now(), { fullWindow = "" } = {}) {
  if (resetAtMs == null) return "时间未知";
  if (resetAtMs <= now) return fullWindow || "";
  const totalMinutes = Math.max(1, Math.ceil(Math.max(0, resetAtMs - now) / 60000));
  if (totalMinutes >= 1440) {
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    return hours ? `${days}d ${hours}h` : `${days}d`;
  }
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${totalMinutes}m`;
}

/**
 * @param {number | null | undefined} resetAtMs
 * @param {number} [now]
 * @param {FormatQuotaResetOptions} [options]
 * @returns {string}
 */
export function formatQuotaResetDetailed(resetAtMs, now = Date.now(), { fullWindow = "" } = {}) {
  if (resetAtMs == null) return "时间未知";
  if (resetAtMs <= now) return fullWindow || "";
  const totalMinutes = Math.max(1, Math.ceil(Math.max(0, resetAtMs - now) / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days}天`);
  if (days || hours) parts.push(`${hours}小时`);
  parts.push(`${minutes}分钟`);
  return parts.join("");
}

/**
 * @param {Date} date
 * @param {string} [timeZone]
 * @returns {DateTimeParts}
 */
function extractDateTimeParts(date, timeZone = "") {
  if (!timeZone) {
    return {
      year: String(date.getFullYear()),
      month: pad2(date.getMonth() + 1),
      day: pad2(date.getDate()),
      hour: pad2(date.getHours()),
      minute: pad2(date.getMinutes()),
      second: pad2(date.getSeconds()),
      timeZoneName: "",
    };
  }
  // 指定时区时通过 formatToParts + hourCycle="h23" 拼接，保证与本机时区相同的 YYYY-MM-DD HH:mm[:ss] 输出，
  // 并防范部分引擎将午夜 0 点输出为 24 点。
  const formatter = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone,
    timeZoneName: "short",
  });
  const map = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
  const hour = map.hour === "24" ? "00" : pad2(map.hour || "00");
  return {
    year: String(map.year || ""),
    month: pad2(map.month || "01"),
    day: pad2(map.day || "01"),
    hour,
    minute: pad2(map.minute || "00"),
    second: pad2(map.second || "00"),
    timeZoneName: map.timeZoneName || "",
  };
}

// 用户要求绝对日期时间统一为 24 小时制补零的 YYYY-MM-DD HH:mm:ss（无秒场景为 YYYY-MM-DD HH:mm）。
/**
 * @param {number | Date | null | undefined} value
 * @param {FormatDateTimeOptions} [options]
 * @returns {string}
 */
export function formatDateTime(value, { includeSeconds = true, includeYear = true, timeZone = "", includeTimeZoneName = false, fallback = "" } = {}) {
  const date = toValidDate(value);
  if (!date) return fallback;
  const parts = extractDateTimeParts(date, timeZone);
  const datePart = includeYear ? `${parts.year}-${parts.month}-${parts.day}` : `${parts.month}-${parts.day}`;
  const timePart = includeSeconds ? `${parts.hour}:${parts.minute}:${parts.second}` : `${parts.hour}:${parts.minute}`;
  const tzPart = includeTimeZoneName && parts.timeZoneName ? ` ${parts.timeZoneName}` : "";
  return `${datePart} ${timePart}${tzPart}`;
}

/**
 * @param {number | Date | null | undefined} value
 * @param {FormatDateOptions} [options]
 * @returns {string}
 */
export function formatDate(value, { includeYear = true, timeZone = "", fallback = "" } = {}) {
  const date = toValidDate(value);
  if (!date) return fallback;
  const parts = extractDateTimeParts(date, timeZone);
  return includeYear ? `${parts.year}-${parts.month}-${parts.day}` : `${parts.month}-${parts.day}`;
}

/**
 * @param {number | Date | null | undefined} value
 * @param {FormatTimeOnlyOptions} [options]
 * @returns {string}
 */
export function formatTimeOnly(value, { includeSeconds = true, timeZone = "", fallback = "" } = {}) {
  const date = toValidDate(value);
  if (!date) return fallback;
  const parts = extractDateTimeParts(date, timeZone);
  return includeSeconds ? `${parts.hour}:${parts.minute}:${parts.second}` : `${parts.hour}:${parts.minute}`;
}

// 供原生 <input type="datetime-local"> 使用的本地时间值（固定 HTML 标准 YYYY-MM-DDTHH:mm）。
/**
 * @param {number | Date | null | undefined} value
 * @returns {string}
 */
export function formatDateTimeLocalInput(value) {
  const date = toValidDate(value);
  if (!date) return "";
  const parts = extractDateTimeParts(date);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

// 将 Unix 秒或毫秒时间戳归一化为毫秒：兼容标准 Unix 秒（Codex/Claude/新版 AGY 与旧缓存）与毫秒时间戳，
// 防止毫秒被重复乘 1000 锁死在 0s；阈值 1e11（100_000_000_000）与服务端时间戳转换及
// crates/elves-harness/src/codex_service.rs 的 UNIX_SECONDS_LIMIT 同步核对。
/**
 * @template {number | null} [T=null]
 * @param {unknown} value
 * @param {T} [fallback]
 * @returns {number | T}
 */
export function normalizeUnixTimestampMs(value, fallback = /** @type {T} */ (null)) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return value < 100_000_000_000 ? value * 1000 : value;
}

// 解析原生 <input type="datetime-local">（或可被 Date.parse 识别的时间字符串）为毫秒时间戳，非法值返回 0。
/**
 * @param {string | null | undefined} value
 * @returns {number}
 */
export function parseDateTimeLocalInputMs(value) {
  const timestamp = Date.parse(/** @type {string} */ (value));
  return Number.isFinite(timestamp) ? timestamp : 0;
}

// 计算次日指定本地整点时间（默认 09:00:00.000）的毫秒时间戳，供定时发送快捷预设复用。
/**
 * @param {number} [hours]
 * @param {number} [minutes]
 * @returns {number}
 */
export function resolveTomorrowLocalTimeMs(hours = 9, minutes = 0) {
  const next = new Date();
  next.setDate(next.getDate() + 1);
  next.setHours(hours, minutes, 0, 0);
  return next.getTime();
}

// 后台任务详情响应式三档时间分段（>=500px 完整 YYYY-MM-DD HH:mm:ss，384~499px MM-DD HH:mm:ss，更窄 HH:mm:ss）。
/**
 * @param {number | Date | null | undefined} value
 * @returns {ResponsiveDateTimeParts | null}
 */
export function formatResponsiveDateTimeParts(value) {
  const date = toValidDate(value);
  if (!date) return null;
  const parts = extractDateTimeParts(date);
  const shortDay = `${parts.month}-${parts.day}`;
  const clock = `${parts.hour}:${parts.minute}:${parts.second}`;
  return {
    fullDate: `${parts.year}-${shortDay} `,
    shortDate: `${shortDay} `,
    time: clock,
    full: `${parts.year}-${shortDay} ${clock}`,
    iso: date.toISOString(),
  };
}

// 定时发送时间标签：当天显示“今天 HH:mm”，非当天显示“M月D日 HH:mm”，严格 24 小时制。
/**
 * @param {number | Date | null | undefined} value
 * @param {number | Date} [now]
 * @returns {string}
 */
export function formatScheduledTime(value, now = Date.now()) {
  const date = toValidDate(value);
  if (!date) return "未设置时间";
  const current = toValidDate(now) || new Date();
  const clock = formatTimeOnly(date, { includeSeconds: false });
  return sameLocalDay(date, current) ? `今天 ${clock}` : `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

// 用户要求消息气泡旁发送时间按本地日历日分三档输出 24 小时制，且仅限当前本地自然周（周一为每周第一天）内显示星期几：
// - 当天（dayDiff === 0）：HH:mm；
// - 当前本地本周内早于今天的日期（dayDiff < 0 且距今天数 <= 本周已过天数 (current.getDay() + 6) % 7）：星期XHH:mm；
// - 上周及更早（含跨年，例如周一时上周四不显示星期四）或异常未来时间（dayDiff > 0）：M月D日 HH:mm；
// 跨年不追加年份，hover title 统一保留完整 YYYY-MM-DD HH:mm:ss（与产品规范 docs/product-standards/sessions/usage.md#统一-token-与时间格式化 保持同步）。
/**
 * @param {number | Date | null | undefined} value
 * @param {number | Date} [now]
 * @returns {MessageTimestamp | null}
 */
export function formatMessageTimestamp(value, now = Date.now()) {
  const date = toValidDate(value);
  if (!date) return null;
  const current = toValidDate(now) || new Date();
  const clock = formatTimeOnly(date, { includeSeconds: false });
  const dayDiff = localCalendarDayDiff(date, current);
  const daysSinceMonday = (current.getDay() + 6) % 7;
  let text;
  if (dayDiff === 0) {
    text = clock;
  } else if (dayDiff < 0 && dayDiff >= -daysSinceMonday) {
    text = `${ZH_WEEKDAYS[date.getDay()]}${clock}`;
  } else {
    text = `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
  }
  return {
    text,
    title: formatDateTime(date),
    iso: date.toISOString(),
  };
}
