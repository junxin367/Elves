// 活动分组状态：已渲染活动与计时器、最终消息定位，以及活动摘要更新。

import { getPageLeaving, session } from "../../core/state.js";
import { formatDurationMs } from "../../format.js";
import { stripGoalSentinelForDisplay } from "../../markdown.js";
import { genericToolPresentation, reasoningPreviewText } from "./item-presentation.js";
import { skillReadInfo } from "./tool-info.js";
import { textContent } from "./user-content.js";
import { currentThreadDisplay } from "../session/thread-cache.js";

let activityTimer = null;
export const renderedActivities = new Map();
const extraActivityMaps = new Set();
export function registerActivityMap(map) {
  if (map instanceof Map) extraActivityMaps.add(map);
}
export function unregisterActivityMap(map) {
  if (map) extraActivityMaps.delete(map);
}
function* allActivityMaps() {
  yield renderedActivities;
  for (const map of extraActivityMaps) yield map;
}
export function finalMessageIndex(turn, { ignoreItem = null, running = turn.status === "inProgress" } = {}) {
  const items = turn.items || [];
  let trailingCompletedWork = false;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === "contextCompaction" || item.type === "goalCompleted") continue;
    // 运行中的待生效引导固定在正文底部承接区，不打断上方慢步骤流式正文的 finalMessageIndex 判定。
    if (running && item.type === "userMessage" && item.pendingSteering === true) continue;
    if (typeof ignoreItem === "function" && ignoreItem(item)) continue;
    // 用户要求报错独立成行展示；跳过尾部 error 项，使前序真实回复保持主正文样式与前置活动折叠，
    // 再由 history-view.js 将回复后的 error 项放在 afterFinalEvents 中紧随其后独占一行渲染。
    if (item.type === "error") continue;
    if (item.type === "agentMessage") {
      const rawText = textContent(item);
      const visibleText = stripGoalSentinelForDisplay(rawText, { streaming: running }).trim();
      if (!visibleText) continue;
      if (item.delivery === "async" || item.requestUserInputAsync != null) return -1;
      if (item.phase === "commentary") return -1;
      return !trailingCompletedWork || item.phase === "final_answer" ? index : -1;
    }
    if (
      !running &&
      (item.type === "reasoning" ||
        (["commandExecution", "dynamicToolCall"].includes(item.type) && !["inProgress", "running"].includes(item.status)))
    ) {
      trailingCompletedWork = true;
      continue;
    }
    return -1;
  }
  return -1;
}
export function claudeTurnAwaitingStart(turn) {
  // 用户要求已接收后持续提供反馈；只显示原生已接收的待启动轮次，不把等待状态当成执行或入队依据。
  return (
    typeof turn?._nativeUserId === "string" &&
    !!turn._nativeUserId &&
    turn.status === "pending" &&
    turn._nativeDone !== true &&
    (turn.items || []).some(item => item.type === "userMessage" && !item.remotePendingInput) &&
    !(turn.items || []).some(item => {
      if (item.type !== "agentMessage") return false;
      const rawText = textContent(item);
      return stripGoalSentinelForDisplay(rawText, { streaming: false }).trim();
    })
  );
}
function activityTimestamp(value, milliseconds = false) {
  if (!Number.isFinite(value) || value <= 0) return null;
  return milliseconds || value >= 100_000_000_000 ? value : value * 1000;
}
export function activityPresentation(turn, running, now = Date.now(), { passiveStartedAtMs = null, nativeDialog = undefined } = {}) {
  if (claudeTurnAwaitingStart(turn)) {
    // 原生确认等待须与执行区分；保留消息已接收事实，不假报执行中、停止或要求重发。
    const dialog = nativeDialog !== undefined ? nativeDialog : currentThreadDisplay()?.nativeDialog;
    const waiting =
      dialog?.state === "submitted"
        ? "正在确认操作结果"
        : dialog?.kind === "model"
          ? "等待确认模型切换"
          : dialog?.kind === "effort"
            ? "等待确认思考深度切换"
            : dialog
              ? "等待 Claude 本机确认"
              : "等待 Claude 开始";
    return { text: `已接收，${waiting}`, ticking: false, live: false };
  }
  const final = (turn.items || []).findLast(item => {
    if (item.type !== "agentMessage" || item.phase !== "final_answer" || item.delivery === "async" || item.requestUserInputAsync != null)
      return false;
    const rawText = textContent(item);
    return Boolean(stripGoalSentinelForDisplay(rawText, { streaming: running }).trim());
  });
  // Antigravity 原生被动唤醒复用旧终态末轮时，仅以本次被动唤醒起点 passiveStartedAtMs 计时，
  // 绝不沿用数小时前的旧 turnStartedAtMs 制造“已处理数小时”后瞬间回跳的错觉。
  const passiveRunning = running && turn.status !== "inProgress";
  const started = passiveRunning
    ? activityTimestamp(passiveStartedAtMs, true)
    : (activityTimestamp(turn.turnStartedAtMs, true) ?? activityTimestamp(turn.startedAt));
  const live = running && !final;
  let duration = null;
  if (live || turn.status !== "interrupted") {
    if (live && started != null) duration = Math.max(now - started, 0);
    else if (!live && Number.isFinite(turn.durationMs) && turn.durationMs >= 0) duration = turn.durationMs;
    else if (!live && started != null) {
      const completed =
        activityTimestamp(turn.turnCompletedAtMs, true) ??
        activityTimestamp(turn.completedAt) ??
        activityTimestamp(final?.startedAtMs ?? final?.sentAtMs ?? final?.messageMetadata?.sentAtMs, true);
      if (completed != null && completed >= started) duration = completed - started;
    }
  }
  if (duration == null) return { text: "活动", ticking: false, live };
  const prefix = live ? "已处理" : "用时";
  // 用户要求会话活动耗时从 1 秒开始显示，并通过统一耗时工具显式使用中文格式（如“已处理 3分35秒”“用时 1秒”）；
  // 只调整展示秒数下限与中英文单位，保留原始毫秒耗时。
  const time = formatDurationMs(duration, { precision: "seconds", minSeconds: 1, locale: "zh" });
  return { text: `${prefix} ${time}`, ticking: live, live };
}
export function updateActivitySummary(activity) {
  const presentation = activityPresentation(activity.turn, activity.running, Date.now(), {
    passiveStartedAtMs: activity.passiveStartedAtMs ?? null,
    ...(activity.nativeDialog !== undefined ? { nativeDialog: activity.nativeDialog } : {}),
  });
  activity.ticking = activity.showSummary && presentation.ticking;
  // 活动摘要文字已直接展示在行内，仅保留 aria-label，不设重复的浏览器默认 hover 提示。
  activity.summary.setAttribute(
    "aria-label",
    `${presentation.text}${activity.workCount ? `，${activity.workCount} 条记录` : ""}${activity.running ? "，仍在处理" : ""}`,
  );
  if (activity.label.textContent !== presentation.text) activity.label.textContent = presentation.text;
}
// 用户确认方案 A（折叠过程行渐缓与柔和过渡）：跨步骤切换至少停留 420ms（停留期内尾帧合并，不排队重播），
// 非思考项完成后的空窗兜底“正在思考”延迟 320ms 显现以吸收短间隙闪烁；终态、审批、切后台及减少动态效果立即收敛。
export const WORK_SUMMARY_MIN_DWELL_MS = 420;
export const WORK_SUMMARY_IDLE_GAP_MS = 320;
export function flushCommandGroupTransitions({ flush = false } = {}) {
  const maps = typeof allActivityMaps === "function" ? allActivityMaps() : [renderedActivities];
  for (const map of maps) {
    for (const activity of map.values()) {
      if (!activity?.commandGroups) continue;
      for (const group of activity.commandGroups.values()) {
        const state = group?.commandGroupState;
        if (!state) continue;
        if (flush && group.isConnected) state.flushTransition?.();
        else state.cancelTransition?.();
      }
    }
  }
}
export function stopActivityTimer({ cancelTransitions = true } = {}) {
  clearInterval(activityTimer);
  activityTimer = null;
  if (cancelTransitions) {
    // 切到后台保留当前会话时先冲刷挂起尾帧再清定时器；切会话/离开/退出直接取消，避免触碰旧 DOM。
    const hiddenInSession = typeof document !== "undefined" && document.hidden === true && !getPageLeaving() && !!session;
    flushCommandGroupTransitions({ flush: hiddenInSession });
  }
}
export function syncActivityTimer() {
  if (getPageLeaving() || document.hidden || !session) {
    stopActivityTimer();
    return;
  }
  let ticking = false;
  const maps = typeof allActivityMaps === "function" ? allActivityMaps() : [renderedActivities];
  for (const map of maps) {
    for (const activity of map.values()) {
      if (!activity.node.isConnected || !activity.showSummary) continue;
      updateActivitySummary(activity);
      ticking ||= activity.ticking;
    }
  }
  // 仅停止耗时读秒定时器，不误取消仍在运行中的无计时活动组渐缓过渡。
  if (!ticking) stopActivityTimer({ cancelTransitions: false });
  else if (activityTimer == null) activityTimer = setInterval(syncActivityTimer, 1000);
}
export function workGroupSummary(items, running = false, { preferActiveTool = false } = {}) {
  const commands = items.filter(item => item.type === "commandExecution" && !skillReadInfo(item));
  const changes = items.filter(item => item.type === "fileChange");
  const tools = items.filter(item => ["mcpToolCall", "dynamicToolCall"].includes(item.type));
  // Claude 与 Antigravity 内置工具不是外部集成：按动作汇总为“浏览了文件 / 使用了工具”，MCP 工具仍按服务器名显示集成。
  const builtinTools = tools.filter(item => ["claude", "antigravity"].includes(item.source) && item.type === "dynamicToolCall");
  const integrationTools = tools.filter(item => !builtinTools.includes(item));
  const explored = builtinTools.some(item => genericToolPresentation(item).explore);
  const usedTools = builtinTools.some(item => !genericToolPresentation(item).explore);
  const searches = items.filter(item => item.type === "webSearch");
  const reasoning = items.filter(item => item.type === "reasoning");
  const paths = new Set(
    changes
      .flatMap(item => item.changes || [])
      .map(change => change.path)
      .filter(Boolean),
  );
  const toolName = item => {
    const surface = item.result?._meta?.["codex/toolSurface"];
    if (surface?.kind === "browserUse") {
      if (surface.backend === "chrome" || surface.browserFamily === "chrome") return "Chrome";
      if (surface.backend === "edge" || surface.browserFamily === "edge") return "Edge";
      return "浏览器";
    }
    if (item.pluginId === "unified-computer-use@openai-bundled") return "Chrome";
    return item.server || item.tool || "工具";
  };
  const names = [...new Set(integrationTools.map(toolName))];
  const name = names.length > 1 ? `${names.slice(0, -1).join("、")}和${names.at(-1)}` : names[0];
  const integrations = names.length > 0 && !names.includes("浏览器");
  const edited = changes.length ? "编辑了多个文件" : "";
  let text =
    `${name ? `已使用 ${name}${integrations ? " 集成" : ""}` : ""}${explored ? "浏览了文件" : ""}${usedTools ? "使用了工具" : ""}${searches.length ? "搜索了网页" : ""}${edited}${commands.length ? "运行了命令" : ""}` ||
    (reasoning.length ? "思考" : "已完成操作");
  let currentTool = null,
    thinking = false,
    runningIcon = null,
    kind = "summary",
    itemId = "summary";
  // 底部已挂载待生效引导并把“正在思考”下移承接时（preferActiveTool=true），
  // 仅以最后一个进行中的非思考工具项作为活跃摘要，避免并行工具伴随末尾思考项导致上下重复渲染“正在思考”。
  const preferredTool =
    running && preferActiveTool
      ? [...items].reverse().find(item => item.type !== "reasoning" && ["inProgress", "running"].includes(item.status)) || null
      : null;
  const effectiveRunning = running && (!preferActiveTool || Boolean(preferredTool));
  if (effectiveRunning) {
    const current = preferActiveTool ? preferredTool : items.at(-1);
    const isCompletedGap =
      !preferActiveTool &&
      !!current &&
      current.type !== "reasoning" &&
      ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(current.status);
    thinking = !preferActiveTool && (current?.type === "reasoning" || isCompletedGap);
    if (!thinking && current && tools.includes(current)) currentTool = genericToolPresentation(current);
    const isCommand = current?.type === "commandExecution" && !skillReadInfo(current);
    text = thinking
      ? current?.type === "reasoning"
        ? reasoningPreviewText(current).replace(/\s+/gu, " ").trim() || "正在思考"
        : "正在思考"
      : isCommand
        ? "正在运行命令"
        : current?.type === "fileChange"
          ? "正在修改文件"
          : current?.type === "webSearch"
            ? "正在搜索网页"
            : currentTool?.description || "正在执行操作";
    // 运行态图标与当前动作语义保持一致（不再在命令/改文件/搜索时回退到整组历史 tools 图标），
    // 并通过 kind / itemId 供 activity.js 区分同项思考流式追加与空窗思考防抖。
    if (thinking) {
      kind = isCompletedGap ? "idle-gap-thinking" : "reasoning";
      itemId = isCompletedGap ? "idle-gap" : current?.id != null ? String(current.id) : `idx:${items.length - 1}`;
      runningIcon = "thinking";
    } else {
      kind = "step";
      itemId = current?.id != null ? String(current.id) : `idx:${items.length - 1}`;
      runningIcon =
        currentTool?.icon ||
        (isCommand ? "terminal" : current?.type === "fileChange" ? "fileChange" : current?.type === "webSearch" ? "globe" : null);
    }
  }
  const failed = items.filter(
    item => item.status === "failed" || (item.type === "commandExecution" && item.exitCode != null && item.exitCode !== 0),
  ).length;
  const counts = [
    commands.length ? `${commands.length} 条命令` : "",
    tools.length ? `${tools.length} 次工具调用` : "",
    changes.length ? (paths.size ? `${paths.size} 个文件修改` : "有文件修改") : "",
    searches.length ? `${searches.length} 次网页搜索` : "",
    reasoning.length ? `${reasoning.length} 条思考记录` : "",
    failed ? `${failed} 项失败，展开查看详情` : "",
  ].filter(Boolean);
  return {
    text,
    thinking,
    active: Boolean(effectiveRunning),
    kind,
    itemId,
    description: counts.join("，"),
    icon:
      runningIcon ||
      currentTool?.icon ||
      ((names.length === 1 && ["Chrome", "Edge"].includes(name)) || (!tools.length && searches.length)
        ? "globe"
        : tools.length
          ? "toolModules"
          : changes.length
            ? "fileChange"
            : "terminal"),
  };
}

/**
 * 显式定位并持久展开包含目标条目的折叠活动组与命令组（OPT-011 定位协议下沉）：
 * 无论目标节点是否已在折叠态 `activity.body` 中存在，都必须同步把所属 `activity.manualOpen` 置为 `true`
 * 并展开命中的 `command-group`，防止仅改 DOM `details.open = true` 在下一动画帧被 `renderActivity` 重新合拢。
 */
export function revealActivityItem(activitiesMap, container, messageId, existingEl = null) {
  let touched = false;
  const openActivity = activity => {
    if (!activity) return;
    activity.manualOpen = true;
    if (activity.node && !activity.node.open) activity.node.open = true;
    activity.scheduleRender?.();
    touched = true;
  };
  const openGroup = group => {
    if (!group) return;
    if (!group.open) group.open = true;
    group.commandGroupState?.renderBody?.();
    touched = true;
  };
  if (existingEl && container) {
    // 目标节点已存在于 DOM 时，仅沿其真实祖先 <details> 链展开所属活动组/命令组后直接返回，
    // 绝不扫描整轮无关折叠活动组（避免定位普通 AI 最终回复或用户消息时误展上方折叠活动组把目标顶偏视口）。
    let ancestor = existingEl.parentElement;
    while (ancestor && container.contains(ancestor)) {
      if (ancestor.tagName === "DETAILS") {
        if (ancestor.classList?.contains?.("activity-group")) {
          const key = ancestor.dataset?.activityKey;
          const act = key && activitiesMap?.get ? activitiesMap.get(key) : null;
          if (act) openActivity(act);
          else if (!ancestor.open) {
            ancestor.open = true;
            touched = true;
          }
        } else if (ancestor.classList?.contains?.("command-group")) {
          openGroup(ancestor);
        } else if (!ancestor.open) {
          ancestor.open = true;
          touched = true;
        }
      }
      ancestor = ancestor.parentElement;
    }
    return touched;
  }
  if (messageId && activitiesMap && typeof activitiesMap.values === "function") {
    for (const activity of activitiesMap.values()) {
      // 优先仅核对当前活动组实际折叠的 work 列表，避免误匹配同轮普通可见消息或同轮其他活动组。
      const activityItems = Array.isArray(activity?.work) ? activity.work : Array.isArray(activity?.turn?.items) ? activity.turn.items : [];
      const inWork = activityItems.some(item => String(item?.id || "") === messageId);
      let inCommandGroup = false;
      if (activity?.commandGroups && typeof activity.commandGroups.values === "function") {
        for (const group of activity.commandGroups.values()) {
          const items = Array.isArray(group?.commandGroupState?.items) ? group.commandGroupState.items : [];
          if (items.some(item => String(item?.id || "") === messageId)) {
            inCommandGroup = true;
            openGroup(group);
          }
        }
      }
      if (inWork || inCommandGroup) openActivity(activity);
    }
  }
  if (messageId && container?.querySelectorAll) {
    for (const group of container.querySelectorAll("details.command-group")) {
      const items = Array.isArray(group?.commandGroupState?.items) ? group.commandGroupState.items : [];
      if (items.some(item => String(item?.id || "") === messageId)) {
        openGroup(group);
      }
    }
  }
  return touched;
}
