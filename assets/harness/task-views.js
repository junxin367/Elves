// 后台任务详情和新标签页。只接受所属标签的会话身份；页面关闭或隐藏只取消读取，不停止任务。
import { createButton, setButtonLabel, setButtonLoading } from "./ui/button.js";
import { icon } from "./ui/icons.js";
import { element, button } from "./ui/dom.js";
import { copyText } from "./ui/clipboard.js";
import {
  acquireWorkspaceInertLock,
  clearMobileScreenRoutes,
  enterMobileScreen,
  exitMobileScreen,
  hasTopModalOrPopup,
  releaseWorkspaceInertLock,
  stripRelatedReturnToParent,
  trapMobileScreenTabFocus,
} from "./ui/mobile-screen.js";
import { formatDateTime, formatDurationMs, formatResponsiveDateTimeParts } from "./format.js";

const states = { running: "执行中", completed: "已完成", failed: "失败", stopped: "已停止", cancelled: "已取消", unknown: "状态待核对" };
const ended = s => ["completed", "failed", "stopped", "cancelled"].includes(s);
const title = r =>
  r?.name ||
  r?.command ||
  (/shell|bash|command/.test(r?.kind) ? "后台命令" : /agent/.test(r?.kind) ? "后台子代理" : /monitor/.test(r?.kind) ? "监控" : "后台任务");
// 用户要求任务列表与详情耗时均走同一格式化工具（紧凑英文 d/h/m/s），不添加“耗时”前缀。
const seconds = ms => formatDurationMs(ms, { precision: "seconds", fallback: "" });
const elapsedTime = row =>
  Number.isFinite(row.elapsedMs)
    ? row.elapsedMs
    : Number.isFinite(row.completedAtMs) && Number.isFinite(row.startedAtMs)
      ? row.completedAtMs - row.startedAtMs
      : null;

// ARCH-005 / ARCH-R12：task-views 必须由上层显式注入 core/object-capabilities.js 的 describeTaskObject 与 buildTaskActionDescriptors，
// 不再在 root 层保留离线规则副本。
function normalizeStopReceiptStateForDescriptor(row, stopState) {
  if (stopState?.label === "正在请求停止") return "requesting";
  if (stopState?.label === "已请求停止") return "requested";
  if (stopState?.label === "停止结果待核对") return "unknown";
  return row?.stopRequested === true ? "requested" : "none";
}

function normalizeTaskInputForDescriptor(row, stopState) {
  const r = row && typeof row === "object" ? row : {};
  return {
    ...r,
    canStop: r.canStop === true,
    token: typeof r.token === "string" ? r.token : "",
    stopReceiptState: normalizeStopReceiptStateForDescriptor(r, stopState),
  };
}

export function resolveTaskViewActions(task, env, handlers = {}, { describeTask = null, buildTaskActions = null } = {}) {
  if (typeof describeTask !== "function" || typeof buildTaskActions !== "function") {
    throw new TypeError("task-views 必须显式注入 describeTask 与 buildTaskActions（core/object-capabilities.js）");
  }
  const descriptor = describeTask(task, env);
  const actions = buildTaskActions(task, env, handlers);
  return { descriptor, actions };
}
let detailSequence = 0;
function facts(row, status, started) {
  const line = element("div", "task-facts");
  line.append(element("span", `task-state task-${row.status}`, status || states[row.status] || states.unknown));
  const elapsed = elapsedTime(row);
  if (elapsed !== null && elapsed >= 0) line.append(element("span", "", seconds(elapsed)));
  const stamp = started ? row.startedAtMs : row.completedAtMs;
  const formattedStamp = formatDateTime(stamp);
  if (formattedStamp) line.append(element("time", "", `${formattedStamp}${started ? " 开始" : ""}`));
  if (Number.isInteger(row.exitCode)) line.append(element("span", "", `退出码 ${row.exitCode}`));
  return line;
}

function makeTaskSkelLine(kind, width) {
  const node = element("span", `ui-skel-line ui-skel-line--${kind}`);
  if (node.style) node.style.width = width;
  node.setAttribute("aria-hidden", "true");
  return node;
}
function makeTaskSkelBox(width, height, extra = "") {
  const node = element("span", `ui-skel${extra ? ` ${extra}` : ""}`);
  if (node.style) {
    node.style.width = width;
    if (height) node.style.height = height;
  }
  node.setAttribute("aria-hidden", "true");
  return node;
}
function createTaskDetailSkeleton() {
  // 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次读取任务详情使用整行整块纯骨架，不显示重复的“正在读取…”文字；
  // 骨架节点全部使用独立 task-detail-skeleton-* 类名，不复用正式详情语义类名以免影响查询与状态判定。
  const root = element("div", "task-detail-skeleton");
  root.setAttribute("aria-hidden", "true");
  root.hidden = true;
  const sum = element("div", "task-detail-skeleton-summary");
  const name = element("div", "task-detail-skeleton-name");
  name.append(makeTaskSkelLine("h2", "76%"));
  const meta = element("div", "task-detail-skeleton-meta");
  const factsWrap = element("div", "task-detail-skeleton-facts");
  factsWrap.append(makeTaskSkelBox("52px", "13px"), makeTaskSkelBox("36px", "13px"), makeTaskSkelBox("104px", "13px"));
  const actWrap = element("div", "task-detail-skeleton-action");
  actWrap.append(makeTaskSkelBox("94px", "", "ui-skel--ctrl"));
  meta.append(factsWrap, actWrap);
  sum.append(name, meta);
  const viewer = element("div", "task-detail-skeleton-viewer");
  const toolbar = element("div", "task-detail-skeleton-toolbar");
  const tabs = element("div", "task-detail-skeleton-tabs");
  tabs.append(makeTaskSkelBox("36px", "13px"), makeTaskSkelBox("36px", "13px"));
  toolbar.append(tabs, makeTaskSkelBox("48px", "20px"));
  const pre = element("div", "task-detail-skeleton-pre");
  for (const w of ["82%", "64%", "91%", "54%"]) pre.append(makeTaskSkelBox(w, "12px"));
  viewer.append(toolbar, pre);
  root.append(sum, viewer);
  return root;
}

function mountTaskDetail(section, note, onStop, owned) {
  // 用户确认：原生名称最多两行，PC 不重复显示“任务详情”页头；状态、耗时、开始时间同排，
  // 停止按钮与退出码共用右侧固定槽位，不能被长名称挤压。尺寸与容器断点见 .task-detail 样式。
  const skeleton = createTaskDetailSkeleton();
  const summary = element("div", "task-detail-summary"),
    name = element("h2", "task-detail-name");
  const meta = element("div", "task-detail-meta"),
    left = element("div", "task-detail-facts"),
    right = element("div", "task-detail-action");
  left.tabIndex = 0;
  left.setAttribute("aria-label", "执行信息");
  const status = element("span", "task-state"),
    duration = element("span", "task-detail-duration");
  // 圆形状态边框与居中由独立容器承载，内部勾选图标仅按图形规格设置，不在 .ui-icon 上叠加内边距。
  const statusDot = element("span", "task-detail-state-dot"),
    statusCheck = element("span", "task-detail-state-check"),
    statusText = element("span");
  statusDot.setAttribute("aria-hidden", "true");
  statusCheck.setAttribute("aria-hidden", "true");
  statusCheck.append(icon("check"));
  status.append(statusDot, statusCheck, statusText);
  duration.setAttribute("aria-label", "耗时");
  const separator = () => {
    const node = element("span", "task-detail-separator");
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const durationSeparator = separator(),
    startSeparator = separator(),
    started = element("span", "task-detail-started"),
    stamp = element("time");
  const fullDate = element("span", "task-detail-date"),
    shortDate = element("span", "task-detail-short-date"),
    time = element("span");
  stamp.append(fullDate, shortDate, time);
  started.append(stamp, element("span", "task-detail-start-label", "开始"));
  // 遵循 DESIGN.md 第 30/49 条：停止按钮启用锁宽 Loading，请求停止期间原地转圈不改变宽度、不挤压左侧状态与开始时间。
  const action = createButton({
    label: "停止任务",
    ariaLabel: "停止任务",
    variant: "danger-soft",
    size: "md",
    icon: icon("stop"),
    supportLoading: true,
    className: "task-stop",
    onClick: onStop,
  });
  const exit = element("span", "task-detail-exit"),
    exitLabel = element("span", "task-detail-exit-label", "退出码"),
    exitValue = element("span");
  exit.append(exitLabel, exitValue);
  right.append(action, exit);
  left.append(status, durationSeparator, duration, startSeparator, started);
  meta.append(left, right);
  summary.append(name, meta);

  const viewer = element("div", "task-detail-viewer"),
    toolbar = element("div", "task-detail-toolbar"),
    tabs = element("div", "task-detail-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "任务内容");
  const controls = element("div", "task-detail-controls"),
    content = element("pre", "task-detail-content");
  const contentId = `task-detail-content-${++detailSequence}`;
  content.id = contentId;
  content.tabIndex = 0;
  content.setAttribute("role", "tabpanel");
  const truncated = element("span", "task-detail-truncated", "已截取"),
    tabLabels = new Map(),
    tabButtons = new Map();
  let entries = new Map(),
    selected = null,
    wrapping = true;
  const positions = new Map();
  function remember() {
    if (selected && content.clientHeight > 0)
      positions.set(selected, {
        top: content.scrollTop,
        left: content.scrollLeft,
        following: content.scrollHeight - content.clientHeight - content.scrollTop <= 2,
      });
  }
  function showContent() {
    const entry = entries.get(selected);
    if (!entry) return;
    for (const [key, b] of tabButtons) {
      const active = key === selected;
      b.setAttribute("aria-selected", String(active));
      b.tabIndex = active ? 0 : -1;
    }
    content.setAttribute("aria-labelledby", tabButtons.get(selected).id);
    const text = entry.text || entry.empty;
    // 轮询只更新有变化的原文；每个标签保留阅读位置，上翻阅读时不被新输出拉回底部。
    if (content.textContent !== text) content.textContent = text;
    content.classList.toggle("task-detail-empty", !entry.text);
    const position = positions.get(selected);
    content.scrollTop = selected === "output" && position?.following ? content.scrollHeight : position?.top || 0;
    content.scrollLeft = position?.left || 0;
    copy.disabled = !entry.text;
    copy.title = `复制${entry.label}`;
    copy.setAttribute("aria-label", copy.title);
  }
  function select(key) {
    if (!entries.has(key) || key === selected) return;
    remember();
    selected = key;
    showContent();
  }
  for (const [key, label] of [
    ["output", "输出"],
    ["command", "命令"],
    ["summary", "结果摘要"],
  ]) {
    const b = button("", label, () => select(key), "task-detail-tab"),
      text = element("span", "", label);
    b.id = `${contentId}-${key}`;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", contentId);
    b.append(text);
    if (key === "output") b.append(truncated);
    b.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      const available = [...entries.keys()],
        index = available.indexOf(key);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? available.length - 1
            : (index + (event.key === "ArrowRight" ? 1 : -1) + available.length) % available.length;
      event.preventDefault();
      select(available[next]);
      tabButtons.get(available[next])?.focus();
    });
    tabButtons.set(key, b);
    tabLabels.set(key, text);
    tabs.append(b);
  }
  const wrap = button(
    "",
    "自动换行",
    () => {
      remember();
      wrapping = !wrapping;
      content.classList.toggle("task-detail-no-wrap", !wrapping);
      wrap.setAttribute("aria-pressed", String(wrapping));
      showContent();
    },
    "task-detail-control task-detail-wrap",
  );
  wrap.append(icon("wrapText"));
  wrap.setAttribute("aria-pressed", "true");
  const copy = button(
    "",
    "复制输出",
    () => {
      const text = entries.get(selected)?.text;
      if (owned() && text) void copyText(text);
    },
    "task-detail-control",
  );
  copy.append(icon("copy"), element("span", "", "复制"));
  controls.append(wrap, copy);
  toolbar.append(tabs, controls);
  viewer.append(toolbar, content);
  section.append(skeleton, summary, note, viewer);
  function setLoading(active) {
    skeleton.hidden = !active || !summary.hidden;
  }
  function clear() {
    skeleton.hidden = true;
    summary.hidden = viewer.hidden = true;
    action.hidden = exit.hidden = true;
    setButtonLoading(action, false, { disabled: true });
    name.textContent = name.title = content.textContent = "";
    entries.clear();
    positions.clear();
    selected = null;
    copy.disabled = true;
  }
  clear();
  return {
    clear,
    setLoading,
    remember,
    paint(row, { state, canStop, stopAction = null, output, caption, cut }) {
      skeleton.hidden = true;
      summary.hidden = viewer.hidden = false;
      name.textContent = title(row);
      name.title = title(row);
      status.className = `task-state task-${Object.hasOwn(states, row.status) ? row.status : "unknown"}`;
      // 停止请求回执不能覆盖原生状态；自然完成仍是“已完成”，不能显示为“已停止”。
      statusText.textContent = states[row.status] || states.unknown;
      statusCheck.hidden = row.status !== "completed";
      statusDot.hidden = row.status === "completed";
      const elapsed = elapsedTime(row);
      duration.hidden = durationSeparator.hidden = elapsed === null || elapsed < 0;
      duration.textContent = duration.hidden ? "" : seconds(elapsed);
      duration.title = duration.hidden ? "" : `耗时 ${duration.textContent}`;
      // 保留按面板宽度的三档响应式时间展示，统一为 YYYY-MM-DD HH:mm:ss / MM-DD HH:mm:ss / HH:mm:ss。
      const parts = formatResponsiveDateTimeParts(row.startedAtMs),
        valid = !!parts;
      started.hidden = startSeparator.hidden = !valid;
      if (valid) {
        fullDate.textContent = parts.fullDate;
        shortDate.textContent = parts.shortDate;
        time.textContent = parts.time;
        stamp.dateTime = parts.iso;
        stamp.title = parts.full;
        stamp.setAttribute("aria-label", parts.full);
      } else {
        fullDate.textContent = shortDate.textContent = time.textContent = "";
        stamp.removeAttribute("datetime");
        stamp.removeAttribute("aria-label");
        stamp.title = "";
      }
      left.title = [status.textContent, duration.textContent, valid ? `${stamp.title} 开始` : ""].filter(Boolean).join(" | ");
      const requested = !ended(row.status) && (state || row.stopRequested);
      const hasStopAction = stopAction ? true : !ended(row.status) && (canStop || requested);
      action.hidden = !hasStopAction;
      const accessibleLabel = state?.label || (row.stopRequested ? "已请求停止" : stopAction?.label || "停止任务");
      const requestingStop = stopAction ? stopAction.loading === true : state?.label === "正在请求停止";
      const stopDisabled = stopAction ? stopAction.disabled === true : !canStop || !!requested;
      const displayLabel = stopAction?.label || (accessibleLabel === "停止结果待核对" ? "结果待确认" : accessibleLabel);
      if (requestingStop) {
        setButtonLabel(action, "停止任务");
        setButtonLoading(action, true, { busyLabel: accessibleLabel, disabled: true });
      } else {
        setButtonLabel(action, displayLabel);
        setButtonLoading(action, false, { disabled: stopDisabled });
      }
      action.title = accessibleLabel;
      action.setAttribute("aria-label", accessibleLabel);
      exit.hidden = !ended(row.status) || !Number.isInteger(row.exitCode);
      exitValue.textContent = exit.hidden ? "" : String(row.exitCode);
      exit.title = exit.hidden ? "" : `退出码 ${row.exitCode}`;
      exit.setAttribute("aria-label", exit.title);
      exitLabel.hidden = exitValue.textContent.length > 6;
      entries = new Map([
        [
          "output",
          { label: caption, text: typeof output === "string" ? output : "", empty: row.outputPending ? "正在读取输出…" : "暂无输出" },
        ],
      ]);
      if (typeof row.command === "string" && row.command.length) entries.set("command", { label: "命令", text: row.command });
      if (typeof row.summary === "string" && row.summary.length && row.summary !== output)
        entries.set("summary", { label: "结果摘要", text: row.summary });
      if (!entries.has(selected))
        selected = entries.get("output").text
          ? "output"
          : entries.has("summary")
            ? "summary"
            : entries.has("command")
              ? "command"
              : "output";
      for (const [key, b] of tabButtons) {
        b.hidden = !entries.has(key);
        if (!b.hidden) {
          tabLabels.get(key).textContent = entries.get(key).label;
          b.title = entries.get(key).label;
          b.setAttribute("aria-label", `${b.title}${key === "output" && cut ? "（已截取）" : ""}`);
        }
      }
      truncated.hidden = !cut;
      showContent();
    },
  };
}

export function mountTaskLauncher(host, context, choose) {
  // 用户要求新标签页入口卡片设置最小/最大尺寸，整体水平居中、卡片内容左对齐，上下按 4/6 线居中展示；
  // 外层 .task-launcher 承担 4/6 纵向网格与水平居中，内层 .task-launcher-content 约束卡片区最大宽度并与标题左缘对齐。
  const section = element("div", "task-launcher"),
    content = element("div", "task-launcher-content"),
    grid = element("div", "task-launcher-grid");
  content.append(element("h2", "", "打开"), grid);
  section.append(content);
  host.append(section);
  // 用户要求将原“任务记录”统一改名为“后台任务”，并在新标签页补充“子智能体”入口凑齐 3×2 网格（与会话菜单、标签名、手机页头保持一致）。
  const actions = [
    ["changes", "查看变更", "fileChange"],
    ["files", "浏览文件", "folder"],
    ["side", "创建侧边会话", "chat"],
    ["subagents", "子智能体", "subagents"],
    ["records", "后台任务", "recent"],
    ["terminal", "终端", "terminal"],
  ];
  const buttons = actions.map(([id, name, symbol]) => {
    const b = button(
      "",
      name,
      () => {
        if (!b.disabled) choose(id);
      },
      "task-launcher-action",
    );
    const status = element("small", "");
    const head = element("span", "task-launcher-action-head");
    head.append(icon(symbol), status);
    b.append(head, element("span", "", name));
    grid.append(b);
    return { id, name, b, status };
  });
  function update() {
    const c = context();
    for (const { id, name, b, status } of buttons) {
      const reason =
        id === "terminal"
          ? "待接入"
          : id === "side"
            ? c.canCreateSide
              ? ""
              : "当前会话不可创建侧边会话"
            : id === "subagents"
              ? !c.threadId || c.creating || c.relatedViewKind
                ? "当前没有可查看的会话"
                : c.subagentsPending
                  ? "正在读取会话能力"
                  : c.subagentsCapabilityUnknown
                    ? c.connected === false
                      ? "当前离线，子智能体能力待核对"
                      : "会话读取失败，子智能体能力待核对"
                    : c.subagentsEnabled === false
                      ? "当前会话不支持子智能体"
                      : ""
              : id === "records"
                ? !c.threadId || c.taskScopeSupported === false
                  ? "当前没有可查看的会话"
                  : ""
                : !c.threadId && !c.projectId
                  ? "请先选择项目或会话"
                  : "";
      b.disabled = !!reason;
      b.title = reason ? `${name}：${reason}` : name;
      status.textContent = id === "terminal" ? reason : "";
    }
  }
  return {
    open: update,
    updateContext: update,
    setVisible(visible) {
      if (visible) update();
    },
    dispose() {
      section.remove();
    },
  };
}

export function mountTaskView(host, { item, getContext, read, stop, pending, openTask, describeTask = null, buildTaskActions = null }) {
  const id = getContext().threadId,
    task = item.taskId,
    isDetail = !!task;
  const section = element("div", isDetail ? "task-view task-detail" : "task-view"),
    body = element("div", "task-view-body");
  const note = element("p", "task-view-note muted");
  note.setAttribute("role", "status");
  const detail = isDetail ? mountTaskDetail(section, note, () => void stopOne(), owned) : null;
  let headingStatus = null;
  if (!isDetail) {
    const heading = element("div", "task-view-heading");
    headingStatus = element("span", "task-heading-status");
    headingStatus.setAttribute("aria-hidden", "true");
    const headingComet = element("span", "ui-mini-spinner");
    headingComet.append(icon("sessionActive"));
    headingStatus.append(headingComet);
    heading.append(element("h2", "", "后台任务"), headingStatus);
    section.append(heading, note, body);
  }
  host.append(section);
  note.hidden = true;
  let visible = false,
    disposed = false,
    controller = null,
    timer = null,
    epoch = 0,
    latest = null,
    signature = null,
    inFlight = false,
    hasRecords = false;
  let liveOutput = null,
    lastScope = null,
    lastIdentity = null,
    readFailed = false,
    readReason = "",
    stopFailure = "";
  const recordNodes = new Map();
  const scope = () => {
    const c = getContext();
    return JSON.stringify([c.deviceId, c.cacheScope, c.threadId, c.connectionVersion]);
  };
  function owned() {
    return !disposed && visible && !document.hidden && getContext().threadId === id;
  }
  function resolveDetailTaskActions(row = latest) {
    if (!row) return { descriptor: null, actions: [], stopAction: null };
    const c = getContext();
    const stopState = pending.get(key());
    const taskInput = normalizeTaskInputForDescriptor(row, stopState);
    const taskEnv = {
      readOnly: Boolean(c.readOnly),
      connected: c.connected === true,
      sessionAvailable: owned() && scope() === lastIdentity,
      readFailed: Boolean(readFailed || readReason),
      readReason,
      supportsStop: typeof stop === "function",
      supportsRetry: false,
      supportsOpenDetail: false,
    };
    const resolved = resolveTaskViewActions(
      taskInput,
      taskEnv,
      { onStop: typeof stop === "function" ? () => void stopOne() : null },
      { describeTask, buildTaskActions },
    );
    return {
      ...resolved,
      stopAction: resolved.actions.find(entry => entry.value === "stop") || null,
    };
  }
  function writable() {
    const { stopAction } = resolveDetailTaskActions(latest);
    return Boolean(stopAction && !stopAction.disabled);
  }
  function key() {
    return JSON.stringify([id, task, latest?.token]);
  }
  function noteText(s) {
    const text = s || "";
    if (note.textContent !== text) note.textContent = text;
    note.hidden = !text;
  }
  function setHeadingSync(active) {
    headingStatus?.classList?.toggle?.("is-visible", Boolean(active));
  }
  function showRecordSkeleton() {
    if (isDetail || hasRecords || body.children.length) return;
    // 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次读取渲染 4 张与 .task-record 严格等高的纯骨架卡，不在顶部插“正在读取…”顶推列表。
    for (const width of ["72%", "84%", "64%", "56%"]) {
      const card = element("div", "task-record-skeleton");
      card.setAttribute("aria-hidden", "true");
      const titleLine = element("div", "task-record-skeleton-title");
      titleLine.append(makeTaskSkelBox("14px", "14px"), makeTaskSkelBox(width, "13px"));
      const factsLine = element("div", "task-record-skeleton-facts");
      factsLine.append(makeTaskSkelBox("42px", "11px"), makeTaskSkelBox("28px", "11px"), makeTaskSkelBox("58px", "11px"));
      card.append(titleLine, factsLine);
      body.append(card);
    }
  }
  function schedule(ms) {
    clearTimeout(timer);
    if (owned()) timer = setTimeout(refresh, ms);
  }
  function clearRecords() {
    recordNodes.clear();
    body.replaceChildren();
  }
  function message(text) {
    recordNodes.clear();
    body.replaceChildren(element("p", "task-view-note", text));
  }
  function paint(row) {
    const state = pending.get(key());
    // 原始输出与摘要独立；实时读取失败或任务刚结束时保留最后成功读到的输出，绝不把它标成最终 stdout。
    if (!readFailed && row.outputKind === "live" && typeof row.output === "string")
      liveOutput = { text: row.output, truncated: row.outputTruncated };
    const hasOutput = typeof row.output === "string";
    const output = hasOutput ? row.output : liveOutput?.text;
    const live =
      !readFailed &&
      !readReason &&
      !row.outputError &&
      getContext().connected === true &&
      row.status === "running" &&
      row.outputKind === "live";
    const caption = live ? "实时输出" : hasOutput && row.outputKind === "final" ? "输出" : output !== undefined ? "最近输出" : "输出";
    const { stopAction } = resolveDetailTaskActions(row);
    // 在错误提示或名称改变可用高度前记录阅读位置，避免提示出现时误判用户已离开输出底部。
    detail?.remember();
    noteText([readReason, row.outputError, !ended(row.status) && state?.error, stopFailure].filter(Boolean).join("\n"));
    detail?.paint(row, {
      state,
      canStop: Boolean(stopAction && !stopAction.disabled),
      stopAction,
      output,
      caption,
      cut: hasOutput ? row.outputTruncated === true : liveOutput?.truncated === true,
    });
  }
  function unavailable(reason) {
    readFailed = true;
    readReason = reason;
    setHeadingSync(false);
    detail?.setLoading(false);
    if (isDetail) {
      signature = null;
      if (latest) {
        if (!ended(latest.status)) latest = { ...latest, status: "unknown", canStop: false, outputKind: "recent" };
        paint(latest);
      } else noteText(reason);
    } else {
      // 记录列表读取失败时保留已展示节点与签名，恢复成功且数据未变时不重建按钮，避免 hover 闪烁；仅清理尚未填充真实数据的首读骨架。
      if (!hasRecords) clearRecords();
      noteText(reason);
    }
  }
  function updateRecordButton(entry, r) {
    const label = title(r);
    entry.name = label;
    entry.button.title = label;
    entry.button.setAttribute("aria-label", label);
    // 用户要求任务记录列表固定等高、标题超出省略不全部展开：.task-record-name 负责单行截断，完整命令仍保留在 title / aria-label 与任务详情页。
    const line = element("span", "task-record-title");
    line.append(icon("terminal"), element("span", "task-record-name", label));
    entry.button.replaceChildren(line, facts(r, null, false));
  }
  function records(rows, reason) {
    noteText(reason);
    if (!rows.length) {
      recordNodes.clear();
      if (!reason) {
        const emptyNote = body.children.length === 1 && body.children[0].classList?.contains("task-view-note") ? body.children[0] : null;
        if (!emptyNote || emptyNote.textContent !== "暂无已确认的结束记录") message("暂无已确认的结束记录");
      } else if (body.children.length) {
        body.replaceChildren();
      }
      return;
    }
    const nextIds = new Set(rows.map(r => r.id));
    for (const [recordId, entry] of recordNodes) {
      if (!nextIds.has(recordId)) {
        entry.button.remove();
        recordNodes.delete(recordId);
      }
    }
    for (const child of [...body.children]) {
      if (!child.classList?.contains("task-record")) child.remove();
    }
    // 用户反馈任务记录 hover 高亮重复闪 2 次：按原生任务 id 原位复用 .task-record 按钮，
    // 内容与位置未变的节点不销毁也不重插 DOM，避免打断悬停态并重放按钮 150ms 背景过渡。
    const seen = new Set();
    let position = 0;
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const rowSig = JSON.stringify([r.status, title(r), elapsedTime(r), r.completedAtMs, r.exitCode]);
      let entry = recordNodes.get(r.id);
      if (!entry) {
        const nextEntry = { name: title(r), row: r, rowSig, button: null };
        nextEntry.button = button(
          "",
          nextEntry.name,
          () => {
            if (!owned()) return;
            const { actions } = resolveTaskViewActions(
              normalizeTaskInputForDescriptor(nextEntry.row, null),
              { supportsOpenDetail: true, supportsStop: false, supportsRetry: false, supportsCopyOutput: false },
              { onOpenDetail: () => openTask({ id: nextEntry.row.id, name: nextEntry.name }) },
              { describeTask, buildTaskActions },
            );
            const openAction = actions.find(a => a.value === "openDetail");
            if (openAction && !openAction.disabled) openAction.action?.();
          },
          "task-record",
        );
        updateRecordButton(nextEntry, r);
        recordNodes.set(r.id, nextEntry);
        entry = nextEntry;
      } else if (entry.rowSig !== rowSig) {
        entry.row = r;
        entry.rowSig = rowSig;
        updateRecordButton(entry, r);
      }
      const current = body.children[position];
      if (current !== entry.button) {
        if (current) body.insertBefore(entry.button, current);
        else body.append(entry.button);
      }
      position += 1;
    }
  }
  async function refresh() {
    if (!owned() || inFlight) return;
    clearTimeout(timer);
    timer = null;
    if (getContext().connected === false) {
      unavailable("连接已断开，任务状态待核对");
      return;
    }
    if (!id || typeof read !== "function") {
      noteText("当前会话无法读取后台任务");
      return;
    }
    const seq = ++epoch,
      identity = scope();
    const abort = (controller = new AbortController());
    inFlight = true;
    // 用户要求：首次无数据读取使用等高纯骨架（不再在顶部插入“正在读取…”顶推列表）；已有列表静默同步仅展示标题栏右侧微旋转环。
    if (isDetail) {
      if (!latest && signature === null) {
        noteText("");
        detail?.setLoading(true);
      }
    } else if (!hasRecords && signature === null) {
      noteText("");
      showRecordSkeleton();
    } else if (hasRecords) {
      setHeadingSync(true);
    }
    try {
      const r = await read(
        isDetail ? "backgroundTaskDetail" : "backgroundTaskRecords",
        { threadId: id, ...(task ? { taskId: task } : {}) },
        abort.signal,
      );
      if (!owned() || epoch !== seq || scope() !== identity) return;
      if (
        r?.ok !== true ||
        r.threadId !== id ||
        (isDetail && (r.taskId !== task || (r.task != null && r.task.id !== task))) ||
        (!isDetail && (!Array.isArray(r.records) || r.records.some(x => !x?.id || !ended(x.status))))
      )
        throw Error("后台任务响应身份或内容无效");
      if (r.supported === false) {
        // 旧 Codex 终端记录缺少转后台证据；刷新或升级后清除页面旧结果和停止入口，不删除原会话历史。
        latest = null;
        liveOutput = null;
        hasRecords = false;
        signature = null;
        readFailed = true;
        stopFailure = "";
        detail?.clear();
        clearRecords();
        noteText(r.reason || "当前实例不支持后台任务");
        return;
      }
      if (isDetail) {
        const row = r.task;
        if (!row) {
          unavailable(r.reason || "未取得此任务的原生状态");
          schedule(4500);
          return;
        }
        readFailed = false;
        readReason = r.reason || "";
        if (latest?.token && row.token && latest.token !== row.token) {
          liveOutput = null;
          stopFailure = "";
          detail.clear();
        }
        const oldKey = key();
        latest = row;
        if (ended(row.status)) {
          pending.delete(oldKey);
          pending.delete(key());
          stopFailure = "";
        }
        const sig = JSON.stringify([row, pending.get(key()), getContext().readOnly, r.reason]);
        if (signature !== sig) {
          signature = sig;
          paint(row);
        }
        if (!ended(row.status) || row.outputPending) schedule(row.outputPending ? 1000 : row.status === "running" ? 2000 : 4500);
      } else {
        readFailed = false;
        readReason = r.reason || "";
        const sig = JSON.stringify([r.records, r.reason]);
        if (sig !== signature) {
          signature = sig;
          records(r.records, r.reason);
        } else noteText(r.reason);
        hasRecords = true;
        schedule(6000);
      }
    } catch (error) {
      if (!owned() || seq !== epoch || abort.signal.aborted) return;
      unavailable(error.message || "任务读取失败");
      schedule(5500);
    } finally {
      if (seq === epoch) {
        inFlight = false;
        controller = null;
        setHeadingSync(false);
      }
    }
  }
  async function stopOne() {
    if (!writable() || !stop || pending.has(key())) return;
    const k = key(),
      token = latest.token,
      identity = scope(),
      marker = { label: "正在请求停止" };
    pending.set(k, marker);
    stopFailure = "";
    signature = null;
    paint(latest);
    try {
      const r = await stop({ threadId: id, taskId: task, token });
      // 自然结束、身份变化或另一视图已核对终态后，迟到停止回执不能重建按钮或污染新会话。
      if (scope() !== identity || pending.get(k) !== marker) return;
      if (r?.ok !== true || r.threadId !== id || r.taskId !== task || r.status !== "requested") throw Error("停止结果待核对");
      marker.label = "已请求停止";
    } catch (e) {
      if (scope() !== identity || pending.get(k) !== marker) return;
      if (e.notSubmitted === true || (!e.outcomeUnknown && (e.operationState === "failed" || [400, 403, 404, 409].includes(e.code)))) {
        pending.delete(k);
        stopFailure = e.message || "停止请求失败";
      } else {
        marker.label = "停止结果待核对";
        marker.error = e.message || "停止结果待核对";
      }
    }
    if (owned() && scope() === identity && latest?.token === token) {
      signature = null;
      paint(latest);
      void refresh();
    }
  }
  function pause() {
    ++epoch;
    controller?.abort();
    controller = null;
    inFlight = false;
    setHeadingSync(false);
    clearTimeout(timer);
    timer = null;
  }
  function updateContext() {
    const s = scope(),
      c = getContext();
    // 记录列表为纯只读视图，不依赖 c.readOnly；同一会话与连接代次切回可见或重连恢复时保留签名和既有行节点，
    // 避免反复清空 signature 引发“正在读取…”闪现与整批重建。切换会话或连接代次时仍彻底清理旧数据。
    const next = isDetail ? JSON.stringify([s, c.connected, c.readOnly]) : JSON.stringify([s, c.connected]);
    if (lastScope !== next) {
      const identityChanged = lastIdentity !== null && lastIdentity !== s;
      lastScope = next;
      pause();
      readFailed = true;
      if (isDetail || identityChanged) signature = null;
      if (identityChanged) {
        liveOutput = null;
        latest = null;
        hasRecords = false;
        stopFailure = "";
        readReason = "";
        detail?.clear();
        clearRecords();
        noteText("");
      }
      lastIdentity = s;
      if (latest) paint(latest);
      if (owned()) void refresh();
    }
  }
  function visibility() {
    pause();
    if (owned()) void refresh();
  }
  document.addEventListener("visibilitychange", visibility);
  return {
    open() {
      if (owned() && !inFlight) void refresh();
    },
    updateContext,
    setVisible(v) {
      if (v === visible) return;
      visible = v;
      pause();
      if (v) {
        lastScope = null;
        updateContext();
      }
    },
    dispose() {
      disposed = true;
      pause();
      document.removeEventListener("visibilitychange", visibility);
      section.remove();
    },
  };
}

export function mountMobileTaskView(workspace, options) {
  // 手机沿用整页与系统返回；返回记录列表或关闭页面不发送任何任务控制。
  // 用户要求（2026-12-09）：手机端后台任务与文件/变更等整页统一 220ms 右滑进入 / 165ms（75%，不低于 150ms）右滑退出动效，
  // 列表进入任务详情采用双层独立 .session-tools-screen 滑入/滑出并保留底层列表滚动位置；仅针对手机端，不影响 PC 多标签页。
  const owner = crypto.randomUUID?.() || `task-${Math.random()}`,
    route = "elvesTaskView";
  const lockOwner = Symbol("mobile-task-view");
  const entries = [];
  const exitingEntries = new Set();
  let closing = false,
    gone = false,
    backPending = false,
    closeExitHandle = null,
    pendingRestoreFocus = false;

  acquireWorkspaceInertLock(workspace, lockOwner);
  options.onOverlayChange?.(true);

  function resetBackPending() {
    if (!backPending) return;
    backPending = false;
    const top = entries.at(-1);
    if (top) {
      top.panel.inert = false;
      top.backButton.disabled = false;
    }
  }

  function flushExitingEntries() {
    for (const handle of [...exitingEntries]) handle.flush();
    exitingEntries.clear();
  }

  function createLayer(item, nested) {
    const panel = element("section", nested ? "session-tools-screen task-mobile task-mobile-detail" : "session-tools-screen task-mobile");
    const head = element("header", "session-tools-heading");
    // 手机只保留“任务详情”或“后台任务”和返回；原生名称在内容区，不能挤压外层返回按钮。
    const label = element("h1", "", item.taskId ? "任务详情" : "后台任务");
    const backButton = createButton({
      label: "返回",
      ariaLabel: "返回",
      variant: "text",
      size: "md",
      className: "session-tools-back",
      onClick: back,
    });
    head.append(label, backButton);
    const body = element("div", "task-mobile-body");
    panel.append(head, body);
    const view = mountTaskView(body, { ...options, item, openTask: t => open({ kind: "task", taskId: t.id, title: t.name }) });
    return { item, panel, label, backButton, body, view };
  }

  function detachListeners() {
    window.removeEventListener("popstate", pop);
    window.removeEventListener("elves-native-back", native);
    document.removeEventListener("keydown", onKeyDown, true);
  }

  function clearHistoryRoute() {
    if (history.state?.[route]?.owner === owner) {
      const nextState = stripRelatedReturnToParent({ ...history.state });
      delete nextState[route];
      try {
        history.replaceState(nextState, "", location.href);
      } catch {}
    }
  }

  function finalize() {
    if (gone) return;
    gone = true;
    closing = false;
    closeExitHandle = null;
    detachListeners();
    flushExitingEntries();
    while (entries.length) {
      const entry = entries.pop();
      entry.view?.dispose?.();
      entry.panel.remove?.();
    }
    releaseWorkspaceInertLock(lockOwner);
    clearHistoryRoute();
    options.onOverlayChange?.(false);
    options.onClose?.({ restoreFocus: pendingRestoreFocus });
  }

  function close({ restoreFocus = false, animate = false } = {}) {
    if (gone) return;
    if (closing) {
      if (!animate) {
        pendingRestoreFocus = Boolean(restoreFocus);
        closeExitHandle?.flush?.();
      }
      return;
    }
    closing = true;
    pendingRestoreFocus = Boolean(restoreFocus);
    detachListeners();
    flushExitingEntries();
    const topEntry = entries.pop();
    while (entries.length) {
      const lower = entries.pop();
      lower.view?.dispose?.();
      lower.panel.remove?.();
    }
    if (!topEntry || !animate) {
      topEntry?.view?.dispose?.();
      topEntry?.panel?.remove?.();
      finalize();
      return;
    }
    topEntry.view?.setVisible?.(false);
    closeExitHandle = exitMobileScreen(topEntry.panel, {
      animate: true,
      remove: true,
      onFinish: () => {
        topEntry.view?.dispose?.();
        finalize();
      },
    });
  }

  function popToDepth(targetDepth, { animate = true } = {}) {
    if (gone || closing) return;
    if (targetDepth <= 0) {
      close({ restoreFocus: true, animate });
      return;
    }
    if (targetDepth >= entries.length) return;
    flushExitingEntries();
    const removed = [];
    while (entries.length > targetDepth) removed.push(entries.pop());
    const topRemoved = removed[0];
    for (let i = 1; i < removed.length; i++) {
      removed[i].view?.dispose?.();
      removed[i].panel.remove?.();
    }
    const nextTop = entries.at(-1);
    if (nextTop) {
      nextTop.panel.inert = false;
      nextTop.view?.setVisible?.(true);
      nextTop.backButton.focus?.({ preventScroll: true });
    }
    if (topRemoved) {
      topRemoved.view?.setVisible?.(false);
      let handle = null;
      handle = exitMobileScreen(topRemoved.panel, {
        animate,
        remove: true,
        onFinish: () => {
          if (handle) exitingEntries.delete(handle);
          topRemoved.view?.dispose?.();
        },
      });
      if (handle.active) exitingEntries.add(handle);
    }
  }

  function open(item, { recordHistory = true } = {}) {
    if (gone || closing) return;
    resetBackPending();
    flushExitingEntries();
    const prev = entries.at(-1);
    if (prev) {
      prev.panel.inert = true;
      prev.view?.setVisible?.(false);
    }
    const entry = createLayer(item, entries.length > 0);
    entries.push(entry);
    if (recordHistory) {
      const state = clearMobileScreenRoutes(history.state);
      const routeItem =
        item && typeof item === "object"
          ? {
              kind: item.kind || (item.taskId ? "task" : "records"),
              ...(item.taskId ? { taskId: item.taskId } : {}),
              ...(item.title ? { title: item.title } : {}),
            }
          : null;
      state[route] = { owner, depth: entries.length, ...(routeItem ? { item: routeItem } : {}) };
      history.pushState(state, "");
    }
    workspace.append(entry.panel);
    entry.view.setVisible(true);
    enterMobileScreen(entry.panel, { animate: true });
    entry.backButton.focus?.({ preventScroll: true });
  }

  function back() {
    if (gone || closing || backPending) return;
    if (history.state?.[route]?.owner === owner) {
      // 同步防重入锁：异步 popstate 未到达前阻止快速连点返回/连按 Esc 多次 history.back() 穿透主会话。
      backPending = true;
      const top = entries.at(-1);
      if (top) {
        top.panel.inert = true;
        top.backButton.disabled = true;
      }
      try {
        history.back();
      } catch {
        resetBackPending();
      }
    } else if (entries.length > 1) popToDepth(entries.length - 1, { animate: true });
    else close({ restoreFocus: true, animate: true });
  }

  function pop(e) {
    if (gone || closing) return;
    resetBackPending();
    const target = e.state?.[route];
    const targetDepth = target?.owner === owner ? Math.max(0, Number(target.depth) || 0) : 0;
    if (targetDepth > entries.length) {
      if (target?.item) {
        open(target.item, { recordHistory: false });
      } else {
        const nextState = { ...(history.state || {}) };
        nextState[route] = { ...target, depth: entries.length };
        try {
          history.replaceState(nextState, "", location.href);
        } catch {}
      }
      return;
    }
    popToDepth(targetDepth, { animate: true });
  }

  function native(e) {
    if (gone || closing || backPending || e.defaultPrevented || hasTopModalOrPopup()) return;
    e.preventDefault();
    back();
  }

  function onKeyDown(e) {
    if (gone || closing || backPending || e.defaultPrevented || hasTopModalOrPopup()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      back();
      return;
    }
    if (e.key === "Tab") {
      const top = entries.at(-1);
      if (top) trapMobileScreenTabFocus(top.panel, e);
    }
  }

  function dispose({ restoreFocus = false } = {}) {
    close({ restoreFocus, animate: false });
  }

  window.addEventListener("popstate", pop);
  window.addEventListener("elves-native-back", native);
  document.addEventListener("keydown", onKeyDown, true);
  return {
    open,
    back,
    dispose,
    isClosing: () => closing,
    updateContext() {
      if (!gone && !closing) entries.at(-1)?.view?.updateContext?.();
    },
  };
}
