// 跨页面共享业务展示字典与纯格式化工具（零 DOM、零会话业务依赖，供工作区各层复用）。
// 维护准入原则：仅收口跨 2 个及以上页面/入口共用的业务展示文案与枚举格式化，不放单页私有文案或 UI 控件。
//
// 用户要求（UI-004）：
// - 模型推理强度字段统一称“思考深度”（含可见名称、无障碍名称、悬停提示与产品规范，不混用“推理等级”“思路深度”）；
// - 已知普通思考深度统一显示中文（无 / 最低 / 轻度 / 中 / 高 / 极高），Max 与 Ultra 保持英文；
// - 展示文案与底层请求协议值（none / minimal / low / medium / high / xhigh / max / ultra）严格解耦，
//   各入口原有可选能力差异（如会话输入区过滤 minimal、提示词优化与定时任务沿用目录、实例 Ultra 开关防御）
//   由调用方通过参数显式控制，不在本模块私自扩大或收窄模型能力。

/** @typedef {"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"} ReasoningEffort */
/** @typedef {{ [key: string]: string | undefined }} ReasoningEffortLabelMap */
/** @typedef {{ reasoningEffort?: string, effort?: string, value?: string }} ReasoningEffortCandidate */
/** @typedef {{ value: string, label: string }} ReasoningEffortOption */
/** @typedef {{ emptyLabel?: string, labels?: ReasoningEffortLabelMap }} FormatReasoningEffortOptions */
/**
 * @typedef {Object} BuildReasoningEffortOptions
 * @property {readonly unknown[] | Set<unknown> | null} [exclude]
 * @property {boolean} [allowUltra]
 * @property {ReasoningEffortOption | null} [emptyOption]
 * @property {ReasoningEffortLabelMap} [labels]
 */

export const REASONING_EFFORT_FIELD_LABEL = "思考深度";

/** @type {readonly ReasoningEffort[]} */
export const REASONING_EFFORT_ORDER = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra"
]);

/** @type {{ readonly [K in ReasoningEffort]: string }} */
export const effortLabels = Object.freeze({
  none: "无",
  minimal: "最低",
  low: "轻度",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "Max",
  ultra: "Ultra"
});

/**
 * @param {string} key
 * @returns {key is ReasoningEffort}
 */
function isKnownReasoningEffort(key) {
  return Object.hasOwn(effortLabels, key);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeReasoningEffortValue(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

// 规范化思考深度协议值：已知 8 档统一转为小写，未知非空扩展值去首尾空白后原样保留。
/**
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalizeReasoningEffortValue(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  const lower = raw.toLowerCase();
  return isKnownReasoningEffort(lower) ? lower : raw;
}

/**
 * @param {unknown} value
 * @param {FormatReasoningEffortOptions} [options]
 * @returns {string}
 */
export function formatReasoningEffortLabel(value, options) {
  const { emptyLabel = "", labels = effortLabels } = options && typeof options === "object" ? options : {};
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return emptyLabel;
  const key = raw.toLowerCase();
  const mapped = labels && Object.hasOwn(labels, key) ? labels[key] : undefined;
  if (typeof mapped === "string" && mapped) {
    return mapped;
  }
  return raw;
}

/**
 * @param {readonly (string | ReasoningEffortCandidate)[] | null | undefined} supported
 * @param {BuildReasoningEffortOptions} [options]
 * @returns {ReasoningEffortOption[]}
 */
export function buildReasoningEffortOptions(supported, options) {
  const {
    exclude = [],
    allowUltra = true,
    emptyOption = null,
    labels = effortLabels
  } = options && typeof options === "object" ? options : {};

  /** @type {Set<string>} */
  const excluded = new Set();
  if (exclude && typeof exclude !== "string" && typeof exclude[Symbol.iterator] === "function") {
    for (const item of exclude) {
      const normalized = normalizeReasoningEffortValue(item);
      if (normalized) excluded.add(normalized);
    }
  }
  if (allowUltra === false) excluded.add("ultra");

  const rawItems = Array.isArray(supported) ? supported : [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Array<{ rank: number, option: ReasoningEffortOption }>} */
  const known = [];
  /** @type {ReasoningEffortOption[]} */
  const unknown = [];
  for (const item of rawItems) {
    let rawValue = "";
    if (typeof item === "string") {
      rawValue = item;
    } else if (item && typeof item === "object") {
      for (const candidate of [item.reasoningEffort, item.effort, item.value]) {
        if (typeof candidate === "string" && candidate.trim()) {
          rawValue = candidate;
          break;
        }
      }
    }
    const value = rawValue.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    const isKnown = isKnownReasoningEffort(key);
    const normalizedValue = isKnown ? key : value;
    /** @type {ReasoningEffortOption} */
    const option = {
      value: normalizedValue,
      label: formatReasoningEffortLabel(normalizedValue, { labels })
    };
    const rank = isKnown ? REASONING_EFFORT_ORDER.indexOf(key) : -1;
    if (rank >= 0) known.push({ rank, option });
    else unknown.push(option);
  }

  known.sort((a, b) => a.rank - b.rank);
  const result = [...known.map(item => item.option), ...unknown];
  if (!result.length && emptyOption && typeof emptyOption === "object") return [{ ...emptyOption }];
  return result;
}
