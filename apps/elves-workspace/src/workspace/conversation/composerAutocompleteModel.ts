// `/` 斜杠命令/Skill 与 `@` 工作区文件补全、Esc 防复弹抑制、定时发送预设、提示词优化与额度窗口模型。
// 零 DOM、零 React 依赖，可由 Node 单测直接导入。

import type { ConversationBackend } from "./conversationCoreModel";

/* ---------- 1. `/` 与 `@` 触发查询及 Esc 抑制（对齐 composer-rules.js & session-menu-controller.js） ---------- */

const SLASH_QUERY_BODY_SOURCE = "\\/(?:([\\p{L}\\p{N}\\p{M}.:_\\\\+-]+(?: [\\p{L}\\p{N}\\p{M}.:_\\\\+-]+)* ?))?$";
const SLASH_QUERY_PATTERN_BOUNDARY = new RegExp(`(?:^|\\s)${SLASH_QUERY_BODY_SOURCE}`, "u");
const SLASH_QUERY_PATTERN_MID = new RegExp(`\\s${SLASH_QUERY_BODY_SOURCE}`, "u");
const SLASH_QUERY_MAX_LENGTH = 80;
const SLASH_QUERY_MAX_WORDS = 8;

const AT_QUERY_MAX_LENGTH = 160;
const AT_TRIGGER_DELIMITERS = new Set([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
const AT_UNQUOTED_STOP_RE = /[\s\u00A0@"'`<>，。、；：！？（）【】《》「」『』“”‘’,;!?]/;

export interface ActiveTriggerQuery {
  readonly trigger: "/" | "@";
  readonly query: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly quoted?: boolean;
  readonly hasTrailingSpace?: boolean;
}

export interface EscapedMenuSuppressionEntry {
  readonly reason: "escaped";
  readonly start: number;
  readonly queryRaw: string;
  readonly rawLen: number;
  readonly tailLen: number;
  readonly scope: string;
}

export interface MenuSuppressionState {
  readonly scope: string;
  readonly escaped: EscapedMenuSuppressionEntry | null;
}

export interface SlashAutocompleteItem {
  readonly id: string;
  readonly kind: "skill" | "command";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly path?: string;
  readonly backend?: ConversationBackend | "";
  readonly aliases?: readonly string[];
  readonly disabled?: boolean;
  readonly disabledReason?: string;
}

export interface WorkspaceFileCandidate {
  readonly path: string;
  readonly isDir?: boolean;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly modified?: boolean;
  /** Git 变更单字母状态码（M / A / ? / U / R / D），缺省且 modified=true 时回退显示 M */
  readonly changeStatus?: string;
}

function normalizeSlashSpaces(text: string): string {
  return text.replace(/\u00A0/g, " ");
}

/** 读取光标处的 `/` 补全查询（支持行首及已有文字/空白之后原位触发 `/`）。 */
export function readSlashQuery(text: string, selectionStart: number, selectionEnd = selectionStart, minStart = 0): ActiveTriggerQuery | null {
  if (selectionStart !== selectionEnd) return null;
  const cursor = Math.min(text.length, Math.max(0, Math.floor(selectionStart)));
  const boundary = Math.min(cursor, Math.max(0, Math.floor(minStart)));
  const scanStart = Math.max(boundary, cursor - SLASH_QUERY_MAX_LENGTH - 2);
  const slice = normalizeSlashSpaces(text.slice(scanStart, cursor));
  const pattern = scanStart === boundary ? SLASH_QUERY_PATTERN_BOUNDARY : SLASH_QUERY_PATTERN_MID;
  const match = pattern.exec(slice);
  if (!match) return null;
  const raw = match[1] ?? "";
  if (raw.length > SLASH_QUERY_MAX_LENGTH) return null;
  const trimmed = raw.trim();
  const words = trimmed ? trimmed.split(" ") : [];
  if (words.length > SLASH_QUERY_MAX_WORDS) return null;
  return {
    trigger: "/",
    query: trimmed.toLowerCase(),
    raw,
    hasTrailingSpace: raw.length > 0 && raw.endsWith(" "),
    start: cursor - raw.length - 1,
    end: cursor,
  };
}

function isAtBoundaryAt(text: string, index: number, boundary: number): boolean {
  if (index === boundary || index === 0) return true;
  if (index < 0 || index > text.length) return false;
  const prev = text[index - 1] ?? "";
  return /\s/.test(prev) || AT_TRIGGER_DELIMITERS.has(prev);
}

/** 读取光标处的 `@` 工作区文件/目录补全查询（支持普通 `@query` 与含空格 `@"query` 并严防邮箱误触）。 */
export function readAtQuery(text: string, selectionStart: number, selectionEnd = selectionStart, minStart = 0): ActiveTriggerQuery | null {
  if (selectionStart !== selectionEnd) return null;
  const cursor = Math.min(text.length, Math.max(0, Math.floor(selectionStart)));
  const boundary = Math.min(cursor, Math.max(0, Math.floor(minStart)));
  const scanStart = Math.max(boundary, cursor - AT_QUERY_MAX_LENGTH - 3);
  const lineStart = Math.max(scanStart, text.lastIndexOf("\n", cursor - 1) + 1);

  for (let i = cursor - 1; i >= lineStart; i -= 1) {
    if (text[i] === "@" && i + 1 < cursor && text[i + 1] === '"') {
      if (!isAtBoundaryAt(text, i, boundary)) break;
      const inner = text.slice(i + 2, cursor);
      if (inner.length > AT_QUERY_MAX_LENGTH) break;
      let hasUnescapedQuote = false;
      let unescaped = "";
      for (let k = 0; k < inner.length; k += 1) {
        if (inner[k] === "\\" && k + 1 < inner.length && (inner[k + 1] === '"' || inner[k + 1] === "\\")) {
          unescaped += inner[k + 1];
          k += 1;
          continue;
        }
        if (inner[k] === '"') {
          hasUnescapedQuote = true;
          break;
        }
        unescaped += inner[k];
      }
      if (!hasUnescapedQuote) {
        return { trigger: "@", query: unescaped, raw: text.slice(i + 1, cursor), quoted: true, start: i, end: cursor };
      }
      break;
    }
  }

  let pos = cursor - 1;
  while (pos >= lineStart) {
    const ch = text[pos] ?? "";
    if (ch === "@") {
      if (!isAtBoundaryAt(text, pos, boundary)) return null;
      const raw = text.slice(pos + 1, cursor);
      if (raw.length > AT_QUERY_MAX_LENGTH) return null;
      return { trigger: "@", query: raw, raw, quoted: false, start: pos, end: cursor };
    }
    if (AT_UNQUOTED_STOP_RE.test(ch)) return null;
    pos -= 1;
  }
  return null;
}

/** 构造 Esc 关闭补全菜单后的防复弹抑制记录（精确对齐 session-menu-controller.js::buildEscapedMenuSuppressionEntry）。 */
export function buildEscapedMenuSuppressionEntry(
  activeQuery: Pick<ActiveTriggerQuery, "start" | "raw" | "query"> | null | undefined,
  promptText: string,
  scope = "",
): EscapedMenuSuppressionEntry | null {
  if (!activeQuery) return null;
  const queryRaw = String(activeQuery.raw ?? activeQuery.query ?? "");
  const rawLen = 1 + queryRaw.length;
  const textLen = String(promptText ?? "").length;
  return {
    reason: "escaped",
    start: activeQuery.start,
    queryRaw,
    rawLen,
    tailLen: Math.max(0, textLen - (activeQuery.start + rawLen)),
    scope,
  };
}

/** 评估 Esc 防复弹抑制状态：原文仍在且光标处于同一触发起点时保持抑制；退格破坏原前缀或作用域变更时解除。 */
export function evaluateEscapedMenuSuppression(
  entry: EscapedMenuSuppressionEntry | null | undefined,
  trigger: "/" | "@",
  query: ActiveTriggerQuery | null,
  promptText: string,
  scope = "",
): { readonly nextEntry: EscapedMenuSuppressionEntry | null; readonly blocked: boolean } {
  if (!entry) return { nextEntry: null, blocked: false };
  if (entry.scope !== scope) return { nextEntry: null, blocked: false };

  const normalizedText = trigger === "/" ? normalizeSlashSpaces(promptText) : promptText;
  const expectedLower = `${trigger}${(trigger === "/" ? normalizeSlashSpaces(entry.queryRaw) : entry.queryRaw).toLowerCase()}`;
  const rawPrefixLen = Number.isInteger(entry.rawLen) && entry.rawLen >= 1 ? entry.rawLen : expectedLower.length;

  const matchesAt = (pos: number): boolean => {
    if (pos < 0 || pos + rawPrefixLen > normalizedText.length) return false;
    return normalizedText.slice(pos, pos + rawPrefixLen).toLowerCase() === expectedLower;
  };

  let activeStart = -1;
  if (matchesAt(entry.start)) {
    activeStart = entry.start;
  } else if (Number.isInteger(entry.tailLen) && entry.tailLen >= 0) {
    const candidate = normalizedText.length - entry.tailLen - rawPrefixLen;
    if (matchesAt(candidate)) activeStart = candidate;
  }

  if (activeStart < 0) return { nextEntry: null, blocked: false };
  const nextTailLen = Math.max(0, normalizedText.length - (activeStart + rawPrefixLen));
  const nextEntry: EscapedMenuSuppressionEntry =
    activeStart === entry.start && nextTailLen === entry.tailLen ? entry : { ...entry, start: activeStart, tailLen: nextTailLen };

  if (!query || query.start !== activeStart) {
    return { nextEntry, blocked: false };
  }
  return { nextEntry, blocked: true };
}

/** 过滤并按相关度排序 `/` 补全候选项（Skill 列表在前，内置命令组固定保留在底部不与 Skill 混排）。 */
export function filterSlashAutocompleteItems(
  items: readonly SlashAutocompleteItem[],
  rawQuery: string,
): {
  readonly skills: SlashAutocompleteItem[];
  readonly commands: SlashAutocompleteItem[];
} {
  const q = normalizeSlashSpaces(rawQuery).trim().toLowerCase();
  const scoreItem = (item: SlashAutocompleteItem): number => {
    if (!q) return 1;
    const names = [item.name, item.displayName ?? "", ...(item.aliases ?? [])].map(v => v.toLowerCase()).filter(Boolean);
    let best = 0;
    for (const name of names) {
      if (name === q) best = Math.max(best, 5000);
      else if (name.startsWith(q)) best = Math.max(best, 4000 - name.length);
      else if (name.includes(q)) best = Math.max(best, 2500 - name.indexOf(q));
    }
    if (best > 0) return best;
    const desc = (item.description ?? "").toLowerCase();
    const idx = desc.indexOf(q);
    return idx >= 0 ? 1000 - Math.min(idx, 500) : 0;
  };

  const rank = (kind: "skill" | "command") =>
    items
      .filter(item => item.kind === kind)
      .map(item => ({ item, score: scoreItem(item) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.item);

  return { skills: rank("skill"), commands: rank("command") };
}

/** 过滤并排序 `@` 工作区文件候选项（优先文件名精确/前缀命中，再回退路径包含）。 */
export function filterFileMentionCandidates(files: readonly WorkspaceFileCandidate[], rawQuery: string, limit = 40): WorkspaceFileCandidate[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return files.slice(0, limit);
  return files
    .map(file => {
      const norm = file.path.toLowerCase();
      const base = norm.split("/").at(-1) ?? norm;
      let score = 0;
      if (base === q) score = 5000;
      else if (base.startsWith(q)) score = 4000 - base.length;
      else if (norm.startsWith(q)) score = 3000 - norm.length;
      else if (base.includes(q)) score = 2000 - base.indexOf(q);
      else if (norm.includes(q)) score = 1000 - norm.indexOf(q);
      return { file, score };
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(entry => entry.file);
}

/** 在文本中原位替换 `[query.start, query.end]` 触发片段（适用于已有文字后插入 `/` 命令或 `@file`）。 */
export function applyInlineTriggerReplacement(
  text: string,
  query: Pick<ActiveTriggerQuery, "start" | "end">,
  replacement: string,
): { readonly nextText: string; readonly nextCaret: number } {
  const start = Math.max(0, Math.min(text.length, query.start));
  const end = Math.max(start, Math.min(text.length, query.end));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const nextText = `${before}${replacement}${after}`;
  return { nextText, nextCaret: before.length + replacement.length };
}

/* ---------- 2. 定时发送预设/校验、提示词优化与 Claude / AGY 5h/7d 额度 ---------- */

export function minScheduledAtMs(now = Date.now()): number {
  return Math.ceil((now + 60_000) / 60_000) * 60_000;
}

export function maxScheduledAtMs(now = Date.now()): number {
  return now + 24 * 60 * 60 * 1000;
}

export function validateScheduledAtMs(targetMs: number | null | undefined, now = Date.now()): { readonly valid: boolean; readonly reason: string } {
  if (typeof targetMs !== "number" || !Number.isFinite(targetMs) || targetMs <= 0) {
    return { valid: false, reason: "请选择有效的定时发送时间" };
  }
  if (targetMs < now + 30_000) {
    return { valid: false, reason: "发送时间需晚于当前时间" };
  }
  if (targetMs > maxScheduledAtMs(now)) {
    return { valid: false, reason: "仅支持设置未来 24 小时内的定时发送时间" };
  }
  return { valid: true, reason: "" };
}

export function buildSchedulePresets(): ReadonlyArray<{ readonly id: string; readonly label: string; readonly resolve: () => number }> {
  const resolveTomorrowNine = () => {
    const base = new Date(Date.now());
    base.setDate(base.getDate() + 1);
    base.setHours(9, 0, 0, 0);
    return base.getTime();
  };
  return [
    { id: "plus-15m", label: "+15 分钟", resolve: () => Math.ceil((Date.now() + 15 * 60_000) / 60_000) * 60_000 },
    { id: "plus-1h", label: "+1 小时", resolve: () => Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000 },
    { id: "plus-3h", label: "+3 小时", resolve: () => Math.ceil((Date.now() + 180 * 60_000) / 60_000) * 60_000 },
    { id: "tomorrow-9", label: "明天 09:00", resolve: resolveTomorrowNine },
  ];
}

export interface ScheduledMessageItem {
  readonly id: string;
  readonly prompt: string;
  readonly scheduledAtMs: number;
  readonly status?: "pending" | "running" | "error" | "unknown";
  readonly canEdit?: boolean;
  readonly editDisabledReason?: string;
  readonly errorMessage?: string;
}

export interface ActiveGoalSnapshot {
  readonly id?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly status: "running" | "paused" | "completed" | "cancelled";
  readonly startedAtMs?: number;
  readonly elapsedSeconds?: number;
  readonly iterationCount?: number;
}

export type PromptOptimizationStyle = "concise" | "structured" | "coding";

export const PROMPT_OPTIMIZATION_STYLES: ReadonlyArray<{ readonly value: PromptOptimizationStyle; readonly label: string }> = Object.freeze([
  Object.freeze({ value: "concise", label: "简洁" }),
  Object.freeze({ value: "structured", label: "结构化" }),
  Object.freeze({ value: "coding", label: "编程" }),
]);

export interface PromptOptimizationSettings {
  readonly instanceId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly style: PromptOptimizationStyle;
  readonly includeRecentContext: boolean;
  readonly systemPrompt?: string;
}

export interface PromptOptimizationState {
  readonly status: "idle" | "loading" | "applied";
  readonly originalDraftText?: string;
  readonly optimizedText?: string;
  readonly canUndo?: boolean;
  readonly settings?: PromptOptimizationSettings;
}

export interface QuotaWindowMetric {
  readonly key: "fiveHour" | "sevenDay";
  readonly short: "5h" | "7d";
  readonly label: "5 小时" | "7 天";
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetAtMs: number | null;
  readonly historical?: boolean;
}

export interface QuotaGroupSummary {
  readonly id: "gemini" | "thirdParty" | string;
  readonly label: string;
  readonly windows: readonly QuotaWindowMetric[];
}

export interface InstanceQuotaSummary {
  readonly backend: "claude" | "antigravity";
  readonly accountEmail?: string;
  readonly subscriptionLabel?: string;
  readonly windows?: readonly QuotaWindowMetric[];
  readonly groups?: readonly QuotaGroupSummary[];
  readonly observedAtMs?: number;
  readonly refreshing?: boolean;
}

/** 排序并解析 AGY 额度分组（固定左 Gemini、右 Claude · GPT，对齐 claude-usage.js）。 */
export function sortAntigravityQuotaGroups(groups: readonly QuotaGroupSummary[] | undefined): QuotaGroupSummary[] {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const rank = (id: string) => (id === "gemini" ? 0 : id === "thirdParty" ? 1 : 2);
  return [...groups].sort((a, b) => rank(a.id) - rank(b.id));
}
