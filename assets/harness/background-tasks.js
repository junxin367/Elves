// 后台任务只读展示：只接受当前会话的原生任务快照，不从普通工具、旧历史或计时器推断运行状态。

const taskKinds = {
  shell: { label: "后台命令", icon: "terminal" },
  monitor: { label: "监控", icon: "eye" },
  agent: { label: "后台子代理", icon: "model" },
  task: { label: "后台任务", icon: "queue" },
};

/**
 * 将后台任务或子智能体的原始类型字符串归一化为标准枚举值。
 *
 * @param {unknown} value
 * @param {{ allowSubagent?: boolean, matchCommand?: boolean }} [options]
 * @returns {"shell" | "monitor" | "agent" | "subagent" | "task"}
 */
export function normalizeBackgroundTaskKind(value, { allowSubagent = false, matchCommand = false } = {}) {
  const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (allowSubagent && kind === "subagent") return "subagent";
  if (matchCommand ? /shell|bash|command/.test(kind) : /bash|shell/.test(kind)) return "shell";
  if (/monitor/.test(kind)) return "monitor";
  if (/agent/.test(kind)) return "agent";
  return "task";
}

export function normalizeBackgroundTasks(items, summary = "") {
  if (Array.isArray(items)) {
    const seen = new Set();
    return items.flatMap(item => {
      if (
        !item ||
        typeof item.id !== "string" ||
        !item.id.trim() ||
        seen.has(item.id) ||
        (item.status != null && item.status !== "running") ||
        item.ambient === true
      )
        return [];
      seen.add(item.id);
      const kind = normalizeBackgroundTaskKind(item.kind),
        fallback = taskKinds[kind];
      return [
        {
          id: item.id,
          kind,
          icon: fallback.icon,
          count: 1,
          name: typeof item.name === "string" && item.name.trim() ? item.name : fallback.label,
          elapsedMs: Number.isFinite(item.elapsedMs) && item.elapsedMs >= 0 ? item.elapsedMs : null,
        },
      ];
    });
  }
  // 仍在运行的旧 Claude 宿主可能只有数量摘要；保留已知数量与类型，不编造逐项名称或执行时间。
  const text = typeof summary === "string" ? summary.trim() : "";
  if (!text) return [];
  const parts = text.split(/\s*,\s*/).map(part => /^(\d+)\s+(?:local\s+|background\s+)?(shell|monitor|agent|task)s?$/i.exec(part));
  if (!parts.every(Boolean))
    return [{ id: "summary", name: text === "background" ? "后台任务" : text, kind: "task", icon: "queue", count: null, elapsedMs: null }];
  return parts.flatMap((part, index) => {
    const count = Number(part[1]),
      kind = part[2].toLowerCase();
    if (!Number.isSafeInteger(count) || count <= 0) return [];
    return [
      {
        id: `summary:${index}:${kind}`,
        name: `${count} 个${taskKinds[kind].label}`,
        kind,
        icon: taskKinds[kind].icon,
        count,
        elapsedMs: null,
      },
    ];
  });
}

export function backgroundTaskCount(items) {
  if (!items.every(item => Number.isSafeInteger(item.count) && item.count > 0)) return null;
  const count = items.reduce((total, item) => total + item.count, 0);
  return Number.isSafeInteger(count) ? count : null;
}

export function taskNoticeText(item) {
  // 用户只要“成功且触发原生续跑”的正文行。这个条目由适配器核对因果后生成，不能用工具/轮次 completed 代替。
  let label;
  if (item.type === "backgroundTaskContinuation") {
    const backend = { claude: "Claude", antigravity: "AGY", codex: "Codex" }[item.source];
    if (typeof backend !== "string" || typeof item.taskId !== "string" || !item.taskId.trim() || item.statusOnly === true) return null;
    // AGY 进度/计时器/子代理回信都能唤醒已交回控制权的父会话，但不能显示为「命令已完成」。
    if (["progress", "timer", "agentReply"].includes(item.kind)) {
      const expected = {
        progress: ["notified", "后台命令仍在运行"],
        timer: ["triggered", "定时器已触发"],
        agentReply: ["received", "子代理已回信"],
      }[item.kind];
      if (item.source !== "antigravity" || item.status !== expected[0]) return null;
      label = `${expected[1]} · AGY 自动继续`;
    } else {
      if (item.status !== "completed") return null;
      const subject = { command: "后台命令", agent: "后台子代理", monitor: "监控" }[item.kind] || "后台任务";
      label = `${subject}${item.kind === "monitor" ? "已结束" : "已完成"} · ${backend} 自动继续`;
    }
  } else if (item.type === "claudeTaskNotification" && item.source === "claude" && item.statusOnly !== true) {
    // 定时触发、监控收到事件是已有的独立功能；旧缓存里的后台终态不能重新显示成“自动继续”。
    if (item.kind === "schedule") label = "定时任务已触发";
    else if (item.kind === "monitor" && !item.status && item.event) label = "监控收到事件";
  }
  if (!label) return null;
  const detail = [item.summary, item.event].filter(text => typeof text === "string" && text.length).join("\n");
  return { label, description: detail || "原生任务通知没有提供摘要。" };
}

export function visibleTaskTurn(turn) {
  const hidden = item => (item.type === "claudeTaskNotification" || item.type === "backgroundTaskContinuation") && !taskNoticeText(item);
  // 仅过滤展示副本，不改变历史归属；分页、重连或旧缓存里的隐藏项也不能切断最终回复或留下空行。
  return turn.items?.some(hidden) ? { ...turn, items: turn.items.filter(item => !hidden(item)) } : turn;
}

export function preserveBackgroundTaskSnapshot(target, current) {
  if (!target || current?.id !== target.id) return;
  // 与原生状态版本共用竞态保护：较慢的 HTTP 读取不能覆盖已经收到的任务结束快照。
  for (const field of ["backgroundTaskItems", "backgroundTasks"]) {
    if (Object.hasOwn(current, field)) target[field] = current[field];
  }
}

export function updateSessionMenuAria(trigger) {
  if (!trigger) return;
  const count = Number(trigger.getAttribute("data-background-task-count"));
  const tasks = trigger.classList.contains("has-background-tasks");
  const unread = trigger.classList.contains("has-unread-side-thread");
  const label =
    "会话菜单" +
    (tasks ? (Number.isSafeInteger(count) && count > 0 ? `，${count} 个后台任务正在执行` : "，有后台任务正在执行") : "") +
    (!tasks && trigger.getAttribute("data-background-list-error") ? "，后台任务列表暂不可获取" : "") +
    (unread ? "，有未读的侧边会话" : "");
  trigger.setAttribute("aria-label", label);
  trigger.title = trigger.getAttribute("data-background-list-error") ? `${label}\n${trigger.getAttribute("data-background-list-error")}` : label;
}

// Codex 只查前台当前会话。切换、断线、隐藏页面或更换授权后，旧查询不得点亮新会话。
export function watchTaskList(context, read, changed) {
  let owner = "",
    items = null,
    reason = "",
    supported = null,
    timer = null,
    due = 0;
  let request = null,
    closed = false,
    recheck = false,
    retryAt = 0,
    routineDue = 0,
    startTimer = false;
  const commands = new Map();
  const scopeOf = c => (!document.hidden && c.connected && c.poll ? c.scope : "");
  function update() {
    const c = context(),
      next = scopeOf(c);
    if (closed || next === owner) return;
    clearTimeout(timer);
    timer = null;
    request?.abort();
    request = null;
    commands.clear();
    owner = next;
    items = null;
    reason = "";
    supported = null;
    recheck = false;
    retryAt = 0;
    routineDue = 0;
    if (owner) void load(c, owner);
  }
  function schedule(delay, onlyForStart = false) {
    if (!owner || closed || supported === false || request) return;
    const at = Math.max(Date.now() + delay, retryAt),
      key = owner;
    if (timer !== null && due <= at) {
      if (!onlyForStart) startTimer = false;
      return;
    }
    clearTimeout(timer);
    due = at;
    startTimer = onlyForStart;
    timer = setTimeout(
      () => {
        timer = null;
        update();
        if (owner === key && !closed && !request) void load(context(), key);
      },
      Math.max(0, at - Date.now()),
    );
  }
  async function load(c, key) {
    const ctrl = (request = new AbortController());
    const current = () => !closed && request === ctrl && scopeOf(context()) === key;
    try {
      const r = await read(c.id, ctrl.signal);
      if (!current()) return;
      if (r?.threadId !== c.id || r.ok !== true) throw Error("后台任务列表身份无效");
      supported = r.supported !== false;
      // 命令结束时在途读取可能仍带旧结果；等合并后的新读取确认，不短暂恢复已结束的任务。
      if (!supported || !recheck) {
        items = supported ? (Array.isArray(r.items) ? r.items : null) : [];
        reason = r.reason || "";
        retryAt = supported && items === null ? Date.now() + 15000 : 0;
        changed();
      }
    } catch (e) {
      if (current()) {
        items = null;
        reason = e.message;
        retryAt = Date.now() + 15000;
        changed();
      }
    } finally {
      if (request === ctrl) {
        request = null;
        for (const [id, until] of commands) if (until <= Date.now()) commands.delete(id);
        const routine = items?.length ? 2500 : items === null ? 15000 : 7000;
        routineDue = Date.now() + routine;
        const fast = !recheck && commands.size > 0;
        schedule(recheck ? 100 : fast ? 1000 : routine, fast);
        recheck = false;
      }
    }
  }
  function observe(thread, method, item) {
    const c = context();
    if (closed || scopeOf(c) === "" || c.id !== thread) return;
    update();
    if (!owner || supported === false) return;
    if (item?.type === "commandExecution" && typeof item.id === "string" && item.id) {
      if (method === "item/started") {
        // 用户要求及时识别短后台命令：开始事件只开启至多 30 秒的 1 秒复核，不作转后台证据。
        // 普通短命令先预留 1 秒完成；同屏并行共用一个查询，事件丢失也不会永久高频轮询。
        if (commands.size >= 64) commands.delete(commands.keys().next().value);
        commands.set(item.id, Date.now() + 30000);
        schedule(1000, true);
      } else if (method === "item/completed") {
        const tracked = commands.delete(item.id);
        if (tracked && !commands.size && startTimer && timer !== null && !items?.length) {
          // 普通前台命令在首个快查前已结束：恢复原轮询截止点，不为每次 git status 增加一次读盘。
          clearTimeout(timer);
          timer = null;
          schedule(Math.max(0, routineDue - Date.now()));
        }
        if (!items?.some(row => row.id === item.id) && !(tracked && request)) return;
        if (request) recheck = true;
        else schedule(100);
      }
    } else if (method === "turn/completed" || method === "item/commandExecution/terminalInteraction") {
      // 父轮可先结束，后台句柄继续存在。只合并一次快查，不改父轮状态、不唤醒模型。
      if (request) recheck = true;
      else schedule(100);
    }
  }
  function visibility() {
    update();
    changed();
  }
  document.addEventListener("visibilitychange", visibility);
  return {
    value() {
      update();
      return { items, reason, supported };
    },
    observe,
    dispose() {
      closed = true;
      owner = "";
      commands.clear();
      clearTimeout(timer);
      request?.abort();
      request = null;
      document.removeEventListener("visibilitychange", visibility);
    },
  };
}
