// 定时任务页面：任务入口只在 Elves 本机主导航显示，实例选择完成后才加载模型目录。
// 任务实际执行由 Harness 服务端按保存的 instanceId/model/projectId 派发，不借用当前会话的模型选择。
// 用户确认（2026-12-02）：新建与编辑采用页内二级双栏表单页（方案 B，替代顶部内嵌表单与右侧抽屉），
// 保留最近 5 次运行记录与会话直达，列表卡片采用纯 Switch 启停并在一次性任务过期时引导编辑重设时间。

import { createBadge, setBadgeVariant } from "../ui/badge.js";
import { createButton, setButtonLoading } from "../ui/button.js";
import { closeDateTimePicker, createDateTimePicker, setDateTimeInvalid, setDateTimePresets, setDateTimeValue } from "../ui/datetime.js";
import { confirmAction } from "../ui/dialog.js";
import { button, element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { createSearchInput, createTextarea, createTextInput } from "../ui/input.js";
import { configureModelMenuWidth } from "../ui/menu-parts.js";
import { notice } from "../ui/notice.js";
import { createSegmented } from "../ui/segmented.js";
import { selectControl, setSelectOptions, setSelectValue } from "../ui/select.js";
import { createStateBlock, syncStateStage } from "../ui/state-block.js";
import { createSwitch, setSwitchState } from "../ui/switch.js";
import { selectThread } from "../core/actions.js";
import { getSidebar } from "../core/state.js";
import { formatDateTime as formatUnifiedDateTime, formatDateTimeLocalInput } from "../format.js";
import { isAndroidContainer } from "../platform.js";
import { buildReasoningEffortOptions, canonicalizeReasoningEffortValue, formatReasoningEffortLabel } from "../display-labels.js";
import { api } from "./api.js";
import { isElvesClient, showConversationPage } from "./main-navigation.js";
import { availableSessionInstances, sessionInstanceEnabled } from "./session/instances.js";
import { loadSessionInstances } from "./session/instance-catalog.js";
import { readCachedInstanceModels } from "./session/thread-cache.js";

const SCHEDULED_MAX_NAME_BYTES = 160;
const SCHEDULED_MAX_PROMPT_BYTES = 128 * 1024;

const SCHEDULED_STATUS_TABS = [
  { value: "all", label: "全部" },
  { value: "enabled", label: "已启用" },
  { value: "error", label: "异常" },
  { value: "paused", label: "已暂停" },
  { value: "completed", label: "已完成" },
];

const SCHEDULED_MODE_OPTIONS = [
  { value: "once", label: "一次性" },
  { value: "interval", label: "按间隔" },
  { value: "daily", label: "每天" },
  { value: "weekday", label: "工作日" },
  { value: "weekly", label: "每周" },
  { value: "cron", label: "Cron" },
];

const SCHEDULED_WEEKDAYS = [
  { value: 1, label: "一", full: "周一" },
  { value: 2, label: "二", full: "周二" },
  { value: 3, label: "三", full: "周三" },
  { value: 4, label: "四", full: "周四" },
  { value: 5, label: "五", full: "周五" },
  { value: 6, label: "六", full: "周六" },
  { value: 0, label: "日", full: "周日" },
];

const SCHEDULED_CRON_PRESETS = [
  { label: "每小时整点", cron: "0 * * * *" },
  { label: "每日 09:00", cron: "0 9 * * *" },
  { label: "工作日 09:30", cron: "30 9 * * 1-5" },
  { label: "每周一 10:00", cron: "0 10 * * 1" },
];

const SCHEDULED_HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => {
  const padded = String(hour).padStart(2, "0");
  return { value: padded, label: `${padded} 时` };
});

const SCHEDULED_MINUTE_OPTIONS = Array.from({ length: 60 }, (_, minute) => {
  const padded = String(minute).padStart(2, "0");
  return { value: padded, label: `${padded} 分` };
});

function scheduledUtf8Bytes(text = "") {
  const value = String(text ?? "");
  if (typeof TextEncoder === "function") return new TextEncoder().encode(value).length;
  return encodeURIComponent(value).replace(/%[0-9A-Fa-f]{2}/g, "x").length;
}

function scheduledFormatBytes(bytes) {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KiB`;
  return `${bytes} B`;
}

function scheduledLocalTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function scheduledRequestId() {
  return globalThis.crypto?.randomUUID?.() || `scheduled-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function scheduledAction(path, payload) {
  const receipt = await api(path, payload, scheduledRequestId());
  if (receipt?.state && receipt.state !== "completed") {
    throw new Error(receipt.result?.message || "定时任务操作未完成，请重试");
  }
  const result = receipt?.state ? receipt.result : receipt;
  if (result?.ok !== true) throw new Error(result?.message || "定时任务操作失败");
  return result;
}

function scheduledFormatDateTime(value) {
  return formatUnifiedDateTime(value, { includeSeconds: false, fallback: "未安排" });
}

function scheduledFormatRelative(timestampMs) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const deltaMs = timestampMs - Date.now();
  const absMin = Math.round(Math.abs(deltaMs) / 60_000);
  if (deltaMs >= 0) {
    if (absMin <= 1) return "1 分钟内";
    if (absMin < 60) return `${absMin} 分钟后`;
    const hours = Math.floor(absMin / 60);
    const remMin = absMin % 60;
    if (hours < 24) return remMin ? `${hours} 小时 ${remMin} 分钟后` : `${hours} 小时后`;
    const days = Math.floor(hours / 24);
    return `${days} 天后`;
  }
  if (absMin <= 1) return "刚刚";
  if (absMin < 60) return `${absMin} 分钟前`;
  const hours = Math.floor(absMin / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function scheduledToLocalInput(value) {
  const fallback = Math.ceil((Date.now() + 10 * 60_000) / 60_000) * 60_000;
  return formatDateTimeLocalInput(Number.isFinite(value) && value > 0 ? value : fallback);
}

function scheduledFromLocalInput(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function scheduledReadDateTimeMs(node) {
  if (Number.isFinite(node?.valueMs) && node.valueMs > 0) return node.valueMs;
  return scheduledFromLocalInput(node?.value);
}

function scheduledAdvanceIntervalSlot(startAtMs, intervalMinutes, now = Date.now()) {
  if (!Number.isFinite(startAtMs) || startAtMs <= 0) return 0;
  if (startAtMs > now) return startAtMs;
  const step = Math.max(1, Number(intervalMinutes) || 60) * 60_000;
  const jumps = Math.floor((now - startAtMs) / step) + 1;
  return startAtMs + jumps * step;
}

function scheduledTaskPresets() {
  const now = Date.now();
  const today18 = new Date();
  today18.setHours(18, 0, 0, 0);
  const presets = [{ label: "1 小时后", resolve: () => Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000 }];
  // 跳过已过的“今天 18:00”，避免用户点击快捷选项后直接落入历史时间校验报错。
  if (today18.getTime() > now + 60_000) {
    presets.push({
      label: "今天 18:00",
      resolve: () => {
        const next = new Date();
        next.setHours(18, 0, 0, 0);
        if (next.getTime() <= Date.now() + 60_000) next.setDate(next.getDate() + 1);
        return next.getTime();
      },
    });
  }
  presets.push(
    {
      label: "明天 09:00",
      resolve: () => {
        const next = new Date();
        next.setDate(next.getDate() + 1);
        next.setHours(9, 0, 0, 0);
        return next.getTime();
      },
    },
    {
      label: "下周一 09:00",
      resolve: () => {
        const next = new Date();
        const delta = (8 - next.getDay()) % 7 || 7;
        next.setDate(next.getDate() + delta);
        next.setHours(9, 0, 0, 0);
        return next.getTime();
      },
    },
  );
  return presets;
}

function field(label, control, className = "", { interactiveLabel = true, meta = null, hint = null, errorNode = null } = {}) {
  const wrapper = element(interactiveLabel ? "label" : "div", `scheduled-field ${className}`.trim());
  if (meta) {
    const head = element("div", "scheduled-field-head");
    head.append(element("span", "scheduled-field-label", label), meta);
    wrapper.append(head);
  } else {
    wrapper.append(element("span", "scheduled-field-label", label));
  }
  wrapper.append(control);
  if (hint) wrapper.append(hint);
  if (errorNode) wrapper.append(errorNode);
  return wrapper;
}

function scheduledInstanceLabel(id) {
  return availableSessionInstances().find(instance => instance.id === id)?.label || id || "未知实例";
}

function scheduledBackendIconName(backend) {
  if (backend === "codex" || backend === "claude" || backend === "antigravity") return backend;
  return "clock";
}

function scheduledWorkspaceProjects() {
  const raw = Array.isArray(getSidebar()?.projects) ? getSidebar().projects : [];
  return raw.filter(project => project && !project.synthetic && project.id);
}

function scheduledProjectName(projectId) {
  if (!projectId) return "独立工作区";
  const found = scheduledWorkspaceProjects().find(project => project.id === projectId);
  return found?.name || projectId;
}

function scheduledProjectOptions(selectedId = "") {
  const projects = scheduledWorkspaceProjects();
  const counts = new Map();
  for (const project of projects) {
    counts.set(project.name, (counts.get(project.name) || 0) + 1);
  }
  // 用户要求定时任务项目菜单与新建会话项目菜单保持一致，仅按项目名搜索（不匹配路径），并将“不在项目中工作”固定在顶部（header: true）且单行省略不换行。
  const options = [
    { value: "", label: "不在项目中工作", icon: "close", header: true },
    ...projects.map(project => ({
      value: project.id,
      label: project.name || project.id,
      title: project.name || project.id,
      description: counts.get(project.name) > 1 ? (Array.isArray(project.roots) ? project.roots.join(" · ") : project.cwd || "") : "",
      searchLabelOnly: true,
      icon: "folder",
    })),
  ];
  if (selectedId && !options.some(option => option.value === selectedId)) {
    const fallbackLabel = `${selectedId}（已保存项目）`;
    options.push({
      value: selectedId,
      label: fallbackLabel,
      title: fallbackLabel,
      searchLabelOnly: true,
      icon: "folder",
    });
  }
  return options;
}

function scheduledParseWeekdayList(fieldText) {
  const days = new Set();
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
    for (let day = start; day <= end; day++) days.add(day === 7 ? 0 : day);
  }
  return days.size ? [...days] : null;
}

function scheduledParseSimpleCron(expression) {
  const parts = String(expression || "")
    .trim()
    .split(/\s+/);
  if (parts.length !== 5) return null;
  const [minuteText, hourText, dayText, monthText, weekdayText] = parts;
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
  const weekdays = scheduledParseWeekdayList(weekdayText);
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

function scheduledFormatWeekdays(weekdays) {
  const set = new Set(weekdays);
  const ordered = SCHEDULED_WEEKDAYS.filter(day => set.has(day.value));
  return ordered.map(day => day.label).join("、");
}

function scheduledCadenceLabel(schedule = {}) {
  if (schedule.kind === "once") return "一次性";
  if (schedule.kind === "interval") {
    const minutes = Number(schedule.intervalMinutes) || 0;
    if (!minutes) return "按间隔";
    if (minutes % 10080 === 0) return minutes === 10080 ? "每 7 天" : `每 ${minutes / 10080} 周`;
    if (minutes % 1440 === 0) return minutes === 1440 ? "每 24 小时" : `每 ${minutes / 1440} 天`;
    if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
    return `每 ${minutes} 分钟`;
  }
  if (schedule.kind === "cron") {
    const parsed = scheduledParseSimpleCron(schedule.cron);
    if (parsed?.mode === "daily") return `每天 ${parsed.hour}:${parsed.minute}`;
    if (parsed?.mode === "weekday") return `工作日 ${parsed.hour}:${parsed.minute}`;
    if (parsed?.mode === "weekly") return `每周${scheduledFormatWeekdays(parsed.weekdays)} ${parsed.hour}:${parsed.minute}`;
    return `Cron ${schedule.cron || ""}`.trim();
  }
  return "未配置计划";
}

function scheduledStatusInfo(task) {
  if (task.status === "running") return { label: "执行中", variant: "info", pulse: true };
  if (task.status === "error") return { label: "上次失败", variant: "danger", pulse: false };
  if (task.status === "completed") return { label: "已完成", variant: "neutral", pulse: false };
  if (task.status === "paused" || task.enabled === false) return { label: "已暂停", variant: "neutral", pulse: false };
  return { label: "已启用", variant: "success", pulse: false };
}

function scheduledTaskStatusBucket(task) {
  if (task.status === "running" || task.status === "active") return "enabled";
  if (task.status === "error") return "error";
  if (task.status === "completed") return "completed";
  return "paused";
}

// 用户要求（UI-004）：新建/编辑任务及任务卡片摘要统一复用 display-labels.js 的中文与 Max/Ultra 映射，不再维护本地英文表。
function scheduledEffortLabel(value) {
  return formatReasoningEffortLabel(value);
}

function scheduledRunSourceLabel(source) {
  if (source === "manual") return "手动运行";
  if (source === "recovery") return "重启恢复";
  return "定时触发";
}

function scheduledAntigravityGoalMessage(backend, prompt) {
  if (backend !== "antigravity") return "";
  const trimmed = String(prompt || "").trim();
  if (!trimmed.startsWith("/")) return "";
  const [command, sub] = trimmed.split(/\s+/);
  if (command.toLowerCase() !== "/goal") return "";
  if (!sub || /^(clear|pause|resume|edit)$/i.test(sub)) {
    return "Antigravity 定时任务不支持 /goal 控制子命令，请改用具体任务描述或 /goal <目标内容>。";
  }
  return "";
}

function scheduledLocalPreviewFallback(schedule, { allowPastOnce = false, count = 3 } = {}) {
  const now = Date.now();
  const timezone = schedule?.timezone || scheduledLocalTimezone();
  if (schedule?.kind === "once") {
    const startAt = Number(schedule.startAtMs) || 0;
    if (!startAt) return { valid: false, message: "一次性任务必须选择执行时间", timezone, nextRunsMs: [] };
    if (startAt <= now) {
      if (allowPastOnce) return { valid: true, timezone, nextRunsMs: [] };
      return { valid: false, message: "一次性任务必须选择未来时间", timezone, nextRunsMs: [] };
    }
    return { valid: true, timezone, nextRunsMs: [startAt] };
  }
  if (schedule?.kind === "interval") {
    const minutes = Number(schedule.intervalMinutes) || 0;
    const startAt = Number(schedule.startAtMs) || 0;
    if (minutes < 1 || minutes > 525_600) {
      return { valid: false, message: "周期必须为 1–525600 分钟", timezone, nextRunsMs: [] };
    }
    if (!startAt) {
      return { valid: false, message: "周期任务必须选择首次执行时间", timezone, nextRunsMs: [] };
    }
    const step = minutes * 60_000;
    const first = scheduledAdvanceIntervalSlot(startAt, minutes, now);
    const runs = [];
    for (let i = 0; i < count; i++) runs.push(first + i * step);
    return { valid: true, timezone, nextRunsMs: runs };
  }
  if (schedule?.kind === "cron") {
    const expr = String(schedule.cron || "").trim();
    if (!expr || expr.split(/\s+/).length !== 5) {
      return { valid: false, message: "Cron 需为 5 段表达式：分 时 日 月 周", timezone, nextRunsMs: [] };
    }
    return { valid: true, timezone, nextRunsMs: [] };
  }
  return { valid: false, message: "执行计划类型无效", timezone, nextRunsMs: [] };
}

function scheduledCollectRecentRuns(task) {
  if (Array.isArray(task?.recentRuns) && task.recentRuns.length) {
    return task.recentRuns.slice(0, 5);
  }
  if (task?.lastRunAtMs) {
    return [
      {
        atMs: task.lastRunAtMs,
        source: "scheduled",
        status: task.lastRunStatus === "failed" || task.lastError ? "failed" : "success",
        threadId: task.lastThreadId || null,
        error: task.lastError || null,
      },
    ];
  }
  return [];
}

function scheduledSelectTriggerContent(selected, fallbackLabel) {
  return [
    ...(selected?.icon ? [icon(selected.icon)] : []),
    element("span", "select-label", selected?.label || fallbackLabel),
    icon("chevron"),
  ];
}

export function mountScheduledTasksPage(root) {
  let disposed = false;
  let tasks = [];
  let tasksLoaded = false;
  let refreshEpoch = 0;
  let editorEpoch = 0;
  let modelEpoch = 0;
  let previewEpoch = 0;
  let previewTimer = null;
  let savingTask = false;
  let editorOpen = false;
  let editingId = "";
  let editingTask = null;
  let editingEnabled = true;
  let editingOriginalIntervalStartMs = 0;
  let editingOriginalIntervalInput = "";
  let editingOriginalOnceStartMs = 0;
  let editingOriginalOnceInput = "";
  let instancesReady = false;
  let loadingModels = false;
  let modelRows = [];
  let modelUltraEnabled = true;
  let unavailableEffortNoticeActive = false;
  let savedListScrollTop = 0;
  let initialFormFields = null;
  const touchedTargetFields = new Set();
  let pendingLeaveConfirm = null;

  // 列表筛选与展开状态在进入/返回二级表单页时完整保留。
  let statusFilter = "all";
  let instanceFilter = "";
  let searchQuery = "";
  const expandedPrompts = new Set();
  const runningTaskIds = new Set();
  const togglingTaskTargets = new Map();

  // 二级表单计划状态
  let currentScheduleMode = "once";
  let selectedWeekdays = [1, 2, 3, 4, 5];

  root.className = "scheduled-workspace";
  root.replaceChildren();

  // ======================== 1. 主列表视图 ========================
  const listView = element("div", "scheduled-list-view");

  const heading = element("header", "scheduled-heading");
  const titleGroup = element("div", "scheduled-title-group");
  const title = element("div", "scheduled-title");
  title.append(element("h1", "", "定时任务"));
  const refresh = button("", "刷新定时任务", () => void (instancesReady ? refreshTasks() : initialize()), "icon-button");
  refresh.append(icon("retry"));
  title.append(refresh);
  const summaryNode = element("p", "scheduled-summary", `本机时区 ${scheduledLocalTimezone()}`);
  titleGroup.append(title, summaryNode);

  const add = createButton({
    label: "新建任务",
    accessibleLabel: "新建定时任务",
    icon: "plus",
    variant: "primary",
    className: "scheduled-primary-button",
    onClick: () => openEditor(),
  });
  heading.append(titleGroup, add);

  const toolbar = element("div", "scheduled-toolbar");
  toolbar.hidden = true;
  const statusTabCounts = new Map();
  const statusSegmented = createSegmented({
    options: SCHEDULED_STATUS_TABS,
    value: statusFilter,
    size: "md",
    ariaLabel: "按任务状态筛选",
    className: "scheduled-status-tabs",
    onChange: value => {
      statusFilter = value || "all";
      renderTasks();
    },
  });
  statusSegmented.items.forEach((item, index) => {
    const tab = SCHEDULED_STATUS_TABS[index];
    const countNode = element("span", "scheduled-tab-count", "0");
    item.append(countNode);
    statusTabCounts.set(tab.value, countNode);
  });

  const toolbarFilters = element("div", "scheduled-toolbar-filters");
  const filterInstanceSelect = selectControl(
    "scheduled-filter-instance",
    "按会话实例筛选",
    [{ value: "", label: "全部实例" }],
    "",
    "scheduled-filter-select select-trigger--md",
    selected => scheduledSelectTriggerContent(selected, "全部实例"),
  );
  filterInstanceSelect.onchange = () => {
    instanceFilter = filterInstanceSelect.value || "";
    renderTasks();
  };

  const searchBox = createSearchInput({
    id: "scheduled-search",
    placeholder: "搜索任务、提示或项目",
    ariaLabel: "搜索定时任务",
    width: 240,
    leadingIcon: true,
    className: "scheduled-search-input",
    onInput: value => {
      searchQuery = String(value || "")
        .trim()
        .toLowerCase();
      renderTasks();
    },
    onClear: () => {
      searchQuery = "";
      renderTasks();
    },
  });
  toolbarFilters.append(filterInstanceSelect, searchBox.wrap);
  toolbar.append(statusSegmented.root, toolbarFilters);

  // 遵循 DESIGN.md 第 29 条与用户要求：列表外层接入 0px 占高扫描线容器，刷新已有任务时原位保留不清空。
  const listHost = element("div", "ui-revalidating-host scheduled-list-host");
  const revalidatingBar = element("div", "ui-revalidating-bar");
  revalidatingBar.setAttribute("aria-hidden", "true");
  const list = element("section", "scheduled-list ui-revalidating-body");
  list.setAttribute("aria-live", "polite");
  listHost.append(revalidatingBar, list);

  listView.append(heading, toolbar, listHost);

  // ======================== 2. 方案 B：页内二级双栏表单页 ========================
  // 用户明确确认采用方案 B（页内二级双栏表单页，拒绝抽屉与列表上方挤压式内嵌），
  // 返回列表时恢复筛选条件与滚动位置，并拦截未保存离开；遵循 DESIGN.md 第 18 条仅父级面包屑可点击。
  const editor = element("section", "scheduled-editor");
  editor.hidden = true;

  const editorTopbar = element("header", "scheduled-editor-topbar");
  const breadcrumb = element("nav", "scheduled-breadcrumb");
  breadcrumb.setAttribute("aria-label", "面包屑");
  const backButton = button("", "返回定时任务列表", () => void closeEditorPanel(), "scheduled-breadcrumb-back");
  backButton.append(icon("chevronLeft"), element("span", "scheduled-breadcrumb-parent", "定时任务"));
  const backSep = element("span", "scheduled-breadcrumb-sep", "/");
  backSep.setAttribute("aria-hidden", "true");
  const editorTitle = element("h2", "scheduled-breadcrumb-current", "新建定时任务");
  breadcrumb.append(backButton, backSep, editorTitle);

  const topActions = element("div", "scheduled-editor-top-actions");
  const cancelTop = createButton({
    label: "取消",
    accessibleLabel: "取消并返回列表",
    variant: "secondary",
    onClick: () => void closeEditorPanel(),
  });
  const saveTop = createButton({
    label: "创建并启用",
    accessibleLabel: "保存定时任务",
    variant: "primary",
    supportLoading: true,
    className: "primary-button scheduled-primary-button",
    onClick: () => void saveTask(),
  });
  topActions.append(cancelTop, saveTop);
  editorTopbar.append(breadcrumb, topActions);

  // 左栏：任务内容 + （编辑态）最近 5 次运行记录
  const colMain = element("div", "scheduled-editor-col-main");

  const contentCard = element("div", "scheduled-card");
  const contentCardHead = element("div", "scheduled-card-head");
  contentCardHead.append(
    element("h3", "scheduled-card-title", "任务内容"),
    element("span", "scheduled-card-desc", "每次到达触发时刻时自动创建新会话并发送此提示"),
  );

  const nameCounter = element("span", "scheduled-field-counter", `0 / ${SCHEDULED_MAX_NAME_BYTES} B`);
  const nameError = element("small", "scheduled-field-error");
  nameError.hidden = true;
  const nameInput = createTextInput({
    id: "scheduled-name",
    type: "text",
    maxLength: SCHEDULED_MAX_NAME_BYTES,
    placeholder: "例如：每日检查 CI 与发布状态",
    ariaLabel: "任务名称",
    className: "scheduled-input",
  });

  const promptCounter = element("span", "scheduled-field-counter", "0 B / 128 KiB");
  const promptHint = element("small", "scheduled-field-hint");
  promptHint.hidden = true;
  const promptError = element("small", "scheduled-field-error");
  promptError.hidden = true;
  const promptInput = createTextarea({
    id: "scheduled-prompt",
    rows: 10,
    maxLength: SCHEDULED_MAX_PROMPT_BYTES,
    placeholder: "输入每次执行时发送给模型的完整提示词，支持多行指令与检查清单…",
    ariaLabel: "执行提示",
    className: "scheduled-textarea",
  });

  contentCard.append(
    contentCardHead,
    field("任务名称", nameInput, "scheduled-field-wide", { meta: nameCounter, errorNode: nameError }),
    field("执行提示", promptInput, "scheduled-field-wide scheduled-field-prompt", {
      meta: promptCounter,
      hint: promptHint,
      errorNode: promptError,
    }),
  );

  // 编辑态历史运行记录卡（最近 5 次）
  const historyCard = element("div", "scheduled-card scheduled-history-card");
  historyCard.hidden = true;
  const historyHead = element("div", "scheduled-card-head");
  historyHead.append(
    element("h3", "scheduled-card-title", "最近运行记录"),
    element("span", "scheduled-card-desc", "保留最近 5 次执行记录"),
  );
  const historyList = element("div", "scheduled-history-list");
  historyCard.append(historyHead, historyList);

  colMain.append(contentCard, historyCard);

  // 右栏：执行目标（2×2 等宽网格）+ 执行计划（6 模式分段 + 实时预测）
  const colSide = element("div", "scheduled-editor-col-side");

  const targetCard = element("div", "scheduled-card");
  const targetCardHead = element("div", "scheduled-card-head");
  targetCardHead.append(
    element("h3", "scheduled-card-title", "执行目标"),
    element("span", "scheduled-card-desc", "独立指定执行实例、工作区项目、模型与思考深度"),
  );

  const instanceSelect = selectControl("scheduled-instance", "选择会话实例", [], "", "scheduled-select select-trigger--md", selected =>
    scheduledSelectTriggerContent(selected, "先选择会话实例"),
  );
  instanceSelect.selectAllowEmpty = true;
  instanceSelect.disabled = true;

  // 用户要求定时任务项目菜单与新建会话项目菜单一致：
  // 1) 未绑定项目时触发器显示“不在项目中工作”（不带关闭图标），已选项目显示文件夹图标与项目名；
  // 2) 弹层复用 project-picker-popup（400px 宽/高、自动搜索聚焦与顶部固定“不在项目中工作”、菜单项单行省略不换行）。
  const projectSelect = selectControl("scheduled-project", "选择工作区项目", [], "", "scheduled-select select-trigger--md", selected => [
    ...(selected?.value ? [icon("folder")] : []),
    element("span", "select-label", selected?.label || "不在项目中工作"),
    icon("chevron"),
  ]);
  projectSelect.searchMode = "auto";
  projectSelect.selectFocusSearch = () =>
    !isAndroidContainer() &&
    (isElvesClient() || (typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches));
  projectSelect.popupClassName = "project-picker-popup";
  projectSelect.popupWidth = 400;
  projectSelect.popupMaxHeight = 400;
  projectSelect.selectAllowEmpty = true;

  const modelSelect = selectControl("scheduled-model", "选择请求模型", [], "", "scheduled-select select-trigger--md", selected => {
    if (!loadingModels) {
      return [element("span", "select-label", selected?.label || "先选择实例"), icon("chevron")];
    }
    const loadingSpinner = element("span", "ui-mini-spinner");
    loadingSpinner.setAttribute("aria-hidden", "true");
    loadingSpinner.append(icon("sessionActive"));
    return [element("span", "select-label", "等待目录…"), loadingSpinner];
  });
  // 任务模型与聊天、设置模型使用同一自动搜索门槛及统一菜单宽度，实例与思考深度仍默认关闭。
  modelSelect.searchMode = "auto";
  configureModelMenuWidth(modelSelect);
  modelSelect.selectSearchPlaceholder = "搜索模型";
  modelSelect.selectSearchLabel = "搜索请求模型";
  modelSelect.selectAllowEmpty = true;
  modelSelect.disabled = true;

  const effortSelect = selectControl(
    "scheduled-effort",
    "选择思考深度",
    [{ value: "", label: "默认" }],
    "",
    "scheduled-select select-trigger--md",
    selected => [element("span", "select-label", selected?.label || "默认"), icon("chevron")],
  );
  effortSelect.disabled = true;

  function resetEffortSelect(disabled = true, { clearNotice = true } = {}) {
    setSelectOptions(effortSelect, [{ value: "", label: "默认" }], "");
    effortSelect.disabled = disabled;
    if (clearNotice && unavailableEffortNoticeActive) {
      unavailableEffortNoticeActive = false;
      targetNotice.textContent = "";
      targetNotice.hidden = true;
    }
  }

  const targetNotice = element("small", "scheduled-field-error");
  targetNotice.hidden = true;

  const targetGrid = element("div", "scheduled-target-grid");
  targetGrid.append(
    field("会话实例", instanceSelect),
    field("工作区项目", projectSelect),
    field("请求模型", modelSelect),
    field("思考深度", effortSelect),
  );
  targetCard.append(targetCardHead, targetGrid, targetNotice);

  // 执行计划卡片
  const scheduleCard = element("div", "scheduled-card");
  const scheduleCardHead = element("div", "scheduled-card-head");
  scheduleCardHead.append(
    element("h3", "scheduled-card-title", "执行计划"),
    element("span", "scheduled-card-desc", "按本机 IANA 时区精确计算触发时刻"),
  );

  const pausedNotice = element("small", "scheduled-field-hint scheduled-paused-notice");
  pausedNotice.hidden = true;

  const scheduleModeSegmented = createSegmented({
    options: SCHEDULED_MODE_OPTIONS,
    value: currentScheduleMode,
    size: "md",
    ariaLabel: "选择执行计划模式",
    className: "scheduled-mode-segmented",
    onChange: mode => setScheduleMode(mode),
  });

  // 首次执行时间统一接入公共 ui/datetime.js，与同网格 Select/Input 共用 36px 高度与主题浮层。
  const runAtInput = createDateTimePicker({
    id: "scheduled-run-at",
    label: "首次执行时间",
    mode: "datetime",
    size: "md",
    className: "scheduled-datetime-trigger",
    presets: scheduledTaskPresets(),
  });
  // 用户要求日期时间触发器顶部标题不触发组件，改用非交互 div 容器包裹。
  const timeField = field("首次执行", runAtInput, "", { interactiveLabel: false });
  const timeFieldHint = element("small", "scheduled-field-error");
  timeFieldHint.hidden = true;
  timeField.append(timeFieldHint);

  // 按间隔配置
  const intervalValueInput = createTextInput({
    id: "scheduled-interval-value",
    type: "number",
    value: "60",
    ariaLabel: "间隔数值",
    className: "scheduled-input scheduled-interval-input",
  });
  intervalValueInput.min = "1";
  intervalValueInput.max = "525600";
  const intervalUnitSelect = selectControl(
    "scheduled-interval-unit",
    "间隔单位",
    [
      { value: "minutes", label: "分钟" },
      { value: "hours", label: "小时" },
    ],
    "minutes",
    "scheduled-select select-trigger--md scheduled-interval-unit",
    selected => [element("span", "select-label", selected?.label || "分钟"), icon("chevron")],
  );
  const intervalRow = element("div", "scheduled-interval-row");
  intervalRow.append(element("span", "scheduled-inline-prefix", "每隔"), intervalValueInput, intervalUnitSelect);
  const intervalError = element("small", "scheduled-field-error");
  intervalError.hidden = true;
  const intervalField = field("重复间隔", intervalRow, "", { interactiveLabel: false, errorNode: intervalError });
  intervalField.hidden = true;

  // 每天 / 工作日 / 每周 时刻选择
  const hourSelect = selectControl(
    "scheduled-hour",
    "执行小时",
    SCHEDULED_HOUR_OPTIONS,
    "09",
    "scheduled-select select-trigger--md",
    selected => [element("span", "select-label", selected?.label || "09 时"), icon("chevron")],
  );
  const minuteSelect = selectControl(
    "scheduled-minute",
    "执行分钟",
    SCHEDULED_MINUTE_OPTIONS,
    "00",
    "scheduled-select select-trigger--md",
    selected => [element("span", "select-label", selected?.label || "00 分"), icon("chevron")],
  );
  const clockRow = element("div", "scheduled-clock-row");
  clockRow.append(hourSelect, element("span", "scheduled-clock-colon", ":"), minuteSelect);
  const clockField = field("触发时间", clockRow, "", { interactiveLabel: false });
  clockField.hidden = true;

  // 每周多选星期
  const weekdayButtons = new Map();
  const weekdayRow = element("div", "scheduled-weekday-pills");
  weekdayRow.setAttribute("role", "group");
  weekdayRow.setAttribute("aria-label", "选择执行星期");
  for (const day of SCHEDULED_WEEKDAYS) {
    const pill = button(
      day.label,
      day.full,
      () => {
        const exists = selectedWeekdays.includes(day.value);
        if (exists && selectedWeekdays.length <= 1) return;
        selectedWeekdays = exists ? selectedWeekdays.filter(item => item !== day.value) : [...selectedWeekdays, day.value];
        syncWeekdayPills();
        schedulePreviewDebounced(20);
      },
      "scheduled-weekday-pill",
    );
    weekdayButtons.set(day.value, pill);
    weekdayRow.append(pill);
  }
  const weekdayField = field("重复星期", weekdayRow, "", { interactiveLabel: false });
  weekdayField.hidden = true;

  // Cron 输入 + 常用模板 Chips
  const cronInput = createTextInput({
    id: "scheduled-cron",
    type: "text",
    placeholder: "例如：0 9 * * 1-5",
    ariaLabel: "Cron 表达式",
    className: "scheduled-input scheduled-cron-input",
  });
  const cronPresetsBar = element("div", "scheduled-cron-presets");
  for (const preset of SCHEDULED_CRON_PRESETS) {
    const chip = button(
      preset.label,
      `填入 ${preset.cron}`,
      () => {
        cronInput.value = preset.cron;
        setFieldError(cronError, cronInput, "");
        schedulePreviewDebounced(0);
      },
      "scheduled-preset-chip",
    );
    cronPresetsBar.append(chip);
  }
  const cronHint = element("small", "scheduled-field-hint", "标准 5 段格式：分 时 日 月 周（0 或 7 = 周日）");
  const cronError = element("small", "scheduled-field-error");
  cronError.hidden = true;
  const cronField = field("Cron 表达式", cronInput, "", { hint: cronHint, errorNode: cronError });
  cronField.append(cronPresetsBar);
  cronField.hidden = true;

  // 实时执行预览盒
  const previewBox = element("div", "scheduled-preview-box");
  const previewHead = element("div", "scheduled-preview-head");
  const previewTitle = element("span", "scheduled-preview-title", "执行预览");
  const previewTz = element("span", "scheduled-preview-tz", scheduledLocalTimezone());
  previewHead.append(previewTitle, previewTz);
  const previewSummary = element("p", "scheduled-preview-summary", "");
  const previewList = element("ol", "scheduled-preview-runs");
  previewBox.append(previewHead, previewSummary, previewList);

  scheduleCard.append(
    scheduleCardHead,
    pausedNotice,
    scheduleModeSegmented.root,
    timeField,
    intervalField,
    weekdayField,
    clockField,
    cronField,
    previewBox,
  );

  colSide.append(targetCard, scheduleCard);

  const columns = element("div", "scheduled-editor-columns");
  columns.append(colMain, colSide);

  // 底部统一状态与主操作栏（保留 .scheduled-editor-footer 契约）
  const status = element("p", "appearance-hint scheduled-editor-status");
  const actions = element("div", "appearance-action-buttons scheduled-editor-actions");
  const cancel = createButton({
    label: "取消",
    accessibleLabel: "取消编辑",
    variant: "secondary",
    onClick: () => void closeEditorPanel(),
  });
  // 遵循 DESIGN.md 第 30/49 条：保存任务按钮启用锁宽 Loading，进入保存态原位转圈不推挤取消按钮。
  const save = createButton({
    label: "创建并启用",
    accessibleLabel: "保存定时任务",
    variant: "primary",
    supportLoading: true,
    className: "primary-button",
    onClick: () => void saveTask(),
  });
  actions.append(cancel, save);
  const editorFooter = element("div", "settings-page-footer scheduled-editor-footer");
  editorFooter.append(status, actions);

  editor.append(editorTopbar, columns, editorFooter);
  root.append(listView, editor);

  // ======================== 3. 表单辅助与实时校验 ========================

  function syncWeekdayPills() {
    const active = new Set(selectedWeekdays);
    for (const [value, pill] of weekdayButtons) {
      const selected = active.has(value);
      pill.classList.toggle("is-selected", selected);
      pill.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  }
  syncWeekdayPills();

  function setSaveButtonLabels(label) {
    for (const btn of [saveTop, save]) {
      const labelNode = btn.querySelector?.(".ui-button-label");
      if (labelNode) labelNode.textContent = label;
      else btn.textContent = label;
    }
  }

  function setEditorStatus(message = "", error = false) {
    status.textContent = message;
    status.classList.toggle("error-text", error);
  }

  function setFieldError(node, inputEl, message = "") {
    node.textContent = message;
    node.hidden = !message;
    if (inputEl && typeof inputEl.setAttribute === "function") {
      if (message) inputEl.setAttribute("aria-invalid", "true");
      else inputEl.removeAttribute?.("aria-invalid");
    }
  }

  function setTimeFieldError(message = "") {
    timeFieldHint.textContent = message;
    timeFieldHint.hidden = !message;
    setDateTimeInvalid(runAtInput, Boolean(message));
  }

  function focusInvalidTarget(target) {
    if (!target) return;
    const focusable = target.querySelector?.("input, textarea, button") || target;
    focusable.scrollIntoView?.({ block: "center", behavior: "smooth" });
    focusable.focus?.({ preventScroll: false });
  }

  function updateFieldCounters() {
    const nameBytes = scheduledUtf8Bytes(nameInput.value.trim());
    nameCounter.textContent = `${nameBytes} / ${SCHEDULED_MAX_NAME_BYTES} B`;
    nameCounter.classList.toggle("is-over", nameBytes > SCHEDULED_MAX_NAME_BYTES);
    if (nameBytes > SCHEDULED_MAX_NAME_BYTES) {
      setFieldError(nameError, nameInput, `任务名称超过 ${SCHEDULED_MAX_NAME_BYTES} 字节上限`);
    } else if (nameError.textContent) {
      setFieldError(nameError, nameInput, "");
    }

    const promptBytes = scheduledUtf8Bytes(promptInput.value);
    promptCounter.textContent = `${scheduledFormatBytes(promptBytes)} / 128 KiB`;
    promptCounter.classList.toggle("is-over", promptBytes > SCHEDULED_MAX_PROMPT_BYTES);

    const backend = String(instanceSelect.value || "").split(":")[0];
    const agyError = scheduledAntigravityGoalMessage(backend, promptInput.value);
    if (promptBytes > SCHEDULED_MAX_PROMPT_BYTES) {
      setFieldError(promptError, promptInput, "执行提示超过 128 KiB 上限");
    } else if (agyError) {
      setFieldError(promptError, promptInput, agyError);
    } else if (promptError.textContent) {
      setFieldError(promptError, promptInput, "");
    }

    if (backend === "antigravity") {
      promptHint.textContent = "Antigravity 定时任务会创建全新会话，不支持 /goal pause、resume、clear、edit 等控制子命令。";
      promptHint.hidden = false;
    } else {
      promptHint.hidden = true;
    }
  }

  function readCurrentFormFields() {
    return {
      name: nameInput.value,
      prompt: promptInput.value,
      instanceId: instanceSelect.value,
      projectId: projectSelect.value,
      model: modelSelect.value,
      effort: effortSelect.value,
      mode: currentScheduleMode,
      runAt: runAtInput.value,
      intervalValue: intervalValueInput.value,
      intervalUnit: intervalUnitSelect.value,
      hour: hourSelect.value,
      minute: minuteSelect.value,
      weekdays: [...selectedWeekdays].sort((a, b) => a - b).join(","),
      cron: cronInput.value,
    };
  }

  function isFormDirty() {
    if (!editorOpen || !initialFormFields) return false;
    const current = readCurrentFormFields();
    for (const key of Object.keys(initialFormFields)) {
      if (current[key] !== initialFormFields[key]) return true;
    }
    return false;
  }

  function buildFriendlyCronExpression(mode) {
    const minute = Number(minuteSelect.value) || 0;
    const hour = Number(hourSelect.value) || 0;
    if (mode === "daily") return `${minute} ${hour} * * *`;
    if (mode === "weekday") return `${minute} ${hour} * * 1-5`;
    if (mode === "weekly") {
      const days = [...selectedWeekdays].sort((a, b) => a - b);
      return `${minute} ${hour} * * ${days.join(",") || "1"}`;
    }
    return "";
  }

  function setScheduleMode(mode, { syncCronFromPrevious = true } = {}) {
    const previousMode = currentScheduleMode;
    const nextMode = SCHEDULED_MODE_OPTIONS.some(item => item.value === mode) ? mode : "once";
    // 从友好模式切换到自定义 Cron 时自动同步等效表达式，便于在原基础上微调。
    if (syncCronFromPrevious && nextMode === "cron" && ["daily", "weekday", "weekly"].includes(previousMode)) {
      cronInput.value = buildFriendlyCronExpression(previousMode);
    }
    currentScheduleMode = nextMode;
    scheduleModeSegmented.setValue(currentScheduleMode);
    const usesDateTime = currentScheduleMode === "once" || currentScheduleMode === "interval";
    if (!usesDateTime) closeDateTimePicker();
    runAtInput.hidden = !usesDateTime;
    timeField.hidden = !usesDateTime;
    intervalField.hidden = currentScheduleMode !== "interval";
    clockField.hidden = !["daily", "weekday", "weekly"].includes(currentScheduleMode);
    weekdayField.hidden = currentScheduleMode !== "weekly";
    cronField.hidden = currentScheduleMode !== "cron";
    setFieldError(intervalError, intervalValueInput, "");
    setFieldError(cronError, cronInput, "");
    if (currentScheduleMode !== "once") setTimeFieldError("");
    schedulePreviewDebounced(0);
  }

  function buildSchedulePayload() {
    const timezone = scheduledLocalTimezone();
    if (currentScheduleMode === "once") {
      const currentInput = String(runAtInput.value || "");
      const keepOriginalOnce =
        editingId && editingTask?.schedule?.kind === "once" && editingOriginalOnceStartMs > 0 && currentInput === editingOriginalOnceInput;
      return {
        kind: "once",
        startAtMs: keepOriginalOnce ? editingOriginalOnceStartMs : scheduledReadDateTimeMs(runAtInput),
        timezone,
      };
    }
    if (currentScheduleMode === "interval") {
      const rawValue = Number(intervalValueInput.value);
      const unitMultiplier = intervalUnitSelect.value === "hours" ? 60 : 1;
      const intervalMinutes = Number.isFinite(rawValue) ? Math.round(rawValue * unitMultiplier) : 0;
      const currentInput = String(runAtInput.value || "");
      // 仅编辑原 interval 任务且用户未改动首次执行时间时，保留原 startAtMs 锚点。
      const keepOriginalInterval =
        editingId &&
        editingTask?.schedule?.kind === "interval" &&
        editingOriginalIntervalStartMs > 0 &&
        currentInput === editingOriginalIntervalInput;
      const startAtMs = keepOriginalInterval ? editingOriginalIntervalStartMs : scheduledReadDateTimeMs(runAtInput);
      return {
        kind: "interval",
        startAtMs,
        intervalMinutes,
        timezone,
      };
    }
    if (currentScheduleMode === "daily" || currentScheduleMode === "weekday" || currentScheduleMode === "weekly") {
      return {
        kind: "cron",
        cron: buildFriendlyCronExpression(currentScheduleMode),
        timezone,
      };
    }
    return {
      kind: "cron",
      cron: cronInput.value.trim(),
      timezone,
    };
  }

  function renderPreviewResult(schedule, result) {
    previewTz.textContent = result?.timezone || schedule.timezone || scheduledLocalTimezone();
    previewBox.classList.toggle("is-invalid", result?.valid === false);
    if (result?.valid === false) {
      previewSummary.textContent = result.message || "执行计划无效，请检查后重试";
      previewList.replaceChildren();
      return;
    }
    previewSummary.textContent = `计划：${scheduledCadenceLabel(schedule)}`;
    const runs = Array.isArray(result?.nextRunsMs) ? result.nextRunsMs : [];
    if (!runs.length) {
      const note =
        !editingEnabled && schedule.kind === "once"
          ? "该一次性任务当前已结束或已暂停，重新启用前需设置新的未来时间"
          : "保存后由调度器按设定时区计算触发时刻";
      previewList.replaceChildren(element("li", "scheduled-preview-empty", note));
      return;
    }
    previewList.replaceChildren(
      ...runs.map((timestamp, index) => {
        const item = element("li", "scheduled-preview-run");
        const badge = element("span", "scheduled-preview-index", `#${index + 1}`);
        const time = element("span", "scheduled-preview-time", scheduledFormatDateTime(timestamp));
        const rel = element("span", "scheduled-preview-rel", scheduledFormatRelative(timestamp));
        item.append(badge, time, rel);
        return item;
      }),
    );
  }

  async function refreshSchedulePreview() {
    if (!editorOpen || disposed) return;
    const epoch = ++previewEpoch;
    const schedule = buildSchedulePayload();
    const allowPastOnce = Boolean(editingId && !editingEnabled && editingTask?.schedule?.kind === "once");
    const fallback = scheduledLocalPreviewFallback(schedule, { allowPastOnce, count: 3 });
    // 先立即渲染本地校验或区间预测，再向服务端核对真实 Cron/时区解析结果，避免每次输入闪烁清空。
    renderPreviewResult(schedule, fallback);
    if (schedule.kind === "once" && fallback.valid === false) return;
    try {
      const payload = {
        schedule,
        count: 3,
        ...(editingId ? { taskId: editingId, enabled: editingEnabled } : {}),
      };
      const result = await api("/api/read/scheduledTaskPreview", payload);
      if (disposed || !editorOpen || epoch !== previewEpoch) return;
      if (result && typeof result.valid === "boolean") {
        renderPreviewResult(schedule, result);
      }
    } catch {
      // 降级保留本地预测，不打断用户编辑。
    }
  }

  function schedulePreviewDebounced(delayMs = 220) {
    if (previewTimer) clearTimeout(previewTimer);
    if (delayMs <= 0) {
      previewTimer = null;
      void refreshSchedulePreview();
      return;
    }
    previewTimer = setTimeout(() => {
      previewTimer = null;
      void refreshSchedulePreview();
    }, delayMs);
  }

  function renderProjectOptions(selectedId = "") {
    const options = scheduledProjectOptions(selectedId);
    setSelectOptions(projectSelect, options, selectedId || "");
  }

  function renderInstances(preferredId = "") {
    const enabledOptions = availableSessionInstances()
      .filter(instance => instance.ready && sessionInstanceEnabled(instance.id))
      .map(instance => ({
        value: instance.id,
        label: instance.label,
        icon: instance.backend,
      }));
    instancesReady = enabledOptions.length > 0;

    // 列表顶部实例筛选器（含当前任务已用到的实例）
    const filterOptions = [{ value: "", label: "全部实例" }, ...enabledOptions];
    for (const task of tasks) {
      if (task.instanceId && !filterOptions.some(item => item.value === task.instanceId)) {
        filterOptions.push({
          value: task.instanceId,
          label: scheduledInstanceLabel(task.instanceId),
          icon: scheduledBackendIconName(task.backend),
        });
      }
    }
    setSelectOptions(filterInstanceSelect, filterOptions, instanceFilter);

    // 表单实例选择器：编辑已停用/离线实例的任务时保留回显并给出明确提示，不静默替换成其他实例。
    const editorOptions = [...enabledOptions];
    const targetId = preferredId || instanceSelect.value || "";
    const targetUnavailable = Boolean(targetId) && !enabledOptions.some(item => item.value === targetId);
    if (targetUnavailable) {
      editorOptions.push({
        value: targetId,
        label: `${scheduledInstanceLabel(targetId)}（当前不可用）`,
        icon: scheduledBackendIconName(targetId.split(":")[0]),
      });
    }
    instanceSelect.disabled = editorOptions.length === 0;
    setSelectOptions(instanceSelect, editorOptions, targetId || editorOptions[0]?.value || "");
    if (targetUnavailable) {
      unavailableEffortNoticeActive = false;
      targetNotice.textContent = "该任务绑定的会话实例当前未启用或不可用，请重新启用该实例或切换为其他可用实例。";
      targetNotice.hidden = false;
      setSelectOptions(modelSelect, [], "");
      modelSelect.disabled = true;
      resetEffortSelect(true, { clearNotice: false });
    } else {
      unavailableEffortNoticeActive = false;
      targetNotice.textContent = "";
      targetNotice.hidden = true;
    }
    if (!instancesReady && !targetUnavailable) {
      setSelectOptions(modelSelect, [], "");
      modelSelect.disabled = true;
      resetEffortSelect(true, { clearNotice: false });
    }
  }

  // 用户要求（OPT-001）：已有模型目录优先展示，更新在后台静默完成，不打断选择。
  // 与会话输入区共用同一份按实例保存的目录缓存；有缓存时下拉立即可选（不显示“等待目录…”），随后仍向服务端核对：
  // 回包只替换选项，保留用户此刻选择的模型与思考深度，所选模型已不在目录里才回到原有的回退规则。
  // 没有缓存（该实例从未读过目录）时保持原先的禁用等待；刷新失败且已有缓存时保留缓存内容，不弹错误。
  function applyModelCatalog(rows, { ultraEnabled, preferredModel, preferredEffort, preserveSavedEffort, preferCurrent }) {
    modelUltraEnabled = ultraEnabled;
    modelRows = Array.isArray(rows) ? rows.filter(row => row.hiddenByInstance !== true) : [];
    const options = modelRows
      .map(row => ({
        value: row.id || row.model || row.requestModel || "",
        label: row.displayName || row.label || row.id || row.model || "",
        description: row.description || "",
      }))
      .filter(row => row.value && row.label);
    const current = preferCurrent ? modelSelect.value : "";
    const wanted = current && options.some(option => option.value === current) ? current : preferredModel;
    setSelectOptions(modelSelect, options, wanted || options[0]?.value || "");
    modelSelect.disabled = options.length === 0;
    syncEfforts(modelSelect.value, {
      preferredEffort: preferCurrent ? effortSelect.value : preferredEffort,
      preserveSavedEffort,
    });
    return options;
  }

  async function loadModelsForInstance(instanceId, selectedModel = "", { selectedEffort = null, preserveSavedEffort = false } = {}) {
    const epoch = ++modelEpoch;
    modelRows = [];
    modelUltraEnabled = true;
    const instanceAvailable = availableSessionInstances().some(
      instance => instance.id === instanceId && instance.ready && sessionInstanceEnabled(instance.id),
    );
    loadingModels = Boolean(instanceId && instancesReady && instanceAvailable);
    setSelectOptions(modelSelect, [], "");
    modelSelect.disabled = true;
    resetEffortSelect(true, { clearNotice: !targetNotice.hidden && unavailableEffortNoticeActive });
    updateFieldCounters();
    if (!instanceId || !instancesReady || !instanceAvailable) return false;
    // 同行「请求模型」触发器内已展示微旋转环，不在底栏重复写“正在读取模型…”。
    setEditorStatus("");
    const backend = instanceId.split(":")[0];
    // 网络请求先发出，读本机缓存最多再等 50ms，两者并行；提前返回时也不能留下未处理的拒绝。
    const request = api("/api/read/models", { backend, instanceId, includeAvailable: true });
    request.catch(() => {});
    let fromCache = false;
    const cached = await readCachedInstanceModels(instanceId);
    if (disposed || epoch !== modelEpoch || instanceSelect.value !== instanceId) return false;
    if (cached) {
      fromCache = true;
      loadingModels = false;
      // 缓存只保存了过滤后的思考深度，Ultra 是否开启以缓存里是否带 Ultra 档位为准，不需要另行判断。
      applyModelCatalog(cached.models, {
        ultraEnabled: true,
        preferredModel: selectedModel,
        preferredEffort: selectedEffort,
        preserveSavedEffort,
        preferCurrent: false,
      });
    }
    try {
      const result = await request;
      if (disposed || epoch !== modelEpoch || instanceSelect.value !== instanceId) return false;
      loadingModels = false;
      const options = applyModelCatalog(result?.data, {
        ultraEnabled: result?.ultraReasoningEnabled !== false,
        preferredModel: selectedModel,
        preferredEffort: selectedEffort,
        preserveSavedEffort,
        preferCurrent: fromCache,
      });
      setEditorStatus(options.length ? "" : "该实例未返回可用模型", !options.length);
      return true;
    } catch (error) {
      if (disposed || epoch !== modelEpoch || instanceSelect.value !== instanceId) return false;
      loadingModels = false;
      // 已经在用缓存目录时，后台刷新失败不清空、不报错，下次打开表单再核对。
      if (fromCache) return true;
      setSelectOptions(modelSelect, [], "");
      resetEffortSelect(true);
      setEditorStatus(error.message, true);
      return false;
    }
  }

  function syncEfforts(modelId, { preferredEffort = null, preserveSavedEffort = false } = {}) {
    const row = modelRows.find(item => (item.id || item.model || item.requestModel) === modelId);
    // 用户要求（UI-004）：定时任务思考深度统一使用共享展示字典，保留目录声明的可用档位（含未来未知扩展值），
    // 并遵循实例 Ultra 开关防御；底层 value 保持原始英文协议值不变。
    // 新建任务在模型有目录时自动选定有效档位（消除“默认/尚未选择”幽灵态）；
    // 编辑历史任务时保真原保存的空值（显式“默认”）或当前不可用档位（显式禁用回显并提示），杜绝静默降级覆盖。
    const baseOptions = buildReasoningEffortOptions(row?.supportedReasoningEfforts, {
      allowUltra: modelUltraEnabled,
      emptyOption: { value: "", label: "默认" },
    });
    const options = baseOptions.map(option => ({ ...option }));
    const hasCatalogEfforts = options.some(option => option.value !== "");
    const rawPreferred = preferredEffort === null ? effortSelect.value : preferredEffort;
    const normalizedPreferred = canonicalizeReasoningEffortValue(rawPreferred);
    let nextValue = "";
    let effortUnavailableLabel = "";

    if (preserveSavedEffort && rawPreferred === "" && hasCatalogEfforts) {
      options.unshift({ value: "", label: "默认" });
      nextValue = "";
    } else if (normalizedPreferred && options.some(option => option.value === normalizedPreferred && !option.disabled)) {
      nextValue = normalizedPreferred;
    } else if (preserveSavedEffort && normalizedPreferred) {
      effortUnavailableLabel = formatReasoningEffortLabel(normalizedPreferred);
      options.unshift({
        value: normalizedPreferred,
        label: `${effortUnavailableLabel}（当前不可用）`,
        disabled: true,
      });
      nextValue = normalizedPreferred;
    } else {
      const modelDefault = canonicalizeReasoningEffortValue(row?.defaultReasoningEffort || "");
      if (modelDefault && options.some(option => option.value === modelDefault && !option.disabled)) {
        nextValue = modelDefault;
      } else if (options.some(option => option.value === "medium" && !option.disabled)) {
        nextValue = "medium";
      } else {
        nextValue = options.find(option => !option.disabled)?.value ?? options[0]?.value ?? "";
      }
    }

    setSelectOptions(effortSelect, options, nextValue);
    effortSelect.disabled = modelSelect.disabled || options.length === 0;
    if (effortUnavailableLabel) {
      unavailableEffortNoticeActive = true;
      targetNotice.textContent = `该任务原保存的思考深度「${effortUnavailableLabel}」当前不可用，请切换为其他可用档位后再保存。`;
      targetNotice.hidden = false;
    } else if (unavailableEffortNoticeActive) {
      unavailableEffortNoticeActive = false;
      targetNotice.textContent = "";
      targetNotice.hidden = true;
    }
  }

  function renderHistoryCard(task) {
    if (!task) {
      historyCard.hidden = true;
      historyList.replaceChildren();
      return;
    }
    historyCard.hidden = false;
    const records = scheduledCollectRecentRuns(task);
    if (!records.length) {
      historyList.replaceChildren(element("p", "scheduled-history-empty", "该任务尚未运行过，执行后将自动记录最近 5 次结果。"));
      return;
    }
    historyList.replaceChildren(
      ...records.map(record => {
        const row = element("div", "scheduled-history-row");
        const info = element("div", "scheduled-history-info");
        const line = element("div", "scheduled-history-line");
        const isOk = record.status === "success";
        const badge = createBadge({
          label: isOk ? "成功" : "失败",
          variant: isOk ? "success" : "danger",
          size: "sm",
          dot: true,
        });
        const time = element("span", "scheduled-history-time", scheduledFormatDateTime(record.atMs));
        const source = element("span", "scheduled-history-source", scheduledRunSourceLabel(record.source));
        line.append(badge, time, source);
        info.append(line);
        if (record.error) {
          info.append(element("p", "scheduled-history-error", record.error));
        }
        row.append(info);
        if (record.threadId) {
          const jumpBtn = createButton({
            label: "查看会话",
            accessibleLabel: "跳转到该次运行的会话",
            icon: "window",
            variant: "text",
            size: "sm",
            className: "scheduled-history-jump",
            onClick: () => void openTaskThread(record.threadId),
          });
          row.append(jumpBtn);
        }
        return row;
      }),
    );
  }

  // 事件绑定
  nameInput.addEventListener?.("input", updateFieldCounters);
  promptInput.addEventListener?.("input", updateFieldCounters);
  instanceSelect.onchange = () => {
    touchedTargetFields.add("instanceId");
    unavailableEffortNoticeActive = false;
    targetNotice.hidden = true;
    void loadModelsForInstance(instanceSelect.value);
  };
  modelSelect.onchange = () => {
    touchedTargetFields.add("model");
    syncEfforts(modelSelect.value, { preferredEffort: effortSelect.value, preserveSavedEffort: false });
  };
  effortSelect.onchange = () => {
    touchedTargetFields.add("effort");
    if (unavailableEffortNoticeActive) {
      unavailableEffortNoticeActive = false;
      targetNotice.textContent = "";
      targetNotice.hidden = true;
    }
  };
  runAtInput.addEventListener?.("change", () => {
    setTimeFieldError("");
    schedulePreviewDebounced(20);
  });
  intervalValueInput.addEventListener?.("input", () => {
    setFieldError(intervalError, intervalValueInput, "");
    schedulePreviewDebounced();
  });
  intervalUnitSelect.onchange = () => schedulePreviewDebounced(0);
  hourSelect.onchange = () => schedulePreviewDebounced(0);
  minuteSelect.onchange = () => schedulePreviewDebounced(0);
  cronInput.addEventListener?.("input", () => {
    setFieldError(cronError, cronInput, "");
    schedulePreviewDebounced();
  });

  function populateScheduleFields(task, { focusTimeReason = "" } = {}) {
    const schedule = task?.schedule || {};
    // 每次打开表单先重置全部计划模式控件，防止残留上一次编辑的其他任务字段。
    editingOriginalIntervalStartMs = 0;
    editingOriginalIntervalInput = "";
    editingOriginalOnceStartMs = 0;
    editingOriginalOnceInput = "";
    intervalValueInput.value = "60";
    setSelectValue(intervalUnitSelect, "minutes");
    setSelectValue(hourSelect, "09");
    setSelectValue(minuteSelect, "00");
    selectedWeekdays = [1, 2, 3, 4, 5];
    syncWeekdayPills();
    cronInput.value = "";
    setDateTimeValue(runAtInput, scheduledToLocalInput(0));

    if (schedule.kind === "interval") {
      const minutes = Math.max(1, Number(schedule.intervalMinutes) || 60);
      const useHours = minutes >= 60 && minutes % 60 === 0;
      intervalValueInput.value = String(useHours ? minutes / 60 : minutes);
      setSelectValue(intervalUnitSelect, useHours ? "hours" : "minutes");
      editingOriginalIntervalStartMs = Number(schedule.startAtMs) || 0;
      // 历史周期任务（含已暂停且 nextRunAtMs 为空者）展示推进后的未来槽位，同时保留原锚点避免未改时间被拒。
      const displayStart =
        schedule.startAtMs > Date.now()
          ? schedule.startAtMs
          : task?.nextRunAtMs || scheduledAdvanceIntervalSlot(schedule.startAtMs, minutes);
      editingOriginalIntervalInput = scheduledToLocalInput(displayStart);
      setDateTimeValue(runAtInput, editingOriginalIntervalInput);
      setScheduleMode("interval", { syncCronFromPrevious: false });
      return;
    }
    if (schedule.kind === "cron") {
      cronInput.value = schedule.cron || "";
      const parsed = scheduledParseSimpleCron(schedule.cron);
      if (parsed) {
        setSelectValue(hourSelect, parsed.hour);
        setSelectValue(minuteSelect, parsed.minute);
        selectedWeekdays = parsed.weekdays;
        syncWeekdayPills();
        setScheduleMode(parsed.mode, { syncCronFromPrevious: false });
      } else {
        setScheduleMode("cron", { syncCronFromPrevious: false });
      }
      return;
    }
    // 新建或从过期一次性任务点击 Switch 引导重新启用时预填未来 10 分钟；普通编辑已暂停/已完成任务保留原时间。
    if (task && !focusTimeReason && Number(schedule.startAtMs) > 0) {
      editingOriginalOnceStartMs = Number(schedule.startAtMs);
      editingOriginalOnceInput = scheduledToLocalInput(schedule.startAtMs);
      setDateTimeValue(runAtInput, editingOriginalOnceInput);
    } else {
      const defaultOnceMs = schedule.startAtMs > Date.now() ? schedule.startAtMs : 0;
      setDateTimeValue(runAtInput, scheduledToLocalInput(defaultOnceMs || task?.nextRunAtMs));
    }
    setScheduleMode("once", { syncCronFromPrevious: false });
  }

  function openEditor(task = null, { focusTimeReason = "" } = {}) {
    if (task && task.status === "running") {
      notice("定时任务正在执行，请等待本次运行结束后再编辑。", true);
      return;
    }
    if (!editorOpen) savedListScrollTop = root.scrollTop || 0;
    const epoch = ++editorEpoch;
    editorOpen = true;
    editingId = task?.id || "";
    editingTask = task || null;
    editingEnabled = focusTimeReason ? true : task?.enabled !== false;
    touchedTargetFields.clear();
    editorTitle.textContent = task ? "编辑定时任务" : "新建定时任务";
    setSaveButtonLabels(focusTimeReason ? "保存并启用" : task ? "保存修改" : "创建并启用");
    nameInput.value = task?.name || "";
    promptInput.value = task?.prompt || "";
    setFieldError(nameError, nameInput, "");
    setFieldError(promptError, promptInput, "");
    setFieldError(intervalError, intervalValueInput, "");
    setFieldError(cronError, cronInput, "");
    setEditorStatus("");

    setDateTimePresets(runAtInput, scheduledTaskPresets());
    renderProjectOptions(task?.projectId || "");
    resetEffortSelect(true);
    populateScheduleFields(task, { focusTimeReason });
    renderHistoryCard(task);

    if (editingId && !editingEnabled) {
      pausedNotice.textContent = "当前任务处于已暂停或已结束状态，保存修改后仍保持停用；如需按计划执行请在列表开启开关。";
      pausedNotice.hidden = false;
    } else {
      pausedNotice.textContent = "";
      pausedNotice.hidden = true;
    }

    setTimeFieldError(focusTimeReason || "");

    listView.hidden = true;
    editor.hidden = false;
    root.scrollTop = 0;
    add.disabled = true;
    updateFieldCounters();
    // 立即记录表单初始字段基线，异步回填实例/模型时仅更新未手动改过的目标字段，绝不吞掉用户输入。
    initialFormFields = readCurrentFormFields();
    void loadEditorState(task, epoch, { focusTimeReason });
  }

  async function loadEditorState(task, epoch, { focusTimeReason = "" } = {}) {
    if (!instancesReady) {
      await loadSessionInstances(true).catch(error => setEditorStatus(error.message, true));
      if (disposed || !editorOpen || epoch !== editorEpoch) return;
    }
    const desiredInstanceId = touchedTargetFields.has("instanceId") ? instanceSelect.value : task?.instanceId || instanceSelect.value || "";
    renderInstances(desiredInstanceId);
    const instanceId = instanceSelect.value || "";
    if (!touchedTargetFields.has("instanceId") && initialFormFields) {
      initialFormFields.instanceId = instanceId;
    }
    const shouldPreserveSavedEffort = Boolean(task) && !touchedTargetFields.has("effort");
    const desiredEffort = touchedTargetFields.has("effort") ? effortSelect.value : task ? String(task.reasoningEffort ?? "") : null;
    const loaded = await loadModelsForInstance(instanceId, task?.model || "", {
      selectedEffort: desiredEffort,
      preserveSavedEffort: shouldPreserveSavedEffort,
    });
    if (disposed || !editorOpen || epoch !== editorEpoch) return;
    if (loaded && initialFormFields) {
      if (!touchedTargetFields.has("model")) initialFormFields.model = modelSelect.value;
      if (!touchedTargetFields.has("effort")) initialFormFields.effort = effortSelect.value;
    }
    updateFieldCounters();
    if (focusTimeReason) {
      const targetInput = runAtInput.querySelector?.("input") || runAtInput;
      targetInput.focus?.({ preventScroll: false });
    }
  }

  function confirmLeaveEditor() {
    if (savingTask) return false;
    if (!editorOpen || !isFormDirty()) return true;
    if (pendingLeaveConfirm) return pendingLeaveConfirm;
    pendingLeaveConfirm = Promise.resolve(
      confirmAction("放弃未保存的更改？", "当前定时任务表单中的修改尚未保存，离开后将丢失这些改动。", "放弃修改", true),
    ).finally(() => {
      pendingLeaveConfirm = null;
    });
    return pendingLeaveConfirm;
  }

  async function closeEditorPanel({ force = false } = {}) {
    if (savingTask) return false;
    if (!force && editorOpen) {
      const confirmed = await confirmLeaveEditor();
      if (!confirmed) return false;
    }
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    closeDateTimePicker();
    ++editorEpoch;
    ++modelEpoch;
    ++previewEpoch;
    loadingModels = false;
    editorOpen = false;
    initialFormFields = null;
    touchedTargetFields.clear();
    editor.hidden = true;
    listView.hidden = false;
    add.disabled = false;
    editingId = "";
    editingTask = null;
    editingEnabled = true;
    editingOriginalIntervalStartMs = 0;
    editingOriginalIntervalInput = "";
    editingOriginalOnceStartMs = 0;
    editingOriginalOnceInput = "";
    resetEffortSelect(true);
    setEditorStatus("");
    root.scrollTop = savedListScrollTop;
    return true;
  }

  async function saveTask() {
    setFieldError(nameError, nameInput, "");
    setFieldError(promptError, promptInput, "");
    setFieldError(intervalError, intervalValueInput, "");
    setFieldError(cronError, cronInput, "");
    setTimeFieldError("");
    setEditorStatus("");

    const name = nameInput.value.trim();
    const prompt = promptInput.value;
    const instanceId = instanceSelect.value;
    const model = modelSelect.value;
    const backend = String(instanceId || "").split(":")[0];
    let firstInvalid = null;
    const markInvalid = target => {
      if (!firstInvalid) firstInvalid = target;
    };

    if (!name) {
      setFieldError(nameError, nameInput, "请输入任务名称");
      markInvalid(nameInput);
    } else if (scheduledUtf8Bytes(name) > SCHEDULED_MAX_NAME_BYTES) {
      setFieldError(nameError, nameInput, `任务名称需为 1–${SCHEDULED_MAX_NAME_BYTES} 字节`);
      markInvalid(nameInput);
    }

    const agyError = scheduledAntigravityGoalMessage(backend, prompt);
    if (!prompt.trim()) {
      setFieldError(promptError, promptInput, "请输入执行提示");
      markInvalid(promptInput);
    } else if (scheduledUtf8Bytes(prompt) > SCHEDULED_MAX_PROMPT_BYTES) {
      setFieldError(promptError, promptInput, "执行提示需为 1–128 KiB");
      markInvalid(promptInput);
    } else if (agyError) {
      setFieldError(promptError, promptInput, agyError);
      markInvalid(promptInput);
    }

    if (!instanceId || !model) {
      unavailableEffortNoticeActive = false;
      targetNotice.textContent = "请先选择有效的会话实例和请求模型。";
      targetNotice.hidden = false;
      markInvalid(!instanceId ? instanceSelect : modelSelect);
    } else {
      const selectedEffortOption = (effortSelect.selectOptions || []).find(option => option.value === effortSelect.value);
      if (selectedEffortOption?.disabled) {
        unavailableEffortNoticeActive = true;
        targetNotice.textContent = "所选思考深度当前不可用，请切换为其他可用档位后再保存。";
        targetNotice.hidden = false;
        markInvalid(effortSelect);
      }
    }

    const schedule = buildSchedulePayload();
    if (schedule.kind === "once") {
      if (!schedule.startAtMs) {
        setTimeFieldError("请选择有效的执行时间");
        markInvalid(runAtInput);
      } else if (editingEnabled && schedule.startAtMs <= Date.now()) {
        setTimeFieldError("一次性任务必须选择未来的执行时间");
        markInvalid(runAtInput);
      }
    } else if (schedule.kind === "interval") {
      if (!schedule.intervalMinutes || schedule.intervalMinutes < 1 || schedule.intervalMinutes > 525_600) {
        setFieldError(intervalError, intervalValueInput, "间隔周期需在 1 分钟至 1 年之间");
        markInvalid(intervalValueInput);
      } else if (!schedule.startAtMs) {
        setTimeFieldError("请设置首次执行时间");
        markInvalid(runAtInput);
      }
    } else if (schedule.kind === "cron" && !schedule.cron) {
      setFieldError(cronError, cronInput, "请输入有效的 5 段 Cron 表达式");
      markInvalid(cronInput);
    }

    if (firstInvalid) {
      setEditorStatus("请修正表单中标红的字段后再保存。", true);
      focusInvalidTarget(firstInvalid);
      return;
    }

    const task = {
      ...(editingId ? { taskId: editingId } : {}),
      name,
      prompt,
      instanceId,
      model,
      reasoningEffort: effortSelect.value || "",
      projectId: projectSelect.value || "",
      schedule,
      // 编辑任务保留原启用状态（从过期一次性任务引导重设时间进入时自动置为启用）。
      enabled: editingId ? editingEnabled : true,
    };

    savingTask = true;
    cancel.disabled = cancelTop.disabled = backButton.disabled = true;
    setButtonLoading(save, true, { busyLabel: "正在保存任务", disabled: true });
    setButtonLoading(saveTop, true, { busyLabel: "正在保存任务", disabled: true });
    try {
      const operation = editingId ? "updateScheduledTask" : "createScheduledTask";
      await scheduledAction(`/api/action/${operation}`, editingId ? { taskId: editingId, task } : { task });
      savingTask = false;
      cancel.disabled = cancelTop.disabled = backButton.disabled = false;
      await closeEditorPanel({ force: true });
      notice(operation === "createScheduledTask" ? `已创建定时任务「${name}」` : `已保存「${name}」的修改`);
      await refreshTasks({ background: true });
    } catch (error) {
      setEditorStatus(error.message, true);
    } finally {
      savingTask = false;
      cancel.disabled = cancelTop.disabled = backButton.disabled = false;
      setButtonLoading(save, false, { disabled: false });
      setButtonLoading(saveTop, false, { disabled: false });
    }
  }

  // ======================== 4. 列表摘要、筛选与原位复用卡片 ========================

  function updateSummaryAndCounts() {
    const counts = { all: tasks.length, enabled: 0, error: 0, paused: 0, completed: 0 };
    for (const task of tasks) {
      const bucket = scheduledTaskStatusBucket(task);
      counts[bucket] += 1;
    }
    for (const [key, node] of statusTabCounts) {
      node.textContent = String(counts[key] || 0);
    }
    const tz = scheduledLocalTimezone();
    if (!tasks.length) {
      summaryNode.textContent = `本机时区 ${tz}`;
    } else {
      const parts = [`共 ${counts.all} 项`, `${counts.enabled} 项启用中`];
      if (counts.error > 0) parts.push(`${counts.error} 项异常`);
      parts.push(`本机时区 ${tz}`);
      summaryNode.textContent = parts.join(" · ");
    }
    toolbar.hidden = !tasksLoaded || tasks.length === 0;
  }

  function filteredTasks() {
    return tasks.filter(task => {
      if (statusFilter !== "all" && scheduledTaskStatusBucket(task) !== statusFilter) return false;
      if (instanceFilter && task.instanceId !== instanceFilter) return false;
      if (searchQuery) {
        const haystack = [
          task.name,
          task.prompt,
          task.model,
          scheduledInstanceLabel(task.instanceId),
          scheduledProjectName(task.projectId),
          scheduledCadenceLabel(task.schedule),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchQuery)) return false;
      }
      return true;
    });
  }

  function clearFilters() {
    statusFilter = "all";
    instanceFilter = "";
    searchQuery = "";
    statusSegmented.setValue("all");
    setSelectValue(filterInstanceSelect, "");
    searchBox.clear();
    renderTasks();
  }

  async function openTaskThread(threadId) {
    if (!threadId) return;
    if (editorOpen) {
      const ok = await confirmLeaveEditor();
      if (!ok) return;
    }
    showConversationPage({ skipConfirm: true });
    void selectThread(threadId);
  }

  const taskNodes = new Map();
  // 用户要求定时任务主列表独占缺省态（空态/无结果/错误）置于页面 4/6 线；
  // 通过显式类名 .ui-state-stage 切换而不依赖 :has()，骨架屏与任务卡片行保持顶部起排。
  function setListEmptyStage(active) {
    syncStateStage(list, active);
  }
  function renderTasks() {
    updateSummaryAndCounts();
    if (!tasks.length) {
      taskNodes.clear();
      const empty = createStateBlock({
        kind: "empty",
        density: "default",
        iconName: "clock",
        title: "暂无定时任务",
        description: "创建一个定时任务，让指定实例按计划自动拉起新会话并执行提示。",
        actions: [{ label: "新建任务", variant: "primary", onClick: () => openEditor() }],
        className: "scheduled-empty",
      });
      setListEmptyStage(true);
      list.replaceChildren(empty.root);
      return;
    }
    const visible = filteredTasks();
    if (!visible.length) {
      taskNodes.clear();
      const noResults = createStateBlock({
        kind: "no-results",
        density: "default",
        iconName: "search",
        title: "没有匹配的定时任务",
        description: "请调整状态、实例筛选条件或搜索关键词。",
        actions: [{ label: "清除筛选", variant: "secondary", onClick: clearFilters }],
        className: "scheduled-no-results",
      });
      setListEmptyStage(true);
      list.replaceChildren(noResults.root);
      return;
    }

    setListEmptyStage(false);

    // 按任务 id 原位复用定时任务行与操作按钮，后台事件刷新时不销毁正在悬停的按钮节点。
    const desired = [];
    const seen = new Set();
    for (const task of visible) {
      const key = String(task.id || "");
      const canReuse = !!key && !seen.has(key);
      if (canReuse) seen.add(key);
      let entry = canReuse ? taskNodes.get(key) : null;

      const isRunning = task.status === "running" || runningTaskIds.has(task.id);
      const isToggling = togglingTaskTargets.has(task.id);
      const effectiveEnabled = isToggling ? Boolean(togglingTaskTargets.get(task.id)) : Boolean(task.enabled);
      const statusInfo = scheduledStatusInfo(task);
      const isMuted = statusInfo.variant === "neutral";
      const rowClass = [
        "scheduled-row",
        task.status === "error" ? "has-error" : "",
        isRunning ? "is-running" : "",
        isMuted ? "is-muted" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const backendIcon = scheduledBackendIconName(task.backend);
      const promptText = String(task.prompt || "").trim();
      const canExpandPrompt = promptText.length > 140 || promptText.split(/\r?\n/).length > 2;
      const isExpanded = expandedPrompts.has(task.id);
      const errorText = task.lastError || "";
      const projectText = scheduledProjectName(task.projectId);
      const instText = scheduledInstanceLabel(task.instanceId);
      const effortText = scheduledEffortLabel(task.reasoningEffort);
      const cadenceText = scheduledCadenceLabel(task.schedule);
      const nextText = task.nextRunAtMs
        ? `下次 ${scheduledFormatDateTime(task.nextRunAtMs)}（${scheduledFormatRelative(task.nextRunAtMs)}）`
        : task.status === "completed"
          ? "已执行完毕"
          : "已暂停调度";
      const lastText = task.lastRunAtMs ? `上次 ${scheduledFormatDateTime(task.lastRunAtMs)}` : "尚未运行";
      const toggleLabel = effectiveEnabled ? "暂停任务" : "启用任务";

      if (!entry) {
        const current = { task };
        const row = element("article", rowClass);

        // 顶行：品牌图标 + 标题 + 状态徽章 | 右侧动作区（上次会话 / 运行 / Switch / 编辑 / 删除）
        const head = element("div", "scheduled-row-head");
        const rowTitle = element("div", "scheduled-row-title");
        const brandChip = element("span", "scheduled-brand-chip");
        brandChip.setAttribute("aria-hidden", "true");
        brandChip.append(icon(backendIcon));
        const nameNode = element("strong", "", task.name);
        const statusBadge = createBadge({
          label: statusInfo.label,
          variant: statusInfo.variant,
          size: "md",
          dot: true,
          className: "scheduled-status-badge",
        });
        statusBadge.classList.toggle("is-pulse", Boolean(statusInfo.pulse));
        const statusLabelNode = statusBadge.children?.[1] || statusBadge;
        rowTitle.append(brandChip, nameNode, statusBadge);

        const controls = element("div", "scheduled-row-actions");
        const sessionBtn = createButton({
          label: "上次会话",
          accessibleLabel: "查看上次执行会话",
          icon: "window",
          variant: "text",
          size: "sm",
          className: "scheduled-session-btn",
          onClick: () => void openTaskThread(current.task.lastThreadId),
        });
        sessionBtn.hidden = !task.lastThreadId;

        const runBtn = createButton({
          label: "运行",
          accessibleLabel: "立即运行",
          icon: "play",
          variant: "secondary",
          size: "sm",
          supportLoading: true,
          className: "scheduled-run-btn",
          onClick: () => void runTask(current.task),
        });
        const sep = element("span", "scheduled-action-sep");
        sep.setAttribute("aria-hidden", "true");
        const toggleSwitch = createSwitch({
          checked: effectiveEnabled,
          disabled: isRunning,
          busy: isToggling,
          ariaLabel: toggleLabel,
          title: toggleLabel,
          className: "scheduled-row-switch",
          onChange: checked => void setTaskEnabled(current.task, toggleSwitch, checked),
        });
        const editBtn = button("", "编辑任务", () => openEditor(current.task), "icon-button");
        editBtn.append(icon("edit"));
        const removeBtn = button("", "删除任务", () => void deleteTask(current.task), "icon-button danger");
        removeBtn.append(icon("trash"));
        controls.append(sessionBtn, runBtn, sep, toggleSwitch, editBtn, removeBtn);
        head.append(rowTitle, controls);

        // 中部正文：2 行截断提示词 + 展开切换 + 可选异常告警条
        const body = element("div", "scheduled-row-body");
        const promptNode = element("p", `scheduled-row-prompt${isExpanded ? " is-expanded" : ""}`, promptText);
        const expandBtn = button(
          isExpanded ? "收起提示" : "展开完整提示",
          isExpanded ? "收起完整提示" : "展开完整提示",
          () => {
            if (expandedPrompts.has(current.task.id)) expandedPrompts.delete(current.task.id);
            else expandedPrompts.add(current.task.id);
            renderTasks();
          },
          "text-button scheduled-prompt-toggle",
        );
        expandBtn.hidden = !canExpandPrompt;

        const errorBox = element("div", "scheduled-row-error-box");
        const errorIcon = icon("warning");
        const errorTextNode = element("span", "scheduled-row-error", errorText);
        const retryBtn = createButton({
          label: "重试",
          accessibleLabel: "重试执行此任务",
          variant: "text",
          size: "sm",
          className: "scheduled-retry-btn",
          onClick: () => void runTask(current.task),
        });
        errorBox.append(errorIcon, errorTextNode, retryBtn);
        errorBox.hidden = !errorText;
        body.append(promptNode, expandBtn, errorBox);

        // 底部元信息栏
        const meta = element("div", "scheduled-row-meta");
        const metaLeft = element("div", "scheduled-meta-group");
        const modelChip = element("span", "scheduled-meta-item");
        const modelLabel = element("span", "", task.model);
        const effortPill = element("span", "scheduled-effort-pill", effortText);
        effortPill.hidden = !effortText;
        modelChip.append(icon("model"), modelLabel, effortPill);

        const projectChip = element("span", "scheduled-meta-item");
        const projectLabel = element("span", "", projectText);
        projectChip.append(icon("folder"), projectLabel);

        const instChip = element("span", "scheduled-meta-item scheduled-meta-instance", instText);
        metaLeft.append(modelChip, projectChip, instChip);

        const metaRight = element("div", "scheduled-meta-schedule");
        const cadenceChip = element("span", "scheduled-meta-item");
        const cadenceLabel = element("span", "", cadenceText);
        cadenceChip.append(icon("clock"), cadenceLabel);
        const nextNode = element("span", "scheduled-meta-next", nextText);
        const lastNode = element("span", "scheduled-meta-last", lastText);
        metaRight.append(cadenceChip, nextNode, lastNode);
        meta.append(metaLeft, metaRight);

        row.append(head, body, meta);

        entry = {
          row,
          current,
          backendIcon,
          brandChip,
          nameNode,
          statusBadge,
          statusLabelNode,
          sessionBtn,
          runBtn,
          toggleSwitch,
          editBtn,
          removeBtn,
          promptNode,
          expandBtn,
          errorBox,
          errorTextNode,
          retryBtn,
          modelLabel,
          effortPill,
          projectLabel,
          instChip,
          cadenceLabel,
          nextNode,
          lastNode,
        };
        if (canReuse) taskNodes.set(key, entry);
      }

      // 统一刷新动态状态与文本（新建与复用共用）
      entry.current.task = task;
      if (entry.row.className !== rowClass) entry.row.className = rowClass;
      if (entry.backendIcon !== backendIcon) {
        entry.brandChip.replaceChildren(icon(backendIcon));
        entry.backendIcon = backendIcon;
      }
      if (entry.nameNode.textContent !== task.name) entry.nameNode.textContent = task.name;
      setBadgeVariant(entry.statusBadge, {
        variant: statusInfo.variant,
        size: "md",
        className: "scheduled-status-badge",
      });
      // setBadgeVariant 会保留自定义业务类，因此单独切换 is-pulse 防止运行结束后圆点永久脉动。
      entry.statusBadge.classList.toggle("is-pulse", Boolean(statusInfo.pulse));
      if (entry.statusLabelNode && entry.statusLabelNode.textContent !== statusInfo.label) {
        entry.statusLabelNode.textContent = statusInfo.label;
      }
      entry.sessionBtn.hidden = !task.lastThreadId;
      setButtonLoading(entry.runBtn, isRunning, { busyLabel: "执行中", disabled: isRunning });
      setSwitchState(entry.toggleSwitch, {
        checked: effectiveEnabled,
        disabled: isRunning,
        busy: isToggling,
        ariaLabel: toggleLabel,
      });
      entry.toggleSwitch.title = toggleLabel;
      entry.editBtn.disabled = isRunning;
      entry.removeBtn.disabled = isRunning;

      if (entry.promptNode.textContent !== promptText) entry.promptNode.textContent = promptText;
      entry.promptNode.classList.toggle("is-expanded", isExpanded);
      entry.expandBtn.hidden = !canExpandPrompt;
      entry.expandBtn.textContent = isExpanded ? "收起提示" : "展开完整提示";
      entry.errorBox.hidden = !errorText;
      if (entry.errorTextNode.textContent !== errorText) entry.errorTextNode.textContent = errorText;
      entry.retryBtn.disabled = isRunning;

      if (entry.modelLabel.textContent !== task.model) entry.modelLabel.textContent = task.model;
      entry.effortPill.hidden = !effortText;
      if (entry.effortPill.textContent !== effortText) entry.effortPill.textContent = effortText;
      if (entry.projectLabel.textContent !== projectText) entry.projectLabel.textContent = projectText;
      if (entry.instChip.textContent !== instText) entry.instChip.textContent = instText;
      if (entry.cadenceLabel.textContent !== cadenceText) entry.cadenceLabel.textContent = cadenceText;
      if (entry.nextNode.textContent !== nextText) entry.nextNode.textContent = nextText;
      if (entry.lastNode.textContent !== lastText) entry.lastNode.textContent = lastText;
      entry.lastNode.classList.toggle("is-ok", task.lastRunStatus === "success");
      entry.lastNode.classList.toggle("is-fail", task.lastRunStatus === "failed");

      desired.push(entry.row);
    }

    for (const key of taskNodes.keys()) if (!seen.has(key)) taskNodes.delete(key);
    if (typeof list.insertBefore === "function" && typeof list.removeChild === "function") {
      const keep = new Set(desired);
      for (const child of [...list.children]) if (!keep.has(child)) list.removeChild(child);
      for (let index = 0; index < desired.length; index++) {
        const next = desired[index],
          currentNode = list.children[index] || null;
        if (currentNode !== next) list.insertBefore(next, currentNode);
      }
    } else {
      list.replaceChildren(...desired);
    }
  }

  function renderTaskSkeletons() {
    // 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次无任务读取时渲染 3 张等高整卡纯骨架，不再渲染虚线文字占位块。
    const makeSkelLine = (kind, width) => {
      const node = element("span", `ui-skel-line ui-skel-line--${kind}`);
      if (node.style) node.style.width = width;
      node.setAttribute("aria-hidden", "true");
      return node;
    };
    const makeSkelBox = (width, height, extra = "") => {
      const node = element("span", `ui-skel${extra ? ` ${extra}` : ""}`);
      if (node.style) {
        node.style.width = width;
        node.style.height = height;
      }
      node.setAttribute("aria-hidden", "true");
      return node;
    };
    taskNodes.clear();
    const rows = ["42%", "36%", "46%"].map(titleWidth => {
      const row = element("article", "scheduled-row scheduled-row-skeleton");
      row.setAttribute("aria-hidden", "true");
      const head = element("div", "scheduled-row-head");
      const rowTitle = element("div", "scheduled-row-title");
      rowTitle.append(makeSkelBox("24px", "24px"), makeSkelLine("title", titleWidth), makeSkelBox("56px", "22px", "ui-skel--pill"));
      const controls = element("div", "scheduled-row-actions");
      controls.append(
        makeSkelBox("60px", "32px"),
        makeSkelBox("34px", "20px", "ui-skel--switch"),
        makeSkelBox("var(--control-icon-size, 32px)", "var(--control-icon-size, 32px)"),
        makeSkelBox("var(--control-icon-size, 32px)", "var(--control-icon-size, 32px)"),
      );
      head.append(rowTitle, controls);
      const body = element("div", "scheduled-row-body");
      const prompt = element("p", "scheduled-row-prompt");
      prompt.append(makeSkelLine("sm", "82%"));
      body.append(prompt);
      const meta = element("div", "scheduled-row-meta");
      meta.append(makeSkelLine("sm", "180px"), makeSkelLine("sm", "160px"));
      row.append(head, body, meta);
      return row;
    });
    setListEmptyStage(false);
    list.replaceChildren(...rows);
  }

  async function refreshTasks({ background = false } = {}) {
    if (disposed) return;
    // 遵循 DESIGN.md 第 29 条：手动刷新且已完成首次加载（含已确认的空列表或已有任务）时保留原 DOM 与滚动位置，
    // 仅旋转刷新图标并显示顶部 2px 扫描线；仅首次未加载前渲染等高纯骨架卡片。
    const epoch = ++refreshEpoch;
    const hasLoaded = tasksLoaded || tasks.length > 0;
    const silent = background && hasLoaded;
    if (!silent) {
      refresh.disabled = true;
      listHost.setAttribute("aria-busy", "true");
      if (hasLoaded) {
        refresh.classList?.toggle?.("ui-icon-spinning", true);
        listHost.classList?.toggle?.("is-revalidating", true);
      } else {
        renderTaskSkeletons();
      }
    }
    try {
      const result = await api("/api/read/scheduledTasks", {});
      if (disposed || epoch !== refreshEpoch) return;
      tasks = Array.isArray(result?.tasks) ? result.tasks : [];
      tasksLoaded = true;
      if (editorOpen && editingId) {
        const latest = tasks.find(item => item.id === editingId);
        if (!latest) {
          setEditorStatus("该任务已在后台被删除，继续保存将会失败，请返回列表。", true);
        } else {
          editingTask = latest;
          renderHistoryCard(latest);
          if (latest.status === "running") {
            setEditorStatus("该任务当前正在后台执行，请等待本次运行结束后再保存修改。", true);
          }
        }
      }
      renderInstances(editorOpen ? instanceSelect.value : "");
      renderTasks();
    } catch (error) {
      if (disposed || epoch !== refreshEpoch) return;
      if (!silent && !hasLoaded) {
        taskNodes.clear();
        setListEmptyStage(true);
        list.replaceChildren(
          createStateBlock({
            kind: "error",
            density: "default",
            title: "无法读取定时任务",
            description: error.message,
            actions: [{ label: "重试", variant: "primary", onClick: () => void refreshTasks() }],
            className: "scheduled-error",
          }).root,
        );
      } else {
        notice(error.message, true);
      }
    } finally {
      if (disposed || epoch !== refreshEpoch) return;
      refresh.disabled = false;
      refresh.classList?.toggle?.("ui-icon-spinning", false);
      listHost.classList?.toggle?.("is-revalidating", false);
      listHost.setAttribute("aria-busy", "false");
    }
  }

  async function runTask(task) {
    if (!task || runningTaskIds.has(task.id) || task.status === "running") return;
    runningTaskIds.add(task.id);
    renderTasks();
    try {
      await scheduledAction("/api/action/runScheduledTask", { taskId: task.id });
      notice(`已触发运行「${task.name}」`);
      await refreshTasks({ background: true });
    } catch (error) {
      notice(error.message, true);
      await refreshTasks({ background: true });
    } finally {
      runningTaskIds.delete(task.id);
      if (!disposed) renderTasks();
    }
  }

  async function setTaskEnabled(task, switchInput, explicitEnabled) {
    if (!task || togglingTaskTargets.has(task.id) || task.status === "running") return;
    const nextEnabled = typeof explicitEnabled === "boolean" ? explicitEnabled : !task.enabled;
    // 对已过期或已完成的一次性任务直接开启 Switch 时，引导进入编辑页重设未来时间。
    if (nextEnabled && task.schedule?.kind === "once" && Number(task.schedule?.startAtMs || 0) <= Date.now()) {
      setSwitchState(switchInput, { checked: false });
      openEditor(task, { focusTimeReason: "一次性任务的执行时间已过，请重新设置未来时间后保存启用。" });
      return;
    }
    togglingTaskTargets.set(task.id, nextEnabled);
    setSwitchState(switchInput, { checked: nextEnabled, busy: true });
    try {
      await scheduledAction("/api/action/toggleScheduledTask", { taskId: task.id, enabled: nextEnabled });
      await refreshTasks({ background: true });
    } catch (error) {
      setSwitchState(switchInput, { checked: Boolean(task.enabled), busy: false });
      if (nextEnabled && String(error.message || "").includes("执行时间已过")) {
        openEditor(task, { focusTimeReason: error.message });
      } else {
        notice(error.message, true);
      }
    } finally {
      togglingTaskTargets.delete(task.id);
      if (!disposed) renderTasks();
    }
  }

  async function deleteTask(task) {
    if (!task || task.status === "running") return;
    if (!(await confirmAction("删除定时任务", `删除「${task.name}」？已创建的会话不受影响。`, "删除", true))) return;
    try {
      await scheduledAction("/api/action/deleteScheduledTask", { taskId: task.id });
      expandedPrompts.delete(task.id);
      await refreshTasks({ background: true });
    } catch (error) {
      notice(error.message, true);
    }
  }

  async function initialize() {
    if (disposed) return;
    const hasLoaded = tasksLoaded || tasks.length > 0;
    refresh.disabled = true;
    listHost.setAttribute("aria-busy", "true");
    if (hasLoaded) {
      refresh.classList?.toggle?.("ui-icon-spinning", true);
      listHost.classList?.toggle?.("is-revalidating", true);
    } else {
      renderTaskSkeletons();
    }
    try {
      await loadSessionInstances(true);
      if (disposed) return;
      renderInstances();
      await refreshTasks();
    } catch (error) {
      if (!disposed) {
        refresh.disabled = false;
        refresh.classList?.toggle?.("ui-icon-spinning", false);
        listHost.classList?.toggle?.("is-revalidating", false);
        listHost.setAttribute("aria-busy", "false");
        if (hasLoaded) {
          notice(error.message, true);
        } else {
          taskNodes.clear();
          setListEmptyStage(true);
          list.replaceChildren(
            createStateBlock({
              kind: "error",
              density: "default",
              title: "无法读取定时任务",
              description: error.message,
              actions: [{ label: "重试", variant: "primary", onClick: () => void initialize() }],
              className: "scheduled-error",
            }).root,
          );
        }
      }
    }
  }

  const onWindowKeyDown = event => {
    if (disposed || !editorOpen || event?.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (
      document.querySelector?.(
        "dialog[open], .ui-popup:not([hidden]):not(.ui-menu-closing), .ui-datetime-popover:not([hidden]):not(.ui-menu-closing)",
      )
    )
      return;
    event.preventDefault?.();
    void closeEditorPanel();
  };

  void initialize();
  const refreshOnEvent = () => void refreshTasks({ background: true });
  window.addEventListener("elves-scheduled-tasks-changed", refreshOnEvent);
  window.addEventListener("keydown", onWindowKeyDown);
  const relativeTimer =
    typeof globalThis.setInterval === "function"
      ? globalThis.setInterval(() => {
          if (!disposed && !editorOpen && tasksLoaded && tasks.length) renderTasks();
        }, 60_000)
      : null;

  const dispose = () => {
    disposed = true;
    ++refreshEpoch;
    ++editorEpoch;
    ++modelEpoch;
    ++previewEpoch;
    if (previewTimer) clearTimeout(previewTimer);
    if (relativeTimer) globalThis.clearInterval?.(relativeTimer);
    closeDateTimePicker();
    searchBox.dispose?.();
    window.removeEventListener("elves-scheduled-tasks-changed", refreshOnEvent);
    window.removeEventListener("keydown", onWindowKeyDown);
  };
  dispose.confirmLeave = confirmLeaveEditor;
  return dispose;
}
