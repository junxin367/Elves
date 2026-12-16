// 思考深度能力表与 Gemini 4 模型规则（UI-004 统一使用中文术语「思考深度」）。
// 零 DOM、零 React 依赖，基础标签与顺序直接复用 assets/harness/display-labels.js 真源，
// 与 conversationModel.ts 及后端 crates/elves-core/src/protocol_proxy.rs 保持同源。

import {
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_ORDER,
  effortLabels,
  formatReasoningEffortLabel as formatHarnessReasoningEffortLabel,
} from "../../../../../../assets/harness/display-labels.js";

// 用户要求（UI-004）：统一使用中文术语「思考深度」及标准中文标签，绝不使用已废止旧称。
export { REASONING_EFFORT_FIELD_LABEL, REASONING_EFFORT_ORDER };

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export type ReasoningEffortInput = string | { reasoningEffort?: string; effort?: string; value?: string };

export interface ReasoningEffortOption {
  readonly value: string;
  readonly label: string;
}

export const REASONING_EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = effortLabels;

function isKnownReasoningEffort(value: string): value is ReasoningEffort {
  return Object.prototype.hasOwnProperty.call(REASONING_EFFORT_LABELS, value);
}

export function formatReasoningEffortLabel(value: unknown, emptyLabel = ""): string {
  return formatHarnessReasoningEffortLabel(value, { emptyLabel });
}

function normalizedModelSlug(modelId: string): string {
  const lower = String(modelId || "")
    .trim()
    .toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? lower;
}

function parseVersionFromTarget(target: string, family: string): [number, number] | null {
  let offset = 0;
  while (offset < target.length) {
    const idx = target.indexOf(family, offset);
    if (idx < 0) return null;
    const rest = target.slice(idx + family.length).replace(/^[-._\s]+/, "");
    const parts = rest.split(/[-._\s/]+/).filter(Boolean);
    const majorToken = parts[0];
    if (majorToken && /^\d+$/.test(majorToken)) {
      const major = Number.parseInt(majorToken, 10);
      const minorToken = parts[1];
      const minor = minorToken && minorToken.length <= 2 && /^\d+$/.test(minorToken) ? Number.parseInt(minorToken, 10) : 0;
      return [major, minor];
    }
    offset = idx + family.length;
  }
  return null;
}

function parseModelFamilyVersion(modelLower: string, family: string): [number, number] | null {
  // 优先解析去除供应商前缀（如 gemini/、google/、models/）后的真实模型 slug，避免前缀命中导致版本号漏判。
  const slug = normalizedModelSlug(modelLower);
  return parseVersionFromTarget(slug, family) ?? parseVersionFromTarget(modelLower, family);
}

function versionAtLeast(version: [number, number], baseline: [number, number]): boolean {
  return version[0] > baseline[0] || (version[0] === baseline[0] && version[1] >= baseline[1]);
}

function hasModelToken(modelLower: string, token: string): boolean {
  const parts = modelLower.split(/[^a-z0-9]+/).filter(Boolean);
  return parts.includes(token);
}

function parseClaudeFamilyVersion(modelLower: string): { family: string; version: [number, number] } | null {
  const families = ["opus", "sonnet", "haiku", "fable"] as const;
  for (const family of families) {
    const version = parseModelFamilyVersion(modelLower, family);
    if (version) return { family, version };
  }
  const slug = normalizedModelSlug(modelLower);
  const parts = slug.split(/[-._\s]+/).filter(Boolean);
  const claudeIndex = parts.indexOf("claude");
  if (claudeIndex < 0) return null;
  const majorToken = parts[claudeIndex + 1];
  if (!majorToken || !/^\d+$/.test(majorToken)) return null;
  const major = Number.parseInt(majorToken, 10);
  let cursor = claudeIndex + 2;
  let minor = 0;
  const maybeMinor = parts[cursor];
  if (maybeMinor && maybeMinor.length <= 2 && /^\d+$/.test(maybeMinor)) {
    minor = Number.parseInt(maybeMinor, 10);
    cursor += 1;
  }
  const familyCandidate = parts[cursor];
  if (!familyCandidate || !families.includes(familyCandidate as (typeof families)[number])) return null;
  return { family: familyCandidate, version: [major, minor] };
}

function extractRawEffortValue(item: ReasoningEffortInput): string {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object") {
    for (const candidate of [item.reasoningEffort, item.effort, item.value]) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }
  return "";
}

function normalizeEffortList(rawItems: readonly ReasoningEffortInput[]): string[] {
  const seen = new Set<string>();
  const known: Array<{ rank: number; value: string }> = [];
  const unknown: string[] = [];

  for (const item of rawItems) {
    const raw = extractRawEffortValue(item);
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (isKnownReasoningEffort(lower)) {
      known.push({ rank: REASONING_EFFORT_ORDER.indexOf(lower), value: lower });
    } else {
      unknown.push(raw);
    }
  }

  known.sort((a, b) => a.rank - b.rank);
  return [...known.map(item => item.value), ...unknown];
}

/** 判定模型是否属于 Gemini 4 系列。 */
export function isGemini4Model(modelId: string): boolean {
  const lower = String(modelId || "")
    .trim()
    .toLowerCase();
  const version = parseModelFamilyVersion(lower, "gemini");
  return version !== null && versionAtLeast(version, [4, 0]);
}

/** 严格按产品能力表判定是否为支持 xhigh 的 Gemini 4 Neon / Hydrogen（Carbon / Argon 等不得误开 xhigh）。 */
export function isGemini4XhighModel(modelId: string): boolean {
  const lower = String(modelId || "")
    .trim()
    .toLowerCase();
  if (!isGemini4Model(lower)) return false;
  return hasModelToken(lower, "neon") || hasModelToken(lower, "hydrogen");
}

function inferModelReasoningEfforts(modelId: string): string[] {
  const lower = String(modelId || "")
    .trim()
    .toLowerCase();
  const slug = normalizedModelSlug(lower);

  if (lower.includes("claude")) {
    const parsed = parseClaudeFamilyVersion(lower);
    if (!parsed) return ["low", "medium", "high"];
    if (versionAtLeast(parsed.version, [5, 0])) return ["low", "medium", "high", "xhigh", "max"];
    if (parsed.family === "opus") {
      if (versionAtLeast(parsed.version, [4, 7])) return ["low", "medium", "high", "xhigh", "max"];
      if (versionAtLeast(parsed.version, [4, 6])) return ["low", "medium", "high", "max"];
    }
    if (parsed.family === "sonnet" && versionAtLeast(parsed.version, [4, 6])) {
      return ["low", "medium", "high", "max"];
    }
    return ["low", "medium", "high"];
  }

  if (slug === "swe" || slug.startsWith("swe-")) {
    if (slug === "swe") return ["medium", "high", "max"];
    const sweVer = parseModelFamilyVersion(slug, "swe");
    if (sweVer && sweVer[0] >= 2) return ["medium", "high", "max"];
    if (sweVer && sweVer[0] === 1 && sweVer[1] === 7) return ["medium", "max"];
  }

  if (lower.includes("gpt-") || slug.startsWith("gpt-")) {
    const gptVer = parseModelFamilyVersion(slug, "gpt");
    if (gptVer && versionAtLeast(gptVer, [5, 6])) {
      if (hasModelToken(slug, "sol")) {
        return ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
      }
      return ["minimal", "low", "medium", "high", "xhigh", "max"];
    }
    return ["minimal", "low", "medium", "high", "xhigh"];
  }

  if (/^o\d/.test(slug)) {
    return ["minimal", "low", "medium", "high", "xhigh"];
  }

  if (lower.includes("deepseek") || lower.includes("glm") || lower.includes("zhipu") || lower.includes("z.ai")) {
    return ["high", "max"];
  }

  if (lower.includes("grok") || lower.includes("xai")) {
    return ["low", "medium", "high"];
  }

  const geminiVer = parseModelFamilyVersion(lower, "gemini");
  if (geminiVer && versionAtLeast(geminiVer, [3, 0])) {
    // 用户特定要求：Gemini 4 Neon/Hydrogen 开放 low/medium/high/xhigh；
    // Carbon/Argon 及未确认型号最高为 high；Gemini 4 全系不展示 minimal。
    if (versionAtLeast(geminiVer, [4, 0])) {
      return isGemini4XhighModel(lower) ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
    }
    if (hasModelToken(lower, "pro")) {
      return versionAtLeast(geminiVer, [3, 1]) ? ["low", "medium", "high"] : ["low", "high"];
    }
    return ["minimal", "low", "medium", "high"];
  }

  if (slug.startsWith("step-") || lower.includes("stepfun")) {
    return ["low", "high"];
  }

  return ["low", "medium", "high"];
}

/**
 * 解析目标模型支持的思考深度档位列表（与 crates/elves-core/src/protocol_proxy.rs 同源）：
 * - Gemini 4 Neon / Hydrogen：["low", "medium", "high", "xhigh"]，保留 xhigh 且不暴露 minimal；
 * - Gemini 4 Carbon / Argon 及未确认型号：["low", "medium", "high"]，超上限的 xhigh 截断至 high 且不暴露 minimal；
 * - 其他模型若传入显式目录则按标准顺序规整，缺省时按模型家族能力表推导。
 */
export function resolveSupportedReasoningEfforts(modelId: string, explicitEfforts?: readonly ReasoningEffortInput[] | null): string[] {
  const hasExplicit = Array.isArray(explicitEfforts) && explicitEfforts.length > 0;

  if (isGemini4Model(modelId)) {
    const supportsXhigh = isGemini4XhighModel(modelId);
    const allowed: readonly ReasoningEffort[] = supportsXhigh ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
    if (!hasExplicit) {
      return [...allowed];
    }
    const allowedSet = new Set<string>(allowed);
    const mapped: string[] = [];
    for (const item of explicitEfforts) {
      const lower = extractRawEffortValue(item).toLowerCase();
      if (!lower || lower === "minimal" || lower === "none") continue;
      if (!supportsXhigh && (lower === "xhigh" || lower === "max" || lower === "ultra")) {
        mapped.push("high");
        continue;
      }
      if (supportsXhigh && (lower === "max" || lower === "ultra")) {
        mapped.push("xhigh");
        continue;
      }
      if (allowedSet.has(lower)) {
        mapped.push(lower);
      }
    }
    const normalized = normalizeEffortList(mapped);
    return normalized.length > 0 ? normalized : [...allowed];
  }

  if (hasExplicit) {
    const normalized = normalizeEffortList(explicitEfforts);
    if (normalized.length > 0) return normalized;
  }

  return inferModelReasoningEfforts(modelId);
}

/** 将请求思考深度钳位到目标模型支持档位（对齐 gateway/ir.rs clamp_reasoning_effort_for_model）。 */
export function clampReasoningEffort(modelId: string, effort: string, explicitEfforts?: readonly ReasoningEffortInput[] | null): string {
  const normalized = String(effort || "")
    .trim()
    .toLowerCase();
  if (!normalized || normalized === "none" || normalized === "off" || normalized === "disabled") {
    return normalized;
  }
  const supported = resolveSupportedReasoningEfforts(modelId, explicitEfforts);
  if (supported.length === 0) return normalized;
  if (supported.includes(normalized)) return normalized;

  const lowerModel = String(modelId || "").toLowerCase();
  const candidateTarget = (lowerModel.includes("deepseek") || lowerModel.includes("glm")) && normalized === "xhigh" ? "max" : normalized;
  if (supported.includes(candidateTarget)) return candidateTarget;

  const reqRank = REASONING_EFFORT_ORDER.indexOf(candidateTarget as ReasoningEffort);
  const effectiveRank = reqRank >= 0 ? reqRank : REASONING_EFFORT_ORDER.indexOf("high");
  for (let rank = effectiveRank; rank >= 0; rank -= 1) {
    const level = REASONING_EFFORT_ORDER[rank];
    if (level && supported.includes(level)) return level;
  }
  return supported[0] ?? normalized;
}

export function buildReasoningEffortOptions(modelId: string, explicitEfforts?: readonly ReasoningEffortInput[] | null): ReasoningEffortOption[] {
  return resolveSupportedReasoningEfforts(modelId, explicitEfforts).map(value => ({
    value,
    label: formatReasoningEffortLabel(value),
  }));
}
