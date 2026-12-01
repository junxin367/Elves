// 定时任务页面：任务入口只在 Elves 本机主导航显示，实例选择完成后才加载模型目录。
// 任务实际执行由 Harness 服务端按保存的 instanceId/model 派发，不借用当前会话的模型选择。

import { createButton } from "../ui/button.js";
import { closeDateTimePicker, createDateTimePicker, setDateTimeValue } from "../ui/datetime.js";
import { button, element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { createTextarea, createTextInput } from "../ui/input.js";
import { confirmAction } from "../ui/dialog.js";
import { notice } from "../ui/notice.js";
import { configureModelMenuWidth } from "../ui/menu-parts.js";
import { selectControl, setSelectOptions, setSelectValue } from "../ui/select.js";
import { createStateBlock } from "../ui/state-block.js";
import { formatDateTime as formatUnifiedDateTime, formatDateTimeLocalInput } from "../format.js";
import { api } from "./api.js";
import {
  availableSessionInstances, sessionInstanceEnabled
} from "./session/instances.js";
import { loadSessionInstances } from "./session/instance-catalog.js";

const effortOptions = [
  { value: "none", label: "无" },
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Xhigh" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra" }
];

function requestId() {
  return globalThis.crypto?.randomUUID?.() || `scheduled-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function action(path, payload) {
  const receipt = await api(path, payload, requestId());
  if (receipt?.state && receipt.state !== "completed") {
    throw new Error(receipt.result?.message || "定时任务操作未完成，请重试");
  }
  const result = receipt?.state ? receipt.result : receipt;
  if (result?.ok !== true) throw new Error(result?.message || "定时任务操作失败");
  return result;
}

function formatDateTime(value) {
  return formatUnifiedDateTime(value, { includeSeconds: false, fallback: "未安排" });
}

function toLocalInput(value) {
  return formatDateTimeLocalInput(Number.isFinite(value) ? value : Date.now() + 5 * 60 * 1000);
}

function fromLocalInput(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function scheduledTaskPresets() {
  return [
    { label: "1 小时后", resolve: () => Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000 },
    {
      label: "今天 18:00",
      resolve: () => {
        const next = new Date();
        next.setHours(18, 0, 0, 0);
        return next.getTime();
      }
    },
    {
      label: "明天 09:00",
      resolve: () => {
        const next = new Date();
        next.setDate(next.getDate() + 1);
        next.setHours(9, 0, 0, 0);
        return next.getTime();
      }
    },
    {
      label: "下周一 09:00",
      resolve: () => {
        const next = new Date();
        const delta = (8 - next.getDay()) % 7 || 7;
        next.setDate(next.getDate() + delta);
        next.setHours(9, 0, 0, 0);
        return next.getTime();
      }
    }
  ];
}

function field(label, control, className = "", { interactiveLabel = true } = {}) {
  const wrapper = element(interactiveLabel ? "label" : "div", `scheduled-field ${className}`.trim());
  wrapper.append(element("span", "scheduled-field-label", label), control);
  return wrapper;
}

function instanceLabel(id) {
  return availableSessionInstances().find(instance => instance.id === id)?.label || id || "未知实例";
}

function scheduleLabel(task) {
  const schedule = task.schedule || {};
  if (schedule.kind === "once") return `一次 · ${formatDateTime(schedule.startAtMs)}`;
  if (schedule.kind === "interval") {
    const minutes = Number(schedule.intervalMinutes) || 0;
    const cadence = minutes % 10080 === 0 ? "每周" : minutes % 1440 === 0 ? "每天"
      : minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
    return `${cadence} · 下次 ${formatDateTime(task.nextRunAtMs)}`;
  }
  return `Cron ${schedule.cron || ""} · 下次 ${formatDateTime(task.nextRunAtMs)}`;
}

function statusLabel(task) {
  if (task.status === "completed") return "已完成";
  if (task.status === "paused" || task.enabled === false) return "已暂停";
  if (task.status === "running") return "执行中";
  if (task.status === "error") return "上次失败";
  return "已启用";
}

export function mountScheduledTasksPage(root) {
  let disposed = false;
  let tasks = [];
  let editingId = "";
  let editingEnabled = true;
  let instancesReady = false;
  let modelRows = [];

  root.className = "scheduled-workspace";
  root.replaceChildren();

  const heading = element("header", "scheduled-heading");
  const title = element("div", "scheduled-title");
  title.append(element("h1", "", "定时任务"));
  const refresh = button("", "刷新定时任务", () => void (instancesReady ? refreshTasks() : initialize()), "icon-button");
  refresh.append(icon("retry"));
  title.append(refresh);
  const add = createButton({
    label: "新建任务", accessibleLabel: "新建定时任务", icon: "plus", variant: "primary",
    className: "scheduled-primary-button", onClick: () => openEditor(),
  });
  heading.append(title, add);

  const list = element("section", "scheduled-list");
  list.setAttribute("aria-live", "polite");

  const editor = element("section", "scheduled-editor");
  editor.hidden = true;
  const editorHeading = element("div", "scheduled-editor-heading");
  const editorTitle = element("h2", "", "新建任务");
  const closeEditor = button("", "关闭编辑", () => closeEditorPanel(), "icon-button");
  closeEditor.append(icon("close"));
  editorHeading.append(editorTitle, closeEditor);

  const nameInput = createTextInput({
    type: "text",
    maxLength: 160,
    placeholder: "例如：每日检查 CI",
    ariaLabel: "任务名称",
    className: "scheduled-input",
  });

  const promptInput = createTextarea({
    rows: 6,
    maxLength: 128 * 1024,
    placeholder: "输入每次执行时发送给模型的提示",
    ariaLabel: "执行提示",
    className: "scheduled-textarea",
  });

  const instanceSelect = selectControl("scheduled-instance", "选择会话实例", [], "",
    "scheduled-select", selected => [
      ...(selected?.icon ? [icon(selected.icon)] : []),
      element("span", "select-label", selected?.label || "先选择会话实例")
    ]);
  instanceSelect.selectAllowEmpty = true;
  instanceSelect.disabled = true;

  const modelSelect = selectControl("scheduled-model", "选择请求模型", [], "",
    "scheduled-select", selected => [element("span", "select-label", selected?.label || "先选择实例")]);
  // 任务模型与聊天、设置模型使用同一自动搜索门槛及统一菜单宽度，实例与思考深度仍默认关闭。
  modelSelect.searchMode = "auto";
  configureModelMenuWidth(modelSelect);
  modelSelect.selectSearchPlaceholder = "搜索模型";
  modelSelect.selectSearchLabel = "搜索请求模型";
  modelSelect.selectAllowEmpty = true;
  modelSelect.disabled = true;

  const effortSelect = selectControl("scheduled-effort", "选择思考深度", effortOptions, "",
    "scheduled-select", selected => [element("span", "select-label", selected?.label || "默认")]);
  effortSelect.selectAllowEmpty = true;
  effortSelect.disabled = true;

  const scheduleMode = selectControl("scheduled-mode", "执行计划", [
    { value: "once", label: "一次性" },
    { value: "daily", label: "每天" },
    { value: "weekly", label: "每周" },
    { value: "cron", label: "自定义 Cron" }
  ], "once", "scheduled-select", selected => [element("span", "select-label", selected?.label || "一次性")]);

  // 首次执行时间统一接入公共 ui/datetime.js，与同网格 Select/Input 共用 36px 高度与主题浮层。
  const runAtInput = createDateTimePicker({
    id: "scheduled-run-at",
    label: "首次执行时间",
    mode: "datetime",
    size: "md",
    className: "scheduled-datetime-trigger",
    presets: scheduledTaskPresets(),
  });

  const cronInput = createTextInput({
    type: "text",
    placeholder: "例如：0 9 * * 1-5",
    ariaLabel: "Cron 表达式",
    className: "scheduled-input",
  });
  cronInput.hidden = true;

  // 用户要求日期时间触发器顶部标题不触发组件，改用非交互 div 容器包裹。
  const timeField = field("首次执行", runAtInput, "", { interactiveLabel: false });
  const cronField = field("Cron 表达式", cronInput);
  cronField.hidden = true;

  const status = element("p", "scheduled-editor-status");
  const actions = element("div", "scheduled-editor-actions");
  const cancel = createButton({ label: "取消", accessibleLabel: "取消编辑", variant: "text", onClick: () => closeEditorPanel() });
  const save = createButton({
    label: "保存任务", accessibleLabel: "保存定时任务", variant: "primary",
    className: "primary-button", onClick: () => void saveTask(),
  });
  actions.append(cancel, save);
  editor.append(
    editorHeading,
    element("div", "scheduled-editor-grid", null),
    status,
    actions
  );
  const grid = editor.querySelector(".scheduled-editor-grid");
  grid.append(
    field("任务名称", nameInput, "scheduled-field-wide"),
    field("执行提示", promptInput, "scheduled-field-wide scheduled-field-prompt"),
    field("会话实例", instanceSelect),
    field("请求模型", modelSelect),
    field("思考深度", effortSelect),
    field("执行计划", scheduleMode),
    timeField,
    cronField
  );

  root.append(heading, editor, list);

  function setEditorStatus(message = "", error = false) {
    status.textContent = message;
    status.classList.toggle("error-text", error);
  }

  function renderInstances() {
    const options = availableSessionInstances()
      .filter(instance => instance.ready && sessionInstanceEnabled(instance.id))
      .map(instance => ({
        value: instance.id,
        label: instance.label,
        icon: instance.backend
      }));
    instancesReady = options.length > 0;
    instanceSelect.disabled = !instancesReady;
    setSelectOptions(instanceSelect, options, instanceSelect.value);
    if (!instancesReady) {
      setSelectOptions(modelSelect, [], "");
      modelSelect.disabled = true;
      effortSelect.disabled = true;
    }
  }

  async function loadModelsForInstance(instanceId, selectedModel = "") {
    modelRows = [];
    setSelectOptions(modelSelect, [], "");
    modelSelect.disabled = true;
    effortSelect.disabled = true;
    if (!instanceId || !instancesReady) return;
    setEditorStatus("正在读取模型…");
    try {
      const backend = instanceId.split(":")[0];
      const result = await api("/api/read/models", {
        backend, instanceId, includeAvailable: true
      });
      if (disposed || instanceSelect.value !== instanceId) return;
      modelRows = Array.isArray(result?.data)
        ? result.data.filter(row => row.hiddenByInstance !== true) : [];
      const options = modelRows
        .map(row => ({
          value: row.id || row.model || row.requestModel || "",
          label: row.displayName || row.label || row.id || row.model || "",
          description: row.description || ""
        }))
        .filter(row => row.value && row.label);
      setSelectOptions(modelSelect, options, selectedModel || options[0]?.value || "");
      modelSelect.disabled = options.length === 0;
      syncEfforts(modelSelect.value);
      setEditorStatus(options.length ? "" : "该实例未返回可用模型", !options.length);
    } catch (error) {
      if (!disposed) setEditorStatus(error.message, true);
    }
  }

  function syncEfforts(modelId) {
    const row = modelRows.find(item => (item.id || item.model || item.requestModel) === modelId);
    const supported = Array.isArray(row?.supportedReasoningEfforts)
      ? row.supportedReasoningEfforts.map(item => item.reasoningEffort || item.value).filter(Boolean)
      : [];
    const options = supported.length
      ? effortOptions.filter(option => supported.includes(option.value))
      : [{ value: "", label: "默认" }];
    setSelectOptions(effortSelect, options, effortSelect.value);
    effortSelect.disabled = modelSelect.disabled || options.length === 0;
  }

  instanceSelect.onchange = () => void loadModelsForInstance(instanceSelect.value);
  modelSelect.onchange = () => syncEfforts(modelSelect.value);
  scheduleMode.onchange = () => {
    const custom = scheduleMode.value === "cron";
    if (custom) closeDateTimePicker();
    runAtInput.hidden = custom;
    timeField.hidden = custom;
    cronField.hidden = !custom;
  };

  function openEditor(task = null) {
    editingId = task?.id || "";
    editingEnabled = task?.enabled !== false;
    editorTitle.textContent = task ? "编辑任务" : "新建任务";
    nameInput.value = task?.name || "";
    promptInput.value = task?.prompt || "";
    setEditorStatus("");
    const schedule = task?.schedule || {};
    const interval = Number(schedule.intervalMinutes) || 0;
    const mode = schedule.kind === "once" ? "once"
      : schedule.kind === "cron" ? "cron"
        : interval === 10080 ? "weekly" : interval === 1440 ? "daily" : "once";
    setSelectValue(scheduleMode, mode);
    setDateTimeValue(runAtInput, toLocalInput(schedule.startAtMs || task?.nextRunAtMs));
    cronInput.value = schedule.cron || "";
    scheduleMode.dispatchEvent(new Event("change"));
    editor.hidden = false;
    add.disabled = true;
    void loadEditorState(task);
  }

  async function loadEditorState(task) {
    if (!instancesReady) {
      await loadSessionInstances(true).catch(error => setEditorStatus(error.message, true));
      if (disposed) return;
      renderInstances();
    }
    const instanceId = task?.instanceId || instanceSelect.value || "";
    setSelectValue(instanceSelect, instanceId);
    await loadModelsForInstance(instanceId, task?.model || "");
    if (task?.reasoningEffort) setSelectValue(effortSelect, task.reasoningEffort);
  }

  function closeEditorPanel() {
    closeDateTimePicker();
    editor.hidden = true;
    add.disabled = false;
    editingId = "";
    editingEnabled = true;
    setEditorStatus("");
  }

  function schedulePayload() {
    const mode = scheduleMode.value;
    if (mode === "cron") {
      return {
        kind: "cron",
        cron: cronInput.value.trim(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
      };
    }
    const startAtMs = fromLocalInput(runAtInput.value);
    return {
      kind: mode === "once" ? "once" : "interval",
      startAtMs,
      ...(mode === "once" ? {} : { intervalMinutes: mode === "weekly" ? 10080 : 1440 })
    };
  }

  async function saveTask() {
    const task = {
      ...(editingId ? { taskId: editingId } : {}),
      name: nameInput.value.trim(),
      prompt: promptInput.value,
      instanceId: instanceSelect.value,
      model: modelSelect.value,
      reasoningEffort: effortSelect.value || "",
      schedule: schedulePayload(),
      // 编辑任务必须保留原有暂停状态，启停由单独的任务开关控制。
      enabled: editingId ? editingEnabled : true
    };
    if (!task.name || !task.prompt.trim() || !task.instanceId || !task.model) {
      setEditorStatus("请填写名称、提示，先选择实例，再选择模型。", true);
      return;
    }
    save.disabled = true;
    try {
      const operation = editingId ? "updateScheduledTask" : "createScheduledTask";
      await action(`/api/action/${operation}`, editingId ? { taskId: editingId, task } : { task });
      closeEditorPanel();
      await refreshTasks();
    } catch (error) {
      setEditorStatus(error.message, true);
    } finally {
      save.disabled = false;
    }
  }

  const taskNodes = new Map();
  function renderTasks() {
    if (!tasks.length) {
      taskNodes.clear();
      const empty = createStateBlock({
        kind: "empty",
        density: "default",
        iconName: "clock",
        title: "暂无定时任务",
        description: "新建任务后会显示在这里。",
        className: "scheduled-empty",
      });
      list.replaceChildren(empty.root);
      return;
    }
    // 按任务 id 原位复用定时任务行与操作按钮，后台事件刷新时不销毁正在悬停的按钮节点。
    const desired = [];
    const seen = new Set();
    for (const task of tasks) {
      const key = String(task.id || "");
      const canReuse = !!key && !seen.has(key);
      if (canReuse) seen.add(key);
      let entry = canReuse ? taskNodes.get(key) : null;
      const rowClass = `scheduled-row ${task.status === "error" ? "has-error" : ""}`;
      const statusClass = `scheduled-status status-${task.status}`;
      const statusText = statusLabel(task);
      const instanceMeta = `${instanceLabel(task.instanceId)} · ${task.model}`;
      const scheduleMeta = scheduleLabel(task);
      const promptText = task.prompt.trim();
      const errorText = task.lastError || "";
      const toggleLabel = task.enabled ? "暂停任务" : "启用任务";
      const toggleIconName = task.enabled ? "pause" : "play";
      if (!entry) {
        const current = { task };
        const row = element("article", rowClass);
        const copy = element("div", "scheduled-row-copy");
        const rowTitle = element("div", "scheduled-row-title");
        const nameNode = element("strong", "", task.name);
        const statusNode = element("span", statusClass, statusText);
        rowTitle.append(nameNode, statusNode);
        const meta = element("div", "scheduled-row-meta");
        const instanceNode = element("span", "", instanceMeta);
        const scheduleNode = element("span", "", scheduleMeta);
        meta.append(instanceNode, scheduleNode);
        const promptNode = element("p", "scheduled-row-prompt", promptText);
        const errorNode = element("small", "error-text scheduled-row-error", errorText);
        copy.append(rowTitle, meta, promptNode, ...(errorText ? [errorNode] : []));
        const controls = element("div", "scheduled-row-actions");
        const run = button("", "立即运行", () => void runTask(current.task), "icon-button");
        run.append(icon("play"));
        const toggle = button("", toggleLabel, () => void setTaskEnabled(current.task), "icon-button");
        toggle.append(icon(toggleIconName));
        const edit = button("", "编辑任务", () => openEditor(current.task), "icon-button");
        edit.append(icon("edit"));
        const remove = button("", "删除任务", () => void deleteTask(current.task), "icon-button danger");
        remove.append(icon("trash"));
        controls.append(run, toggle, edit, remove);
        row.append(copy, controls);
        entry = {
          row, copy, nameNode, statusNode, instanceNode, scheduleNode, promptNode, errorNode,
          toggle, toggleIconName, current
        };
        if (canReuse) taskNodes.set(key, entry);
      } else {
        entry.current.task = task;
        if (entry.row.className !== rowClass) entry.row.className = rowClass;
        if (entry.nameNode.textContent !== task.name) entry.nameNode.textContent = task.name;
        if (entry.statusNode.className !== statusClass) entry.statusNode.className = statusClass;
        if (entry.statusNode.textContent !== statusText) entry.statusNode.textContent = statusText;
        if (entry.instanceNode.textContent !== instanceMeta) entry.instanceNode.textContent = instanceMeta;
        if (entry.scheduleNode.textContent !== scheduleMeta) entry.scheduleNode.textContent = scheduleMeta;
        if (entry.promptNode.textContent !== promptText) entry.promptNode.textContent = promptText;
        if (errorText) {
          if (entry.errorNode.textContent !== errorText) entry.errorNode.textContent = errorText;
          if (!entry.copy.contains?.(entry.errorNode)) entry.copy.append(entry.errorNode);
        } else entry.errorNode.remove?.();
        if (entry.toggle.title !== toggleLabel) entry.toggle.title = toggleLabel;
        if (entry.toggle.getAttribute("aria-label") !== toggleLabel) entry.toggle.setAttribute("aria-label", toggleLabel);
        if (entry.toggleIconName !== toggleIconName) {
          entry.toggle.replaceChildren(icon(toggleIconName));
          entry.toggleIconName = toggleIconName;
        }
      }
      desired.push(entry.row);
    }
    for (const key of taskNodes.keys()) if (!seen.has(key)) taskNodes.delete(key);
    if (typeof list.insertBefore === "function" && typeof list.removeChild === "function") {
      const keep = new Set(desired);
      for (const child of [...list.children]) if (!keep.has(child)) list.removeChild(child);
      for (let index = 0; index < desired.length; index++) {
        const next = desired[index], currentNode = list.children[index] || null;
        if (currentNode !== next) list.insertBefore(next, currentNode);
      }
    } else {
      list.replaceChildren(...desired);
    }
  }

  async function refreshTasks({ background = false } = {}) {
    if (disposed) return;
    // 后台事件触发刷新且已有任务列表时保留原 DOM，不闪白为“正在读取”占位也不反复禁用刷新按钮。
    const silent = background && tasks.length > 0;
    if (!silent) {
      refresh.disabled = true;
      taskNodes.clear();
      list.replaceChildren(createStateBlock({
        kind: "loading",
        density: "default",
        description: "正在读取定时任务…",
        className: "scheduled-loading",
      }).root);
    }
    try {
      const result = await api("/api/read/scheduledTasks", {});
      if (disposed) return;
      tasks = Array.isArray(result?.tasks) ? result.tasks : [];
      renderTasks();
    } catch (error) {
      if (disposed) return;
      if (!silent) {
        taskNodes.clear();
        list.replaceChildren(createStateBlock({
          kind: "error",
          density: "default",
          title: "无法读取定时任务",
          description: error.message,
          actions: [{ label: "重试", variant: "primary", onClick: () => void refreshTasks() }],
          className: "scheduled-error",
        }).root);
      } else {
        notice(error.message, true);
      }
    } finally {
      if (disposed) return;
      if (!silent) refresh.disabled = false;
    }
  }

  async function runTask(task) {
    try {
      await action("/api/action/runScheduledTask", { taskId: task.id });
      notice(`已开始运行「${task.name}」`);
      await refreshTasks({ background: true });
    } catch (error) {
      notice(error.message, true);
    }
  }

  async function setTaskEnabled(task) {
    try {
      await action("/api/action/toggleScheduledTask", { taskId: task.id, enabled: !task.enabled });
      await refreshTasks({ background: true });
    } catch (error) {
      notice(error.message, true);
    }
  }

  async function deleteTask(task) {
    if (!await confirmAction("删除定时任务", `将删除「${task.name}」，不会删除已经创建的会话。`, "删除", true)) return;
    try {
      await action("/api/action/deleteScheduledTask", { taskId: task.id });
      await refreshTasks({ background: true });
    } catch (error) {
      notice(error.message, true);
    }
  }

  async function initialize() {
    if (disposed) return;
    refresh.disabled = true;
    taskNodes.clear();
    list.replaceChildren(createStateBlock({
      kind: "loading",
      density: "default",
      description: "正在读取定时任务…",
      className: "scheduled-loading",
    }).root);
    try {
      await loadSessionInstances(true);
      if (disposed) return;
      renderInstances();
      await refreshTasks();
    } catch (error) {
      if (!disposed) {
        refresh.disabled = false;
        taskNodes.clear();
        list.replaceChildren(createStateBlock({
          kind: "error",
          density: "default",
          title: "无法读取定时任务",
          description: error.message,
          actions: [{ label: "重试", variant: "primary", onClick: () => void initialize() }],
          className: "scheduled-error",
        }).root);
      }
    }
  }
  void initialize();
  const refreshOnEvent = () => void refreshTasks({ background: true });
  window.addEventListener("codex-elves-scheduled-tasks-changed", refreshOnEvent);

  return () => {
    disposed = true;
    closeDateTimePicker();
    window.removeEventListener("codex-elves-scheduled-tasks-changed", refreshOnEvent);
    root.replaceChildren();
  };
}
