/*
 * 定时任务页面纯 TypeScript 业务模型与校验真源（零 DOM、零 React 依赖）：
 * 严格对齐 docs/product-standards/core/product-behavior.md 第 53 行、
 * assets/harness/features/scheduled-tasks.js 与 assets/harness/display-labels.js：
 * - 思考深度统一采用“思考深度”术语及中文/Max/Ultra 标准标签（严禁出现旧称）；
 * - 名称 ≤ 160B、提示词 ≤ 128 KiB（均按 UTF-8 字节计数）；
 * - 必须先选定有效会话实例，未选实例不得保存模型；
 * - 过期一次性任务禁止直接开启开关启用，引导进入编辑重设未来时间；
 * - 工作区项目下拉固定将「不在项目中工作」（value=""）置于首位且全部选项启用 searchLabelOnly。
 */

import { utf8ByteLength } from "../../../../../assets/harness/core/object-capabilities.js";
import {
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_ORDER,
  buildReasoningEffortOptions as buildHarnessReasoningEffortOptions,
  canonicalizeReasoningEffortValue,
  effortLabels,
  formatReasoningEffortLabel,
} from "../../../../../assets/harness/display-labels.js";
import { formatDateTime } from "../../../../../assets/harness/format.js";

export const SCHEDULED_MAX_NAME_BYTES = 160;
export const SCHEDULED_MAX_PROMPT_BYTES = 128 * 1024;
export const SCHEDULED_MIN_INTERVAL_MINUTES = 1;
export const SCHEDULED_MAX_INTERVAL_MINUTES = 525_600;
export const SCHEDULED_RECENT_RUNS_LIMIT = 5;
export const SCHEDULED_NO_PROJECT_LABEL = "不在项目中工作";

// 用户要求（UI-004）：新建/编辑任务及任务卡片摘要统一复用 display-labels.js 的中文与 Max/Ultra 映射，不再维护本地英文表；
// 字段固定称“思考深度”，底层协议值不变。
export const SCHEDULED_THINKING_DEPTH_FIELD_LABEL = REASONING_EFFORT_FIELD_LABEL;

export const SCHEDULED_THINKING_DEPTH_ORDER = REASONING_EFFORT_ORDER;

export type ScheduledThinkingDepthKey = (typeof SCHEDULED_THINKING_DEPTH_ORDER)[number];

export const SCHEDULED_THINKING_DEPTH_LABELS: Readonly<Record<ScheduledThinkingDepthKey, string>> = effortLabels;

export const SCHEDULED_STATUS_TABS = Object.freeze([
  { value: "all", label: "全部" },
  { value: "enabled", label: "已启用" },
  { value: "error", label: "异常" },
  { value: "paused", label: "已暂停" },
  { value: "completed", label: "已完成" },
] as const);

export type ScheduledStatusTab = (typeof SCHEDULED_STATUS_TABS)[number]["value"];
export type ScheduledStatusBucket = Exclude<ScheduledStatusTab, "all">;

export const SCHEDULED_MODE_OPTIONS = Object.freeze([
  { value: "once", label: "一次性" },
  { value: "interval", label: "按间隔" },
  { value: "daily", label: "每天" },
  { value: "weekday", label: "工作日" },
  { value: "weekly", label: "每周" },
  { value: "cron", label: "Cron" },
] as const);

export type ScheduledScheduleMode = (typeof SCHEDULED_MODE_OPTIONS)[number]["value"];

// 用户要求：按间隔模式支持「分钟 / 小时」双单位选择，整小时（如 120 分钟）自动回显为小时单位。
export const SCHEDULED_INTERVAL_UNITS = Object.freeze([
  { value: "minutes", label: "分钟" },
  { value: "hours", label: "小时" },
] as const);

export type ScheduledIntervalUnit = (typeof SCHEDULED_INTERVAL_UNITS)[number]["value"];

export const SCHEDULED_WEEKDAYS = Object.freeze([
  { value: 1, label: "一", full: "周一" },
  { value: 2, label: "二", full: "周二" },
  { value: 3, label: "三", full: "周三" },
  { value: 4, label: "四", full: "周四" },
  { value: 5, label: "五", full: "周五" },
  { value: 6, label: "六", full: "周六" },
  { value: 0, label: "日", full: "周日" },
] as const);

export const SCHEDULED_CRON_PRESETS = Object.freeze([
  { label: "每小时整点", cron: "0 * * * *" },
  { label: "每日 09:00", cron: "0 9 * * *" },
  { label: "工作日 09:30", cron: "30 9 * * 1-5" },
  { label: "每周一 10:00", cron: "0 10 * * 1" },
] as const);

export const SCHEDULED_HOUR_OPTIONS = Object.freeze(
  Array.from({ length: 24 }, (_, hour) => {
    const value = String(hour).padStart(2, "0");
    return Object.freeze({ value, label: `${value} 时` });
  }),
);

export const SCHEDULED_MINUTE_OPTIONS = Object.freeze(
  Array.from({ length: 60 }, (_, minute) => {
    const value = String(minute).padStart(2, "0");
    return Object.freeze({ value, label: `${value} 分` });
  }),
);

export type ScheduledTaskSchedule =
  | {
      kind: "once";
      startAtMs: number;
      timezone: string;
    }
  | {
      kind: "interval";
      startAtMs: number;
      intervalMinutes: number;
      timezone: string;
    }
  | {
      kind: "cron";
      cron: string;
      timezone: string;
    };

export interface ScheduledRunRecord {
  atMs: number;
  source?: "scheduled" | "manual" | "recovery" | string;
  status?: "success" | "failed" | string;
  threadId?: string | null;
  error?: string | null;
}

export interface ScheduledTaskRecord {
  id: string;
  name: string;
  prompt: string;
  instanceId: string;
  backend?: string;
  model: string;
  reasoningEffort?: string;
  projectId?: string;
  schedule: ScheduledTaskSchedule;
  enabled: boolean;
  status?: "active" | "running" | "error" | "paused" | "completed" | string;
  nextRunAtMs?: number | null;
  lastRunAtMs?: number | null;
  lastRunStatus?: "success" | "failed" | string | null;
  lastThreadId?: string | null;
  lastError?: string | null;
  recentRuns?: ReadonlyArray<ScheduledRunRecord>;
}

export interface ScheduledInstanceItem {
  id: string;
  label: string;
  backend: string;
  ready?: boolean;
  enabled?: boolean;
}

export interface ScheduledThinkingDepthCandidate {
  reasoningEffort?: string;
  effort?: string;
  value?: string;
}

export interface ScheduledModelItem {
  id?: string;
  model?: string;
  requestModel?: string;
  displayName?: string;
  label?: string;
  description?: string;
  hiddenByInstance?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: ReadonlyArray<string | ScheduledThinkingDepthCandidate>;
}

export interface ScheduledWorkspaceProject {
  id: string;
  name?: string;
  cwd?: string;
  roots?: ReadonlyArray<string>;
  synthetic?: boolean;
}

export interface ScheduledWorkspaceProjectOption {
  value: string;
  label: string;
  title: string;
  description?: string;
  searchLabelOnly: true;
  isNoProject: boolean;
}

export interface ScheduledThinkingDepthOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface ScheduledTaskDraft {
  name: string;
  prompt: string;
  instanceId: string;
  projectId: string;
  model: string;
  reasoningEffort: string;
  mode: ScheduledScheduleMode;
  runAtMs: number | null;
  intervalMinutes: number | string;
  /** 按间隔模式的输入框数值（配合 intervalUnit 使用；省略时向下兼容 intervalMinutes） */
  intervalValue?: number | string;
  /** 按间隔模式的展示单位（minutes | hours）；默认 minutes */
  intervalUnit?: ScheduledIntervalUnit;
  hour: string;
  minute: string;
  weekdays: ReadonlyArray<number>;
  cron: string;
  enabled: boolean;
}

export interface ScheduledTaskFilterState {
  statusTab?: ScheduledStatusTab;
  instanceId?: string;
  query?: string;
}

export interface ScheduledTaskFilterResolvers {
  resolveInstanceLabel?: (instanceId: string) => string;
  resolveProjectName?: (projectId?: string) => string;
}

export interface ScheduledTaskStatusPresentation {
  label: string;
  variant: "info" | "danger" | "neutral" | "success";
  pulse: boolean;
}

export interface ScheduledTaskEnableCheck {
  allowed: boolean;
  reason: string;
  shouldEdit: boolean;
}

export type ScheduledTaskValidationField = "name" | "prompt" | "instanceId" | "model" | "reasoningEffort" | "runAtMs" | "intervalMinutes" | "weekdays" | "cron";

export type ScheduledTaskValidationErrors = Partial<Record<ScheduledTaskValidationField, string>>;

export interface ScheduledTaskValidationOptions {
  nowMs?: number;
  availableInstanceIds?: ReadonlySet<string> | ReadonlyArray<string>;
  unavailableThinkingDepth?: boolean;
  /** 编辑已暂停/已结束的一次性任务且保持停用时，允许保留历史时间以便仅修改名称或提示词 */
  allowPastOnceWhenPaused?: boolean;
}

export interface ScheduledTaskValidationResult {
  valid: boolean;
  errors: ScheduledTaskValidationErrors;
  firstErrorField: ScheduledTaskValidationField | null;
  firstErrorMessage: string;
}

export interface ScheduledDateTimePreset {
  id: string;
  label: string;
  value: number;
  resolve: () => number;
}

export interface ScheduledPreviewResult {
  valid: boolean;
  message?: string;
  timezone: string;
  nextRunsMs: ReadonlyArray<number>;
}

export interface ParsedSimpleCron {
  mode: "daily" | "weekday" | "weekly";
  hour: string;
  minute: string;
  weekdays: number[];
}

export function resolveLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function canonicalizeThinkingDepth(value: unknown): string {
  return canonicalizeReasoningEffortValue(value);
}

export function formatThinkingDepthLabel(value: unknown, emptyLabel = ""): string {
  return formatReasoningEffortLabel(value, { emptyLabel });
}

export function buildThinkingDepthOptions(
  supported: ReadonlyArray<string | ScheduledThinkingDepthCandidate> | null | undefined,
  options?: {
    allowUltra?: boolean;
    emptyOption?: ScheduledThinkingDepthOption | null;
  },
): ScheduledThinkingDepthOption[] {
  return buildHarnessReasoningEffortOptions(supported, {
    allowUltra: options?.allowUltra !== false,
    emptyOption: options?.emptyOption ?? null,
  });
}

// 用户要求（UI-004）：定时任务思考深度统一使用共享展示字典，保留目录声明的可用档位（含未来未知扩展值），
// 并遵循实例 Ultra 开关防御；底层 value 保持原始英文协议值不变。
// 新建任务在模型有目录时自动选定有效档位（消除“默认/尚未选择”幽灵态）；
// 编辑历史任务时保真原保存的空值（显式“默认”）或当前不可用档位（显式禁用回显并提示），杜绝静默降级覆盖。
export function resolveThinkingDepthSelection(
  model: ScheduledModelItem | null | undefined,
  options: {
    ultraEnabled?: boolean;
    preferredEffort?: string | null;
    preserveSavedEffort?: boolean;
  } = {},
): {
  options: ScheduledThinkingDepthOption[];
  value: string;
  unavailableLabel: string;
} {
  const baseOptions = buildThinkingDepthOptions(model?.supportedReasoningEfforts, {
    allowUltra: options.ultraEnabled !== false,
    emptyOption: { value: "", label: "默认" },
  });
  const nextOptions = baseOptions.map(option => ({ ...option }));
  const hasCatalogEfforts = nextOptions.some(option => option.value !== "");
  const rawPreferred = options.preferredEffort ?? "";
  const normalizedPreferred = canonicalizeThinkingDepth(rawPreferred);
  const preserveSaved = Boolean(options.preserveSavedEffort);

  let nextValue = "";
  let unavailableLabel = "";

  if (preserveSaved && rawPreferred === "" && hasCatalogEfforts) {
    nextOptions.unshift({ value: "", label: "默认" });
    nextValue = "";
  } else if (normalizedPreferred && nextOptions.some(option => option.value === normalizedPreferred && !option.disabled)) {
    nextValue = normalizedPreferred;
  } else if (preserveSaved && normalizedPreferred) {
    unavailableLabel = formatThinkingDepthLabel(normalizedPreferred);
    nextOptions.unshift({
      value: normalizedPreferred,
      label: `${unavailableLabel}（当前不可用）`,
      disabled: true,
    });
    nextValue = normalizedPreferred;
  } else {
    const modelDefault = canonicalizeThinkingDepth(model?.defaultReasoningEffort ?? "");
    if (modelDefault && nextOptions.some(option => option.value === modelDefault && !option.disabled)) {
      nextValue = modelDefault;
    } else if (nextOptions.some(option => option.value === "medium" && !option.disabled)) {
      nextValue = "medium";
    } else {
      nextValue = nextOptions.find(option => !option.disabled)?.value ?? nextOptions[0]?.value ?? "";
    }
  }

  return {
    options: nextOptions,
    value: nextValue,
    unavailableLabel,
  };
}

export function getModelOptionId(row: ScheduledModelItem): string {
  return String(row.id || row.model || row.requestModel || "").trim();
}

export function getModelOptionLabel(row: ScheduledModelItem): string {
  return String(row.displayName || row.label || row.id || row.model || row.requestModel || "").trim();
}

export function extractBackendFromInstanceId(instanceId: string): string {
  const trimmed = String(instanceId || "").trim();
  if (!trimmed) return "";
  const idx = trimmed.indexOf(":");
  return (idx >= 0 ? trimmed.slice(0, idx) : trimmed).toLowerCase();
}

export function detectAntigravityGoalError(backend: string, prompt: string): string {
  if (backend.toLowerCase() !== "antigravity") return "";
  const trimmed = String(prompt || "").trim();
  if (!trimmed.startsWith("/")) return "";
  const parts = trimmed.split(/\s+/);
  const command = parts[0] ?? "";
  const sub = parts[1] ?? "";
  if (command.toLowerCase() !== "/goal") return "";
  if (!sub || /^(clear|pause|resume|edit)$/i.test(sub)) {
    return "Antigravity 定时任务不支持 /goal 控制子命令，请改用具体任务描述或 /goal <目标内容>。";
  }
  return "";
}

export function classifyTaskStatus(task: Pick<ScheduledTaskRecord, "status" | "enabled">): ScheduledStatusBucket {
  if (task.status === "running" || task.status === "active") return "enabled";
  if (task.status === "error") return "error";
  if (task.status === "completed") return "completed";
  if (task.status === "paused") return "paused";
  return task.enabled ? "enabled" : "paused";
}

export function getTaskStatusPresentation(task: Pick<ScheduledTaskRecord, "status" | "enabled">): ScheduledTaskStatusPresentation {
  if (task.status === "running") return { label: "执行中", variant: "info", pulse: true };
  if (task.status === "error") return { label: "上次失败", variant: "danger", pulse: false };
  if (task.status === "completed") return { label: "已完成", variant: "neutral", pulse: false };
  if (task.status === "paused" || task.enabled === false) return { label: "已暂停", variant: "neutral", pulse: false };
  return { label: "已启用", variant: "success", pulse: false };
}

export function countTasksByStatus(tasks: ReadonlyArray<ScheduledTaskRecord>): Record<ScheduledStatusTab, number> {
  const counts: Record<ScheduledStatusTab, number> = {
    all: tasks.length,
    enabled: 0,
    error: 0,
    paused: 0,
    completed: 0,
  };
  for (const task of tasks) {
    counts[classifyTaskStatus(task)] += 1;
  }
  return counts;
}

function parseWeekdayList(fieldText: string): number[] | null {
  const days = new Set<number>();
  for (const part of String(fieldText || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    if (/^[0-7]$/.test(trimmed)) {
      const value = Number(trimmed);
      days.add(value === 7 ? 0 : value);
      continue;
    }
    const range = /^([0-7])-([0-7])$/.exec(trimmed);
    if (!range) return null;
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > end) return null;
    for (let day = start; day <= end; day += 1) {
      days.add(day === 7 ? 0 : day);
    }
  }
  return days.size > 0 ? [...days] : null;
}

export function parseSimpleCron(expression: string): ParsedSimpleCron | null {
  const parts = String(expression || "")
    .trim()
    .split(/\s+/);
  if (parts.length !== 5) return null;
  const [minuteText = "", hourText = "", dayText = "", monthText = "", weekdayText = ""] = parts;
  if (!/^\d{1,2}$/.test(minuteText) || !/^\d{1,2}$/.test(hourText)) return null;
  const minute = Number(minuteText);
  const hour = Number(hourText);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;
  if (dayText !== "*" || monthText !== "*") return null;

  const padHour = String(hour).padStart(2, "0");
  const padMinute = String(minute).padStart(2, "0");
  if (weekdayText === "*") {
    return { mode: "daily", hour: padHour, minute: padMinute, weekdays: [1, 2, 3, 4, 5] };
  }
  const weekdays = parseWeekdayList(weekdayText);
  if (!weekdays) return null;
  const sortedKey = [...weekdays].sort((a, b) => a - b).join(",");
  if (sortedKey === "1,2,3,4,5") {
    return { mode: "weekday", hour: padHour, minute: padMinute, weekdays: [1, 2, 3, 4, 5] };
  }
  if (sortedKey === "0,1,2,3,4,5,6") {
    return { mode: "daily", hour: padHour, minute: padMinute, weekdays: [1, 2, 3, 4, 5] };
  }
  return { mode: "weekly", hour: padHour, minute: padMinute, weekdays };
}

export function normalizeWeekdays(weekdays: ReadonlyArray<number> | null | undefined): number[] {
  if (!Array.isArray(weekdays)) return [];
  const valid = new Set<number>();
  for (const day of weekdays) {
    if (Number.isInteger(day) && day >= 0 && day <= 6) {
      valid.add(day);
    }
  }
  return [...valid].sort((a, b) => a - b);
}

export function formatWeekdayLabels(weekdays: ReadonlyArray<number>): string {
  const set = new Set(weekdays);
  return SCHEDULED_WEEKDAYS.filter(day => set.has(day.value))
    .map(day => day.label)
    .join("、");
}

export function buildFriendlyCronExpression(
  mode: Extract<ScheduledScheduleMode, "daily" | "weekday" | "weekly">,
  hour: string | number,
  minute: string | number,
  weekdays: ReadonlyArray<number> = [1, 2, 3, 4, 5],
): string {
  const parsedMinute = Number.isFinite(Number(minute)) ? Math.min(59, Math.max(0, Math.trunc(Number(minute)))) : 0;
  const parsedHour = Number.isFinite(Number(hour)) ? Math.min(23, Math.max(0, Math.trunc(Number(hour)))) : 0;
  if (mode === "daily") return `${parsedMinute} ${parsedHour} * * *`;
  if (mode === "weekday") return `${parsedMinute} ${parsedHour} * * 1-5`;
  const normalizedDays = normalizeWeekdays(weekdays);
  return `${parsedMinute} ${parsedHour} * * ${normalizedDays.join(",")}`;
}

export function formatScheduleCadence(schedule: Partial<ScheduledTaskSchedule> | null | undefined): string {
  if (!schedule || !schedule.kind) return "未配置计划";
  if (schedule.kind === "once") return "一次性";
  if (schedule.kind === "interval") {
    const minutes = Number(schedule.intervalMinutes) || 0;
    if (!minutes) return "按间隔";
    if (minutes % 10_080 === 0) return minutes === 10_080 ? "每 7 天" : `每 ${minutes / 10_080} 周`;
    if (minutes % 1_440 === 0) return minutes === 1_440 ? "每 24 小时" : `每 ${minutes / 1_440} 天`;
    if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
    return `每 ${minutes} 分钟`;
  }
  if (schedule.kind === "cron") {
    const parsed = parseSimpleCron(schedule.cron ?? "");
    if (parsed?.mode === "daily") return `每天 ${parsed.hour}:${parsed.minute}`;
    if (parsed?.mode === "weekday") return `工作日 ${parsed.hour}:${parsed.minute}`;
    if (parsed?.mode === "weekly") return `每周${formatWeekdayLabels(parsed.weekdays)} ${parsed.hour}:${parsed.minute}`;
    return `Cron ${schedule.cron || ""}`.trim();
  }
  return "未配置计划";
}

export function filterScheduledTasks(
  tasks: ReadonlyArray<ScheduledTaskRecord>,
  filters: ScheduledTaskFilterState = {},
  resolvers: ScheduledTaskFilterResolvers = {},
): ScheduledTaskRecord[] {
  const statusTab = filters.statusTab ?? "all";
  const instanceId = String(filters.instanceId ?? "").trim();
  const normalizedQuery = String(filters.query ?? "")
    .trim()
    .toLowerCase();

  return tasks.filter(task => {
    if (statusTab !== "all" && classifyTaskStatus(task) !== statusTab) {
      return false;
    }
    if (instanceId && task.instanceId !== instanceId) {
      return false;
    }
    if (normalizedQuery) {
      const instanceLabel = resolvers.resolveInstanceLabel?.(task.instanceId) ?? task.instanceId;
      const projectName = resolvers.resolveProjectName?.(task.projectId) ?? (task.projectId || "独立工作区");
      const haystack = [task.name, task.prompt, task.model, instanceLabel, projectName, formatScheduleCadence(task.schedule)].join(" ").toLowerCase();
      if (!haystack.includes(normalizedQuery)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * 校验是否允许直接打开列表 Switch 启用任务：
 * 已过期的 `once` 一次性任务必须拦截，并引导进入编辑页重设未来时间。
 */
export function canEnableScheduledTask(
  task: Pick<ScheduledTaskRecord, "schedule" | "status" | "enabled">,
  nowMs: number = Date.now(),
): ScheduledTaskEnableCheck {
  if (task.status === "running") {
    return {
      allowed: false,
      reason: "定时任务正在执行，请等待本次运行结束后再切换状态。",
      shouldEdit: false,
    };
  }
  if (task.schedule?.kind === "once") {
    const startAtMs = Number(task.schedule.startAtMs || 0);
    if (!Number.isFinite(startAtMs) || startAtMs <= nowMs) {
      return {
        allowed: false,
        reason: "一次性任务的执行时间已过，请重新设置未来时间后保存启用。",
        shouldEdit: true,
      };
    }
  }
  return {
    allowed: true,
    reason: "",
    shouldEdit: false,
  };
}

export function parsePositiveIntegerMinutes(value: number | string | null | undefined): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    return value;
  }
  const trimmed = String(value ?? "").trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

/**
 * 将后端总分钟数拆分为编辑表单的数值与单位：
 * 整小时（如 60 -> 1 小时、120 -> 2 小时）自动回显为小时单位，其余保持分钟单位。
 */
export function splitIntervalMinutes(minutes: number): { value: number; unit: ScheduledIntervalUnit } {
  const safe = Number.isFinite(minutes) && minutes >= 1 ? Math.trunc(minutes) : 60;
  if (safe >= 60 && safe % 60 === 0) {
    return { value: safe / 60, unit: "hours" };
  }
  return { value: safe, unit: "minutes" };
}

/**
 * 从草稿解析实际提交的总间隔分钟数：
 * 若草稿显式维护 intervalValue / intervalUnit，则按 value * (unit === "hours" ? 60 : 1) 换算；
 * 否则兼容仅传 intervalMinutes 的历史调用。
 */
export function resolveIntervalMinutesFromDraft(draft: Pick<ScheduledTaskDraft, "intervalMinutes" | "intervalValue" | "intervalUnit">): number | null {
  if (draft.intervalValue !== undefined) {
    const rawValue = parsePositiveIntegerMinutes(draft.intervalValue);
    if (rawValue == null) return null;
    const multiplier = draft.intervalUnit === "hours" ? 60 : 1;
    const total = rawValue * multiplier;
    return Number.isSafeInteger(total) ? total : null;
  }
  return parsePositiveIntegerMinutes(draft.intervalMinutes);
}

export function isValidFiveFieldCron(expression: string): boolean {
  const trimmed = String(expression || "").trim();
  if (!trimmed) return false;
  const parts = trimmed.split(/\s+/);
  return parts.length === 5 && parts.every(segment => segment.length > 0);
}

const VALIDATION_FIELD_ORDER: ReadonlyArray<ScheduledTaskValidationField> = [
  "name",
  "prompt",
  "instanceId",
  "model",
  "reasoningEffort",
  "runAtMs",
  "intervalMinutes",
  "weekdays",
  "cron",
];

/**
 * 校验定时任务草稿：
 * - 名称非空且 UTF-8 ≤ 160B；
 * - 提示词非空且 UTF-8 ≤ 128 KiB（Antigravity 实例同时拦截 /goal 控制子命令）；
 * - 必须已选有效会话实例（未选实例时禁止保存模型）；
 * - 按 6 种计划模式分别校验：一次性未来时间、按间隔正整数分钟（1–525600）与起始时间、每周至少选一天、Cron 5 段非空。
 */
export function validateScheduledTaskDraft(draft: ScheduledTaskDraft, options: ScheduledTaskValidationOptions = {}): ScheduledTaskValidationResult {
  const nowMs = typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const availableSet = options.availableInstanceIds
    ? options.availableInstanceIds instanceof Set
      ? options.availableInstanceIds
      : new Set(options.availableInstanceIds)
    : null;
  const errors: ScheduledTaskValidationErrors = {};

  const trimmedName = String(draft.name ?? "").trim();
  if (!trimmedName) {
    errors.name = "请输入任务名称";
  } else if (utf8ByteLength(trimmedName) > SCHEDULED_MAX_NAME_BYTES) {
    errors.name = `任务名称不能超过 ${SCHEDULED_MAX_NAME_BYTES} 字节`;
  }

  const promptText = String(draft.prompt ?? "");
  const instanceId = String(draft.instanceId ?? "").trim();
  const backend = extractBackendFromInstanceId(instanceId);
  const agyError = detectAntigravityGoalError(backend, promptText);
  if (!promptText.trim()) {
    errors.prompt = "请输入执行提示";
  } else if (utf8ByteLength(promptText) > SCHEDULED_MAX_PROMPT_BYTES) {
    errors.prompt = "执行提示不能超过 128 KiB";
  } else if (agyError) {
    errors.prompt = agyError;
  }

  let instanceValid = true;
  if (!instanceId) {
    instanceValid = false;
    errors.instanceId = "请先选择有效的会话实例";
  } else if (availableSet && !availableSet.has(instanceId)) {
    instanceValid = false;
    errors.instanceId = "该任务绑定的会话实例当前未启用或不可用，请切换为其他可用实例";
  }

  const modelId = String(draft.model ?? "").trim();
  if (!instanceValid) {
    // 业务强约束：未确定有效实例时不得保存任何模型选择。
    if (modelId) {
      errors.model = "请先选择有效的会话实例，再选择请求模型";
    }
  } else if (!modelId) {
    errors.model = "请选择请求模型";
  } else if (options.unavailableThinkingDepth) {
    errors.reasoningEffort = "所选思考深度当前不可用，请切换为其他可用档位后再保存";
  }

  if (draft.mode === "once") {
    const startAtMs = draft.runAtMs;
    if (startAtMs == null || !Number.isFinite(startAtMs) || startAtMs <= 0) {
      errors.runAtMs = "请选择有效的执行时间";
    } else {
      const enforceFuture = draft.enabled || !options.allowPastOnceWhenPaused;
      if (enforceFuture && startAtMs <= nowMs) {
        errors.runAtMs = "一次性任务必须选择未来的执行时间";
      }
    }
  } else if (draft.mode === "interval") {
    const minutes = resolveIntervalMinutesFromDraft(draft);
    if (minutes == null || minutes < SCHEDULED_MIN_INTERVAL_MINUTES || minutes > SCHEDULED_MAX_INTERVAL_MINUTES) {
      errors.intervalMinutes = `间隔周期需为 ${SCHEDULED_MIN_INTERVAL_MINUTES}–${SCHEDULED_MAX_INTERVAL_MINUTES} 之间的正整数分钟`;
    }
    const startAtMs = draft.runAtMs;
    if (startAtMs == null || !Number.isFinite(startAtMs) || startAtMs <= 0) {
      errors.runAtMs = "请设置首次执行时间";
    }
  } else if (draft.mode === "weekly") {
    const days = normalizeWeekdays(draft.weekdays);
    if (days.length === 0) {
      errors.weekdays = "请至少选择一个执行星期";
    }
  } else if (draft.mode === "cron") {
    if (!isValidFiveFieldCron(draft.cron)) {
      errors.cron = "Cron 需为 5 段非空表达式：分 时 日 月 周";
    }
  }

  let firstErrorField: ScheduledTaskValidationField | null = null;
  for (const field of VALIDATION_FIELD_ORDER) {
    if (errors[field]) {
      firstErrorField = field;
      break;
    }
  }

  return {
    valid: firstErrorField === null,
    errors,
    firstErrorField,
    firstErrorMessage: firstErrorField ? (errors[firstErrorField] ?? "") : "",
  };
}

function normalizeDraftForDirtyCompare(draft: ScheduledTaskDraft): string {
  const resolvedMinutes = resolveIntervalMinutesFromDraft(draft);
  const normalizedMinutes = resolvedMinutes != null ? String(resolvedMinutes) : String(draft.intervalValue ?? draft.intervalMinutes ?? "").trim();
  const normalizedUnit = draft.intervalUnit ?? "minutes";
  const normalizedRunAt = draft.runAtMs != null && Number.isFinite(draft.runAtMs) && draft.runAtMs > 0 ? Math.trunc(draft.runAtMs) : null;
  return JSON.stringify({
    name: String(draft.name ?? ""),
    prompt: String(draft.prompt ?? ""),
    instanceId: String(draft.instanceId ?? ""),
    projectId: String(draft.projectId ?? ""),
    model: String(draft.model ?? ""),
    reasoningEffort: String(draft.reasoningEffort ?? ""),
    mode: draft.mode,
    runAtMs: normalizedRunAt,
    intervalMinutes: normalizedMinutes,
    intervalUnit: normalizedUnit,
    hour: String(draft.hour ?? "09").padStart(2, "0"),
    minute: String(draft.minute ?? "00").padStart(2, "0"),
    weekdays: normalizeWeekdays(draft.weekdays),
    cron: String(draft.cron ?? ""),
    enabled: Boolean(draft.enabled),
  });
}

export function isScheduledTaskDraftDirty(initialDraft: ScheduledTaskDraft | null | undefined, currentDraft: ScheduledTaskDraft | null | undefined): boolean {
  if (!initialDraft || !currentDraft) return false;
  return normalizeDraftForDirtyCompare(initialDraft) !== normalizeDraftForDirtyCompare(currentDraft);
}

export function advanceIntervalSlot(startAtMs: number, intervalMinutes: number, nowMs: number = Date.now()): number {
  if (!Number.isFinite(startAtMs) || startAtMs <= 0) return 0;
  if (startAtMs > nowMs) return startAtMs;
  const stepMs = Math.max(1, Math.trunc(intervalMinutes) || 60) * 60_000;
  const jumps = Math.floor((nowMs - startAtMs) / stepMs) + 1;
  return startAtMs + jumps * stepMs;
}

function resolveOneHourLater(baseMs: number): number {
  return Math.ceil((baseMs + 60 * 60_000) / 60_000) * 60_000;
}

function resolveToday18(baseMs: number): number {
  const target = new Date(baseMs);
  target.setHours(18, 0, 0, 0);
  if (target.getTime() <= baseMs + 60_000) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

function resolveTomorrow9(baseMs: number): number {
  const target = new Date(baseMs);
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  return target.getTime();
}

function resolveNextMonday9(baseMs: number): number {
  const target = new Date(baseMs);
  const delta = (8 - target.getDay()) % 7 || 7;
  target.setDate(target.getDate() + delta);
  target.setHours(9, 0, 0, 0);
  return target.getTime();
}

/**
 * 构建一次性 / 周期起始时间快捷预设：
 * 跳过已过的“今天 18:00”（需严格晚于基准时间 + 1 分钟），防止用户点击快捷预设直接落入过去时间报错。
 */
export function buildScheduledTaskPresets(nowMs?: number): ScheduledDateTimePreset[] {
  const fixedNow = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : null;
  const baseNow = fixedNow ?? Date.now();
  const resolveNow = () => fixedNow ?? Date.now();

  const today18 = new Date(baseNow);
  today18.setHours(18, 0, 0, 0);

  const presets: ScheduledDateTimePreset[] = [
    {
      id: "in-1-hour",
      label: "1 小时后",
      value: resolveOneHourLater(baseNow),
      resolve: () => resolveOneHourLater(resolveNow()),
    },
  ];

  if (today18.getTime() > baseNow + 60_000) {
    presets.push({
      id: "today-18",
      label: "今天 18:00",
      value: today18.getTime(),
      resolve: () => resolveToday18(resolveNow()),
    });
  }

  presets.push(
    {
      id: "tomorrow-09",
      label: "明天 09:00",
      value: resolveTomorrow9(baseNow),
      resolve: () => resolveTomorrow9(resolveNow()),
    },
    {
      id: "next-monday-09",
      label: "下周一 09:00",
      value: resolveNextMonday9(baseNow),
      resolve: () => resolveNextMonday9(resolveNow()),
    },
  );

  return presets;
}

/**
 * 构造工作区项目下拉选项：
 * 1) 固定将「不在项目中工作」（value=""）置于首位；
 * 2) 过滤掉 synthetic 及无效项；
 * 3) 重名项目将路径填进 description 辅助区分，且所有项开启 searchLabelOnly 保证搜索只按项目名称匹配；
 * 4) 若历史任务绑定了当前不在列表中的 projectId，保留兜底回显防止静默清空。
 */
export function buildWorkspaceProjectSelectOptions(
  projects: ReadonlyArray<ScheduledWorkspaceProject> | null | undefined,
  selectedId = "",
): ScheduledWorkspaceProjectOption[] {
  const validProjects = Array.isArray(projects) ? projects.filter(project => Boolean(project && !project.synthetic && project.id)) : [];
  const nameCounts = new Map<string, number>();
  for (const project of validProjects) {
    const key = project.name || project.id;
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const projectOptions: ScheduledWorkspaceProjectOption[] = validProjects.map(project => {
    const label = project.name || project.id;
    const isDuplicate = (nameCounts.get(label) ?? 0) > 1;
    const pathText = isDuplicate ? (Array.isArray(project.roots) && project.roots.length > 0 ? project.roots.join(" · ") : project.cwd || "") : "";
    return {
      value: project.id,
      label,
      title: label,
      ...(pathText ? { description: pathText } : {}),
      searchLabelOnly: true,
      isNoProject: false,
    };
  });

  const options: ScheduledWorkspaceProjectOption[] = [
    {
      value: "",
      label: SCHEDULED_NO_PROJECT_LABEL,
      title: SCHEDULED_NO_PROJECT_LABEL,
      searchLabelOnly: true,
      isNoProject: true,
    },
    ...projectOptions,
  ];

  const trimmedSelected = String(selectedId || "").trim();
  if (trimmedSelected && !options.some(option => option.value === trimmedSelected)) {
    const fallbackLabel = `${trimmedSelected}（已保存项目）`;
    options.push({
      value: trimmedSelected,
      label: fallbackLabel,
      title: fallbackLabel,
      searchLabelOnly: true,
      isNoProject: false,
    });
  }

  return options;
}

export function buildSchedulePayloadFromDraft(
  draft: ScheduledTaskDraft,
  options?: {
    timezone?: string;
    originalSchedule?: ScheduledTaskSchedule | null;
    originalDisplayRunAtMs?: number | null;
  },
): ScheduledTaskSchedule {
  const timezone = options?.timezone || resolveLocalTimezone();
  const original = options?.originalSchedule ?? null;
  const originalDisplayRunAtMs = options?.originalDisplayRunAtMs ?? null;

  if (draft.mode === "once") {
    const keepOriginalOnce = original?.kind === "once" && original.startAtMs > 0 && originalDisplayRunAtMs != null && draft.runAtMs === originalDisplayRunAtMs;
    return {
      kind: "once",
      startAtMs: keepOriginalOnce ? original.startAtMs : Number(draft.runAtMs || 0),
      timezone,
    };
  }

  if (draft.mode === "interval") {
    const minutes = resolveIntervalMinutesFromDraft(draft) ?? 0;
    // 编辑历史周期任务且未改动首次执行时间时，保留原 startAtMs 锚点防止推进后的计划被重置或拒绝。
    const keepOriginalInterval =
      original?.kind === "interval" && original.startAtMs > 0 && originalDisplayRunAtMs != null && draft.runAtMs === originalDisplayRunAtMs;
    return {
      kind: "interval",
      startAtMs: keepOriginalInterval ? original.startAtMs : Number(draft.runAtMs || 0),
      intervalMinutes: minutes,
      timezone,
    };
  }

  if (draft.mode === "daily" || draft.mode === "weekday" || draft.mode === "weekly") {
    return {
      kind: "cron",
      cron: buildFriendlyCronExpression(draft.mode, draft.hour, draft.minute, draft.weekdays),
      timezone,
    };
  }

  return {
    kind: "cron",
    cron: String(draft.cron || "").trim(),
    timezone,
  };
}

export function buildLocalSchedulePreview(
  schedule: ScheduledTaskSchedule,
  options?: { nowMs?: number; allowPastOnce?: boolean; count?: number },
): ScheduledPreviewResult {
  const nowMs = typeof options?.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const count = options?.count ?? 3;
  const timezone = schedule.timezone || resolveLocalTimezone();

  if (schedule.kind === "once") {
    const startAt = Number(schedule.startAtMs) || 0;
    if (!startAt) return { valid: false, message: "一次性任务必须选择执行时间", timezone, nextRunsMs: [] };
    if (startAt <= nowMs) {
      if (options?.allowPastOnce) return { valid: true, timezone, nextRunsMs: [] };
      return { valid: false, message: "一次性任务必须选择未来时间", timezone, nextRunsMs: [] };
    }
    return { valid: true, timezone, nextRunsMs: [startAt] };
  }

  if (schedule.kind === "interval") {
    const minutes = Number(schedule.intervalMinutes) || 0;
    const startAt = Number(schedule.startAtMs) || 0;
    if (!Number.isInteger(minutes) || minutes < SCHEDULED_MIN_INTERVAL_MINUTES || minutes > SCHEDULED_MAX_INTERVAL_MINUTES) {
      return { valid: false, message: `周期必须为 ${SCHEDULED_MIN_INTERVAL_MINUTES}–${SCHEDULED_MAX_INTERVAL_MINUTES} 分钟`, timezone, nextRunsMs: [] };
    }
    if (!startAt) {
      return { valid: false, message: "周期任务必须选择首次执行时间", timezone, nextRunsMs: [] };
    }
    const stepMs = minutes * 60_000;
    const first = advanceIntervalSlot(startAt, minutes, nowMs);
    const nextRunsMs: number[] = [];
    for (let i = 0; i < count; i += 1) {
      nextRunsMs.push(first + i * stepMs);
    }
    return { valid: true, timezone, nextRunsMs };
  }

  if (schedule.kind === "cron") {
    if (!isValidFiveFieldCron(schedule.cron)) {
      return { valid: false, message: "Cron 需为 5 段非空表达式：分 时 日 月 周", timezone, nextRunsMs: [] };
    }
    return { valid: true, timezone, nextRunsMs: [] };
  }

  return { valid: false, message: "执行计划类型无效", timezone, nextRunsMs: [] };
}

export function defaultFutureRunAtMs(nowMs: number = Date.now()): number {
  return Math.ceil((nowMs + 10 * 60_000) / 60_000) * 60_000;
}

export function createInitialDraft(
  task: ScheduledTaskRecord | null | undefined,
  options?: {
    nowMs?: number;
    focusTimeReason?: string;
    defaultInstanceId?: string;
  },
): {
  draft: ScheduledTaskDraft;
  originalDisplayRunAtMs: number | null;
} {
  const nowMs = typeof options?.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const focusTimeReason = Boolean(options?.focusTimeReason);
  const fallbackRunAtMs = defaultFutureRunAtMs(nowMs);

  const defaultInterval = splitIntervalMinutes(60);
  const baseDraft: ScheduledTaskDraft = {
    name: task?.name ?? "",
    prompt: task?.prompt ?? "",
    instanceId: task?.instanceId ?? options?.defaultInstanceId ?? "",
    projectId: task?.projectId ?? "",
    model: task?.model ?? "",
    reasoningEffort: task ? String(task.reasoningEffort ?? "") : "",
    mode: "once",
    runAtMs: fallbackRunAtMs,
    intervalMinutes: 60,
    intervalValue: defaultInterval.value,
    intervalUnit: defaultInterval.unit,
    hour: "09",
    minute: "00",
    weekdays: [1, 2, 3, 4, 5],
    cron: "",
    enabled: focusTimeReason ? true : task ? task.enabled !== false : true,
  };

  if (!task?.schedule) {
    return { draft: baseDraft, originalDisplayRunAtMs: null };
  }

  const schedule = task.schedule;
  if (schedule.kind === "interval") {
    const minutes = Math.max(1, Math.trunc(Number(schedule.intervalMinutes) || 60));
    const displayInterval = splitIntervalMinutes(minutes);
    const displayStart =
      schedule.startAtMs > nowMs ? schedule.startAtMs : task.nextRunAtMs || advanceIntervalSlot(schedule.startAtMs, minutes, nowMs) || fallbackRunAtMs;
    const normalizedDisplay = Math.floor(displayStart / 60_000) * 60_000;
    return {
      draft: {
        ...baseDraft,
        mode: "interval",
        intervalMinutes: minutes,
        intervalValue: displayInterval.value,
        intervalUnit: displayInterval.unit,
        runAtMs: normalizedDisplay,
      },
      originalDisplayRunAtMs: normalizedDisplay,
    };
  }

  if (schedule.kind === "cron") {
    const parsed = parseSimpleCron(schedule.cron);
    if (parsed) {
      return {
        draft: {
          ...baseDraft,
          mode: parsed.mode,
          hour: parsed.hour,
          minute: parsed.minute,
          weekdays: parsed.weekdays,
          cron: schedule.cron,
        },
        originalDisplayRunAtMs: null,
      };
    }
    return {
      draft: {
        ...baseDraft,
        mode: "cron",
        cron: schedule.cron,
      },
      originalDisplayRunAtMs: null,
    };
  }

  // once 一次性任务：若从过期启用拦截引导进入编辑，自动预填未来 10 分钟；普通编辑保留原时间戳。
  if (!focusTimeReason && Number(schedule.startAtMs) > 0) {
    const normalizedStart = Math.floor(schedule.startAtMs / 60_000) * 60_000;
    return {
      draft: {
        ...baseDraft,
        mode: "once",
        runAtMs: normalizedStart,
      },
      originalDisplayRunAtMs: normalizedStart,
    };
  }

  const nextFutureMs = schedule.startAtMs > nowMs ? schedule.startAtMs : task.nextRunAtMs && task.nextRunAtMs > nowMs ? task.nextRunAtMs : fallbackRunAtMs;
  return {
    draft: {
      ...baseDraft,
      mode: "once",
      runAtMs: Math.floor(nextFutureMs / 60_000) * 60_000,
    },
    originalDisplayRunAtMs: null,
  };
}

export function collectRecentRuns(task: ScheduledTaskRecord | null | undefined): ScheduledRunRecord[] {
  if (!task) return [];
  if (Array.isArray(task.recentRuns) && task.recentRuns.length > 0) {
    return task.recentRuns.slice(0, SCHEDULED_RECENT_RUNS_LIMIT);
  }
  if (task.lastRunAtMs && Number.isFinite(task.lastRunAtMs) && task.lastRunAtMs > 0) {
    return [
      {
        atMs: task.lastRunAtMs,
        source: "scheduled",
        status: task.lastRunStatus === "failed" || task.lastError ? "failed" : "success",
        threadId: task.lastThreadId ?? null,
        error: task.lastError ?? null,
      },
    ];
  }
  return [];
}

export function formatRunSourceLabel(source: string | undefined): string {
  if (source === "manual") return "手动运行";
  if (source === "recovery") return "重启恢复";
  return "定时触发";
}

export function formatDateTimeMinute(timestampMs: number | null | undefined, fallback = "未安排"): string {
  if (timestampMs == null || !Number.isFinite(timestampMs) || timestampMs <= 0) return fallback;
  return formatDateTime(timestampMs, { includeSeconds: false, fallback });
}

export function formatRelativeTime(timestampMs: number | null | undefined, nowMs: number = Date.now()): string {
  if (timestampMs == null || !Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const deltaMs = timestampMs - nowMs;
  const absMin = Math.round(Math.abs(deltaMs) / 60_000);
  if (deltaMs >= 0) {
    if (absMin <= 1) return "1 分钟内";
    if (absMin < 60) return `${absMin} 分钟后`;
    const hours = Math.floor(absMin / 60);
    const remMin = absMin % 60;
    if (hours < 24) return remMin > 0 ? `${hours} 小时 ${remMin} 分钟后` : `${hours} 小时后`;
    const days = Math.floor(hours / 24);
    return `${days} 天后`;
  }
  if (absMin <= 1) return "刚刚";
  if (absMin < 60) return `${absMin} 分钟前`;
  const hours = Math.floor(absMin / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
