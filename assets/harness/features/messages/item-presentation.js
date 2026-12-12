// 条目展示：工具名称与展示文本、推理预览、Claude 事件文案、子节点复用与过程事件渲染。

import { button, element } from "../../ui/dom.js";
import { taskNoticeText } from "../../background-tasks.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { formatDateTime, formatDuration, formatDurationMs, formatTokenCount } from "../../format.js";
import { icon } from "../../ui/icons.js";
import { isElementLayoutVisible, markTrackedScrollersHiddenIn, restoreTrackedScrollersIn } from "../../ui/scroll-follow.js";
import { composerTooltips } from "../../ui/tooltip.js";
import { models } from "../composer/options-state.js";
import { compactionQueueSendReason } from "../conversation/compaction.js";

export function transcriptModelName(id) {
  if (typeof id !== "string" || !id) return "未知模型";
  return models.find(model => model.model === id || model.id === id)?.displayName || id;
}
// 用户要求终端本地命令与原生系统提示不显示成用户消息、也不静默丢弃：以紧凑事件行展示，原文放在信息提示中。
function claudeEventText(item) {
  const clip = (value, size) => {
    const chars = Array.from(
      String(value || "")
        .replace(/\s+/g, " ")
        .trim(),
    );
    return chars.length > size ? `${chars.slice(0, size).join("")}…` : chars.join("");
  };
  if (item.type === "claudeLocalCommand") {
    const command = [item.name, item.args].filter(value => typeof value === "string" && value.trim()).join(" ");
    const output = typeof item.output === "string" ? item.output.trim() : "";
    // 用户要求命令记录不显示成带标签的用户气泡：终端里执行的写“终端执行了”，网页等 SDK 客户端发起的（via=sdk）
    // 不是在终端执行的，只写“执行了”。/model、/compact 另有专门展示，不会进入这里。
    return {
      label: `${item.via === "sdk" ? "执行了" : "终端执行了"} ${clip(command, 80) || "本地命令"}`,
      description: output || (typeof item.output === "string" ? "命令没有输出。" : "尚未收到命令输出。"),
    };
  }
  const text = typeof item.text === "string" ? item.text.trim() : "";
  // 用户要求回顾消息沿用 Claude CLI 原生的“※ recap:”前缀，不再显示中文名称。
  if (item.kind === "awaySummary") return { label: `※ recap: ${clip(text, 160)}`, description: text || "原生回顾没有内容。" };
  if (item.kind === "stopHook") {
    const details = [item.reason, ...(Array.isArray(item.errors) ? item.errors : [])].filter(
      value => typeof value === "string" && value.trim(),
    );
    return {
      label: item.prevented ? "Stop Hook 阻止了继续执行" : "Stop Hook 执行出错",
      description: details.join("\n") || "原生记录没有提供原因。",
    };
  }
  return { label: `Claude 提示：${clip(text, 120)}`, description: text || "原生提示没有内容。" };
}
// 统一会话事件行组件封装（2026-12-09）：
// 压缩、目标已完成/已取消、模型切换、任务通知与 Claude 提示均通过此函数渲染，
// 共用全局双侧渐隐横线（.transcript-event）、图标、文案、主题化点击固定详情气泡及原位节点复用逻辑。
export function renderTranscriptEventLine(
  {
    id = "",
    variantClass = "",
    iconName = "info",
    label = "",
    description = "",
    working = false,
    role = "note",
    enableTooltip = true,
    reuseKey = "",
  },
  previous = null,
) {
  const node = previous || element("div");
  const normalizedVariant = String(variantClass || "").trim();
  node.className = `transcript-event muted${normalizedVariant ? ` ${normalizedVariant}` : ""}`;
  const view = reuseKey && node.transcriptEventView?.key === reuseKey ? node.transcriptEventView : null;
  const symbol = view && view.iconName === iconName ? view.symbol : icon(iconName);
  symbol.classList.add("transcript-event-icon");
  const text = view?.text || element("span");
  text.className = `transcript-event-label${working ? " working-label" : ""}`;
  if (text.textContent !== label) text.textContent = label;
  const info =
    view?.info ||
    button(
      "",
      description,
      event => {
        event.stopPropagation();
        if (!event.currentTarget._pinnableTooltip) return;
        if (typeof composerTooltips?.toggleEventTooltip === "function") composerTooltips.toggleEventTooltip(event.currentTarget);
        else composerTooltips?.toggleCompaction?.(event.currentTarget);
      },
      "transcript-event-info",
    );
  const pinnableTooltip = Boolean(enableTooltip && description);
  info._pinnableTooltip = pinnableTooltip;
  if (info.dataset) info.dataset.eventTooltipEnabled = pinnableTooltip ? "true" : "false";
  info.hidden = !description;
  // 同一次事件刷新或进入终态时保留点击固定的原按钮；replaceChildren 即使重新放回同一按钮也会使其失焦。
  // 仅原位更新文字和提示，不重置已展开的 aria-expanded；换事件或图标变化时才重新挂载子节点。
  if (!view || view.iconName !== iconName) {
    if (!view) info.append(icon("info"));
    node.replaceChildren(symbol, text, info);
  }
  if (pinnableTooltip) {
    const hasExpanded =
      typeof info.hasAttribute === "function" ? info.hasAttribute("aria-expanded") : Boolean(info.attributes?.["aria-expanded"]);
    if (!hasExpanded) info.setAttribute("aria-expanded", "false");
  } else {
    // 必须先关闭已固定的气泡（tooltip.close 内部会回写 aria-expanded="false"），再移除 aria-expanded 属性。
    if (composerTooltips?.isOpen?.(info)) composerTooltips.close();
    info.removeAttribute?.("aria-expanded");
  }
  node.transcriptEventView = reuseKey ? { key: reuseKey, id, iconName, symbol, text, info } : null;
  node.compactionView = normalizedVariant === "context-compaction" && id ? { id, symbol, text, info } : null;
  info.setAttribute("title", description);
  info.setAttribute("aria-label", description);
  if (description) composerTooltips?.update?.(info, description);
  else {
    composerTooltips?.update?.(info, "");
    if (composerTooltips?.isOpen?.(info)) composerTooltips.close();
  }
  node.setAttribute("role", role);
  node.setAttribute("aria-label", description ? `${label}。${description}` : label);
  return node;
}

function goalCompletedEventPresentation(item) {
  const cancelled = item.outcome === "cancelled" || item.outcome === "canceled";
  const label = cancelled ? "目标已取消" : "目标已完成";
  const details = [cancelled ? "该目标已按指令取消。" : "目标已达成。"];
  const objective = typeof item.objective === "string" ? item.objective.trim() : "";
  if (objective) details.push(`目标：${objective}`);
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  const completedAtMs =
    validCount(item.completedAtMs) && item.completedAtMs > 0 && item.completedAtMs <= 8640000000000000 ? item.completedAtMs : null;
  if (completedAtMs) details.push(`完成时间：${formatDateTime(completedAtMs)}`);
  const durationMs = validCount(item.durationMs) && (item.durationMs > 0 || item.durationSource === "native") ? item.durationMs : null;
  if (durationMs != null) {
    details.push(`累计耗时：${formatDurationMs(durationMs)}`);
  }
  if (validCount(item.tokensUsed) && item.tokensUsed > 0) {
    details.push(`已用 Token：${formatTokenCount(item.tokensUsed)}`);
  }
  if (validCount(item.iterations) && item.iterations > 0) {
    details.push(`执行轮次：${item.iterations}`);
  }
  const reason = typeof item.reason === "string" ? item.reason.trim() : "";
  if (reason) details.push(`说明：${reason}`);
  return {
    variantClass: `goal-event ${cancelled ? "goal-event--cancelled" : "goal-event--completed"}`,
    iconName: cancelled ? "closeCircle" : "goalComplete",
    label,
    description: details.join("\n"),
    working: false,
    role: "note",
  };
}

export function renderTranscriptEvent(item, previous, ctx = null) {
  const compaction = item.type === "contextCompaction";
  const goalEvent = item.type === "goalCompleted";
  const notification = (item.type === "claudeTaskNotification" || item.type === "backgroundTaskContinuation") && taskNoticeText(item);
  const claudeEvent = ["claudeLocalCommand", "claudeNotice"].includes(item.type);
  if (goalEvent) {
    const presentation = goalCompletedEventPresentation(item);
    return renderTranscriptEventLine(
      {
        id: item.id || "",
        ...presentation,
        enableTooltip: true,
        reuseKey: item.id ? `goal:${item.id}` : "",
      },
      previous,
    );
  }
  // 用户要求切回会话仍显示压缩状态；服务历史可能只有起止时间，不能等下一条实时消息补 completed。
  const status = typeof item.status === "string" ? item.status : item.status?.type;
  const ended =
    item.completed === true ||
    Number.isFinite(item.completedAtMs) ||
    ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
  const compacting =
    compaction &&
    !ended &&
    status !== "unknown" &&
    (item.completed === false || Number.isFinite(item.startedAtMs) || ["inProgress", "running"].includes(status));
  let label, description;
  if (compaction) {
    const failed = status === "failed",
      interrupted = ["interrupted", "cancelled", "canceled"].includes(status);
    label = failed
      ? "上下文压缩失败"
      : interrupted
        ? "上下文压缩已中断"
        : item.outcome === "noop"
          ? "当前历史无需压缩"
          : status === "unknown"
            ? "压缩结果待确认"
            : compacting && item.phase === "stopping"
              ? "正在停止压缩"
              : compacting
                ? "正在压缩上下文 · 可能需要几分钟"
                : ended && item.source === "automatic"
                  ? "上下文已自动压缩"
                  : ended
                    ? "上下文已压缩"
                    : "上下文压缩状态已更新";
    description = failed
      ? "上下文压缩未完成，请查看原生会话中的错误。"
      : interrupted
        ? "上下文压缩已中断，未确认成功完成。"
        : item.outcome === "noop"
          ? "原生会话确认当前历史无需压缩。"
          : status === "unknown"
            ? "尚未确认压缩结果，请重新读取原生状态；不会自动重发压缩请求。"
            : compacting && item.phase === "stopping"
              ? "已请求停止压缩，等待原生执行结束。"
              : compacting
                ? `正在缩短较早的会话上下文。${
                    compactionQueueSendReason(ctx?.threadId) || "可继续编辑并发送普通消息，消息会加入原生队列，在压缩完成后执行。"
                  }`
                : ended
                  ? "已缩短较早的会话上下文，以便继续处理后续消息。"
                  : "尚未收到明确的压缩完成状态，请以原生会话为准。";
    // 只用这条事件保存的型号：原生确认不加后缀，指定、推定明确区分，不按当前输入框重新计算。
    const model = [item.compactionModel, item.model].find(
      value =>
        typeof value === "string" &&
        value.trim() &&
        value.length <= 200 &&
        !["<synthetic>", "unknown"].includes(value.trim()) &&
        !/[\u0000-\u001f\u007f-\u009f]/u.test(value),
    );
    const modelSource = item.compactionModelSource || (item.backend === "antigravity" && item.source === "manual" ? "inferred" : "");
    const suffix = { specified: "（指定）", inferred: "（推定）" }[modelSource] || "";
    const details = [description, `压缩模型：${item.outcome === "noop" ? "未执行压缩" : model ? model.trim() + suffix : "未记录"}`];
    const validCount = value => Number.isSafeInteger(value) && value >= 0;
    const at = [item.recordedAtMs, item.completedAtMs, item.startedAtMs].find(n => validCount(n) && n > 0 && n <= 8640000000000000);
    // 用户要求压缩详情气泡的记录时间、Token 与耗时统一复用 format.js（YYYY-MM-DD HH:mm:ss、k/M/B 且不附带 Token 后缀、d/h/m/s/ms）。
    if (at) details.push(`记录时间：${formatDateTime(at)}`);
    if (item.backend === "antigravity") {
      // AGY 的检查点和 /compact 都是摘要调用用量，不把旧缓存的前一轮用量或摘要长度当成上下文容量。
      if (validCount(item.summaryInputTokens)) details.push(`摘要输入：${formatTokenCount(item.summaryInputTokens)}`);
      if (validCount(item.summaryOutputTokens)) details.push(`摘要输出：${formatTokenCount(item.summaryOutputTokens)}`);
    } else {
      if (validCount(item.preTokens)) details.push(`压缩前：${formatTokenCount(item.preTokens)}`);
      if (validCount(item.postTokens) && ended && !failed && !interrupted && status !== "unknown" && item.outcome !== "noop") {
        details.push(`压缩后：${formatTokenCount(item.postTokens)}`);
        if (validCount(item.preTokens) && item.preTokens > 0 && item.postTokens <= item.preTokens)
          details.push(
            `缩减：${(((item.preTokens - item.postTokens) / item.preTokens) * 100).toLocaleString("zh-CN", { maximumFractionDigits: 1 })}%`,
          );
      }
    }
    // 用户要求 AGY 自动压缩在原生缺省时长时自行计算接近准确的耗时并直接展示，不额外附加“计算/估算”后缀。
    if (
      validCount(item.durationMs) &&
      item.outcome !== "noop" &&
      (item.durationMs > 0 || !["observed", "calculated"].includes(item.compactionDurationSource)) &&
      (item.backend !== "antigravity" || item.compactionDurationSource)
    ) {
      details.push(`压缩耗时：${formatDurationMs(item.durationMs)}${item.compactionDurationSource === "observed" ? "（实测）" : ""}`);
    }
    description = details.join("\n");
  } else if (notification) {
    ({ label, description } = notification);
  } else if (claudeEvent) {
    ({ label, description } = claudeEventText(item));
  } else {
    const from = transcriptModelName(item.fromModel),
      to = transcriptModelName(item.toModel);
    const effortChanged = typeof item.fromEffort === "string" && typeof item.toEffort === "string" && item.fromEffort !== item.toEffort;
    const modelChanged = typeof item.fromModel === "string" && typeof item.toModel === "string" && item.fromModel !== item.toModel;
    const effort = value => formatReasoningEffortLabel(value);
    // 用户要求沿用 Codex 的紧凑变更行；只改等级也显示，恢复时同配置重设不冒充新的模型切换。
    label =
      effortChanged && !modelChanged
        ? `思考深度已从 ${effort(item.fromEffort)} 更改为 ${effort(item.toEffort)}`
        : (item.type === "modelRerouted" ? `模型已从 ${from} 重新路由到 ${to}` : `模型已从 ${from} 更改为 ${to}`) +
          (effortChanged ? `，思考深度从 ${effort(item.fromEffort)} 更改为 ${effort(item.toEffort)}` : "");
    description =
      item.source === "claude"
        ? `已根据 Claude 原生实际请求确认${item.remoteInlineEvent ? "，从此处开始使用此配置" : "，此配置用于下方消息"}。`
        : `模型切换可能触发上下文压缩。${item.reason ? ` 原因：${item.reason}` : ""}`;
  }
  return renderTranscriptEventLine(
    {
      id: item.id || "",
      variantClass: compaction ? "context-compaction" : notification ? "task-notification" : claudeEvent ? "claude-event" : "model-change",
      iconName: compaction
        ? "compaction"
        : notification
          ? "play"
          : item.type === "claudeLocalCommand"
            ? "terminal"
            : claudeEvent
              ? "info"
              : "model",
      label,
      description,
      working: compacting && item.status !== "failed",
      role: compacting && item.status !== "failed" ? "status" : "note",
      enableTooltip: compaction,
      reuseKey: item.id ? `${item.type}:${item.id}` : "",
    },
    previous,
  );
}
function readableToolName(item) {
  const words = value =>
    String(value || "")
      .replace(/^mcp__/, "")
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .replace(/[._/-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  return [words(item.server), words(item.tool)].filter(Boolean).join(" · ") || (item.type === "dynamicToolCall" ? "动态工具" : "MCP 工具");
}
// 用户要求 Claude 实例按原生工具语义展示：内置工具显示动作和关键参数，不显示“动态工具”或英文工具名。
// 与 Rust claude_tools.rs 对应：命令、文件修改、网页搜索、MCP 已转为专用条目，这里只处理其余内置工具；
// 文件修改与任务清单工具仅在失败（改为通用卡片保留原生报错）时出现在这里。
export function claudeToolPresentation(item) {
  const input = item.arguments && typeof item.arguments === "object" ? item.arguments : {};
  const clip = value =>
    Array.from(
      String(value ?? "")
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 80)
      .join("");
  const file = value =>
    clip(
      String(value || "")
        .split(/[\\/]/)
        .filter(Boolean)
        .at(-1) || "",
    );
  const join = (...parts) => parts.filter(Boolean).join(" · ");
  const task = value => ((typeof value === "string" && value.trim()) || Number.isSafeInteger(value) ? `#${clip(value)}` : "");
  const host = value => {
    try {
      return new URL(value).host;
    } catch {
      return clip(value);
    }
  };
  const tool = String(item.tool || "");
  switch (tool) {
    case "Read":
      return { icon: "eye", description: join("读取文件", file(input.file_path)), explore: true };
    case "NotebookRead":
      return { icon: "eye", description: join("读取笔记本", file(input.notebook_path)), explore: true };
    case "Grep":
      return {
        icon: "search",
        description: join("搜索", input.pattern ? `“${clip(input.pattern)}”` : "", file(input.path)),
        explore: true,
      };
    case "Glob":
      return { icon: "search", description: join("查找文件", clip(input.pattern), file(input.path)), explore: true };
    case "LS":
      return { icon: "folderClosed", description: join("列出目录", file(input.path)), explore: true };
    case "WebFetch":
      return { icon: "globe", description: join("读取网页", input.url ? host(input.url) : "") };
    case "Edit":
    case "MultiEdit":
      return { icon: "edit", description: join("修改文件", file(input.file_path)) };
    case "Write":
      return { icon: "edit", description: join("写入文件", file(input.file_path)) };
    case "NotebookEdit":
      return { icon: "edit", description: join("修改笔记本", file(input.notebook_path)) };
    // 用户确认方案 J（双层技能卡）+ 动效 J1（星辉柔呼吸）：会话内“使用技能”替换旧扳手 wrench，运行态与终态共用 skillCard。
    case "Skill":
      return { icon: "skillCard", description: join("使用技能", clip(input.skill)) };
    case "ToolSearch":
      return { icon: "search", description: join("加载工具", clip(input.query).replace(/^select:/, "")) };
    case "TaskCreate":
      return { icon: "queue", description: join("创建任务", clip(input.subject)) };
    case "TaskUpdate":
      return { icon: "queue", description: join("更新任务", task(input.taskId)) };
    case "TodoWrite":
      return { icon: "queue", description: "更新任务清单" };
    case "TaskList":
      return { icon: "queue", description: "查看任务清单" };
    case "TaskGet":
      return { icon: "queue", description: join("查看任务", task(input.taskId)) };
    case "TaskOutput":
    case "BashOutput":
      return { icon: "terminal", description: join("查看后台任务输出", clip(input.task_id || input.bash_id)) };
    case "TaskStop":
    case "KillShell":
    case "KillBash":
      return { icon: "stop", description: join("停止后台任务", clip(input.task_id || input.shell_id)) };
    case "Monitor":
      return { icon: "eye", description: join("监控", clip(input.description || input.command)) };
    case "AskUserQuestion":
      return { icon: "chat", description: join("提问", clip(Array.isArray(input.questions) ? input.questions[0]?.question : "")) };
    case "ExitPlanMode":
      return { icon: "target", description: "提交计划" };
    case "EnterPlanMode":
      return { icon: "target", description: "进入计划模式" };
    case "ScheduleWakeup": {
      const delay = formatDuration(input.delaySeconds);
      return { icon: "recent", description: join("定时唤醒", delay ? `${delay} 后` : "") };
    }
    case "CronCreate":
      return { icon: "recent", description: join("创建定时任务", clip(input.cron || input.schedule)) };
    case "CronDelete":
      return { icon: "recent", description: join("删除定时任务", clip(input.id)) };
    case "CronList":
      return { icon: "recent", description: "查看定时任务" };
    case "SendMessage":
      return { icon: "chat", description: join("发送消息", clip(input.to)) };
    case "EnterWorktree":
      return { icon: "folderClosed", description: "进入工作树" };
    case "ExitWorktree":
      return { icon: "folderClosed", description: "离开工作树" };
    default:
      return { icon: "toolModules", description: readableToolName(item) };
  }
}
export function antigravityToolPresentation(item) {
  const input = item.arguments && typeof item.arguments === "object" ? item.arguments : {};
  const clip = value =>
    Array.from(
      String(value ?? "")
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 80)
      .join("");
  const file = value =>
    clip(
      String(value || "")
        .split(/[\\/]/)
        .filter(Boolean)
        .at(-1) || "",
    );
  const join = (...parts) => parts.filter(Boolean).join(" · ");
  const host = value => {
    try {
      return new URL(value).host;
    } catch {
      return clip(value);
    }
  };
  const tool = String(item.tool || "");
  switch (tool) {
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
      return {
        icon: "eye",
        description: join("读取文件", file(input.Path || input.AbsolutePath || input.File || input.path)),
        explore: true,
      };
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return { icon: "edit", description: join("修改文件", file(input.Path || input.TargetFile || input.path)) };
    case "write_file":
    case "write_to_file":
      return { icon: "edit", description: join("写入文件", file(input.Path || input.TargetFile || input.path)) };
    case "grep_search":
      return {
        icon: "search",
        description: join("搜索", input.Query ? `“${clip(input.Query)}”` : "", file(input.SearchPath)),
        explore: true,
      };
    case "find_by_name":
      return { icon: "search", description: join("查找文件", clip(input.Pattern), file(input.SearchDirectory)), explore: true };
    case "list_dir":
      return { icon: "folderClosed", description: join("列出目录", file(input.DirectoryPath || input.path)), explore: true };
    case "read_url_content":
      return { icon: "globe", description: join("读取网页", input.Url ? host(input.Url) : "") };
    case "invoke_subagent":
      return { icon: "toolModules", description: join("调用子代理", clip(input.Role || input.TypeName)) };
    case "send_message":
      return { icon: "chat", description: join("发送子代理消息", clip(input.Recipient)) };
    case "manage_subagents":
      return { icon: "toolModules", description: "管理子代理" };
    case "manage_task":
      return { icon: "terminal", description: join("管理后台任务", clip(input.Action)) };
    case "ask_question":
      return { icon: "chat", description: join("提问", clip(Array.isArray(input.questions) ? input.questions[0]?.question : "")) };
    case "update_steps":
    case "update_focus":
      return { icon: "queue", description: clip(input.focus) || "更新任务状态" };
    case "schedule":
      // 工具返回只代表登记成功；只有同一计时器的原生回执能将描述改为已触发或已停止。
      return {
        icon: "recent",
        description:
          item.backgroundKind === "timer"
            ? { completed: "定时器已触发", stopped: "定时器已停止", unknown: "已登记后台定时器" }[item.backgroundStatus] || "设置计划唤醒"
            : "设置计划唤醒",
      };
    default: {
      const title = typeof input.title === "string" ? clip(input.title) : "";
      const explore = /^(?:read|view|list|find|grep|search)\b/i.test(tool);
      return { icon: explore ? "eye" : "toolModules", description: title || readableToolName(item), explore };
    }
  }
}
export function genericToolPresentation(item) {
  if (item.source === "claude" && item.type === "dynamicToolCall") return claudeToolPresentation(item);
  if (item.source === "antigravity" && item.type === "dynamicToolCall") return antigravityToolPresentation(item);
  const surfaces = [item.toolSurface, item._meta?.["codex/toolSurface"], item.result?._meta?.["codex/toolSurface"]];
  const browser =
    surfaces.some(surface => surface?.kind === "browserUse") ||
    item.pluginId === "unified-computer-use@openai-bundled" ||
    /(?:^|[\s_-])(?:browser|chrome|cua)(?:$|[\s_-])/i.test(`${item.server || ""} ${item.tool || ""}`);
  const title =
    typeof item.arguments?.title === "string" ? Array.from(item.arguments.title.replace(/\s+/g, " ").trim()).slice(0, 80).join("") : "";
  return { icon: browser ? "globe" : "toolModules", description: title || readableToolName(item) };
}
export function reasoningPreviewText(item) {
  return (
    [item.summary, item.content]
      .flatMap(value => (Array.isArray(value) ? value : [value]))
      .map(part => (typeof part === "string" ? part : part?.text || ""))
      .filter(text => text.trim())
      .at(-1) || ""
  );
}
export function reconcileChildren(root, children) {
  const wanted = new Set(children);
  const moved = [];
  let cursor = root.firstChild;
  for (const child of children) {
    // 先移除不在目标集合内的陈旧前置节点（如顶部 .history-load 或旧活动组），避免级联搬移后续保留节点导致子滚动条归零。
    while (cursor && !wanted.has(cursor)) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
    if (cursor === child) cursor = cursor.nextSibling;
    else {
      root.insertBefore(child, cursor);
      moved.push(child);
    }
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
  // 真实插入、跨父迁移或重排会让浏览器把子树内可滚容器 scrollTop 归零；统一在此按宿主可见态恢复或标记待恢复。
  if (moved.length) {
    const visibleHost = isElementLayoutVisible(root);
    for (const child of moved) {
      if (visibleHost) restoreTrackedScrollersIn(child, ".tool-output, .turn-plan");
      else markTrackedScrollersHiddenIn(child, ".tool-output, .turn-plan");
    }
  }
}
