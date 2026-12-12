// 执行活动渲染：活动区与命令分组；最终消息定位、活动摘要与计时在 activity-state.js。

import { element } from "../../ui/dom.js";
import { stripGoalSentinelForDisplay } from "../../markdown.js";
import { icon } from "../../ui/icons.js";
import { markTrackedScrollersHiddenIn, restoreTrackedScrollersIn } from "../../ui/scroll-follow.js";
import { scheduleMessages } from "../../core/actions.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { compactionLocked } from "../conversation/compaction.js";
import { scheduleHistoryLoad } from "../conversation/history.js";
import { dropStreamPacerKey } from "../conversation/stream-pacer.js";
import {
  WORK_SUMMARY_IDLE_GAP_MS,
  WORK_SUMMARY_MIN_DWELL_MS,
  renderedActivities,
  updateActivitySummary,
  workGroupSummary,
} from "./activity-state.js";
import { reconcileChildren } from "./item-presentation.js";
import { renderImageViewGroup, setMarkdown } from "./media.js";
import { skillReadInfo } from "./tool-info.js";
import { renderToolOutput } from "./tool-output.js";
import { textContent } from "./user-content.js";

const COMMAND_GROUP_TITLE_CLEANUP_MS = 200;
const COMMAND_GROUP_ICON_CLEANUP_MS = 160;
const COMMAND_GROUP_DWELL_EPSILON_MS = 12;

function transitionNowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}
function commandGroupReducedMotion() {
  return typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
}
function commandGroupPageHidden() {
  return typeof document !== "undefined" && document.hidden === true;
}
function createCommandGroupTitleNode() {
  const title = element("span", "command-group-title");
  title.setAttribute("role", "status");
  title.setAttribute("aria-live", "polite");
  return title;
}
function writeCommandGroupTitleContent(node, presentation) {
  if (presentation.thinking) {
    setMarkdown(node, presentation.text, [], { inline: true });
    return;
  }
  node.markdownSource = null;
  node.markdownHtml = null;
  if (node.childElementCount > 0 || node.textContent !== presentation.text) node.textContent = presentation.text;
}
function commandGroupAriaLabel(presentation) {
  return presentation.description ? `${presentation.text}，${presentation.description}` : presentation.text;
}

function renderCommandGroup(
  items,
  previous,
  renderMessage,
  running = false,
  historyLoad = null,
  onScheduleHistoryLoad = null,
  preferActiveTool = false,
) {
  const records = Array.isArray(items) ? items : [];
  const group = previous?.classList?.contains("command-group") ? previous : element("details", "command-group");
  let state = group.commandGroupState;
  if (!state) {
    const summary = element("summary", "command-group-summary");
    const visual = element("span", "command-group-state");
    const titleStage = element("span", "command-group-title-stage");
    const title = createCommandGroupTitleNode();
    titleStage.append(title);
    const chevron = icon("chevron");
    chevron.classList.add("command-group-chevron");
    summary.append(visual, titleStage, chevron);
    const panel = element("div", "command-group-panel");
    group.append(summary, panel);
    state = {
      summary,
      visual,
      titleStage,
      title,
      panel,
      items: [],
      renderMessage: null,
      scrollTop: 0,
      openItems: new Set(),
      committed: null,
      committedAt: 0,
      pendingPresentation: null,
      pendingTimer: null,
      pendingDueAt: 0,
      idleGapKey: "",
      idleGapSince: 0,
      titleCleanupTimer: null,
      iconCleanupTimer: null,
      clearPendingTimer() {
        if (state.pendingTimer != null && typeof clearTimeout === "function") clearTimeout(state.pendingTimer);
        state.pendingTimer = null;
        state.pendingDueAt = 0;
      },
      clearExitGhosts() {
        if (state.titleCleanupTimer != null && typeof clearTimeout === "function") clearTimeout(state.titleCleanupTimer);
        state.titleCleanupTimer = null;
        if (state.iconCleanupTimer != null && typeof clearTimeout === "function") clearTimeout(state.iconCleanupTimer);
        state.iconCleanupTimer = null;
        for (const ghost of state.titleStage.querySelectorAll?.(":scope > .is-exiting") || []) ghost.remove?.();
        state.title.classList?.remove?.("is-entering");
        for (const ghost of state.visual.querySelectorAll?.(":scope > .is-exiting") || []) ghost.remove?.();
        for (const child of state.visual.children || []) child.classList?.remove?.("is-entering");
      },
      // 用户确认方案 A（折叠过程行渐缓与柔和过渡）：
      // 1. 仅作用于摘要行，展开态明细面板仍同步实时更新；
      // 2. 跨步骤切换至少停留 420ms（尾帧合并），工具间空窗兜底“正在思考”延迟 320ms 显现；
      // 3. 同条思考流式追加直通原地更新以保护流光相位；首帧、终态、切后台及减少动态效果零延迟收敛；
      // 4. 视觉过渡采用 180ms 纯 opacity 交叉淡入淡出，且旧文案锁定原宽度淡出避免长切短瞬间截断。
      applyPresentation(presentation, { animate = false, inlineStream = false } = {}) {
        const prev = state.committed;
        const active = presentation.active === true;
        const reduced = commandGroupReducedMotion() || commandGroupPageHidden() || typeof setTimeout !== "function";
        const useFade = animate && !inlineStream && !reduced && !!prev && group.isConnected !== false;
        const groupClass = `command-group${active ? " running" : ""}${presentation.thinking ? " thinking-group" : ""}`;
        if (group.className !== groupClass) group.className = groupClass;
        if (group.getAttribute("aria-busy") !== String(active)) group.setAttribute("aria-busy", String(active));
        const label = commandGroupAriaLabel(presentation);
        // 用户要求减少会话正文鼠标悬停时弹出的冗余浏览器默认 title，过程/思考汇总行仅保留 aria-label。
        if (state.summary.getAttribute("aria-label") !== label) {
          state.summary.setAttribute("aria-label", label);
        }
        if (state.icon !== presentation.icon) {
          if (state.iconCleanupTimer != null && typeof clearTimeout === "function") {
            clearTimeout(state.iconCleanupTimer);
            state.iconCleanupTimer = null;
          }
          for (const ghost of state.visual.querySelectorAll?.(":scope > .is-exiting") || []) ghost.remove?.();
          const currentIcon = state.visual.firstChild;
          if (useFade && currentIcon) {
            currentIcon.classList?.remove?.("is-entering");
            currentIcon.classList?.add?.("is-exiting");
            const freshIcon = icon(presentation.icon);
            freshIcon.classList?.add?.("is-entering");
            state.visual.append(freshIcon);
            state.iconCleanupTimer = setTimeout(() => {
              state.iconCleanupTimer = null;
              currentIcon.remove?.();
              freshIcon.classList?.remove?.("is-entering");
            }, COMMAND_GROUP_ICON_CLEANUP_MS);
          } else {
            state.visual.replaceChildren(icon(presentation.icon));
          }
          state.icon = presentation.icon;
        } else if (!useFade && (state.iconCleanupTimer != null || (state.visual.children?.length || 0) > 1)) {
          if (state.iconCleanupTimer != null && typeof clearTimeout === "function") {
            clearTimeout(state.iconCleanupTimer);
            state.iconCleanupTimer = null;
          }
          for (const ghost of state.visual.querySelectorAll?.(":scope > .is-exiting") || []) ghost.remove?.();
          for (const child of state.visual.children || []) child.classList?.remove?.("is-entering");
        }
        const titleClass = `command-group-title${active ? " working-label" : ""}${presentation.thinking ? " markdown-inline" : ""}`;
        const textOrModeChanged =
          !prev || prev.text !== presentation.text || prev.thinking !== presentation.thinking || prev.active !== active;
        if (useFade && textOrModeChanged) {
          if (state.titleCleanupTimer != null && typeof clearTimeout === "function") {
            clearTimeout(state.titleCleanupTimer);
            state.titleCleanupTimer = null;
          }
          for (const ghost of state.titleStage.querySelectorAll?.(":scope > .is-exiting") || []) ghost.remove?.();
          const exiting = state.title;
          const prevWidth = typeof exiting.getBoundingClientRect === "function" ? Math.ceil(exiting.getBoundingClientRect().width) : 0;
          const groupWidth = typeof group.getBoundingClientRect === "function" ? Math.floor(group.getBoundingClientRect().width) : 0;
          // 将旧标题节点原地降级为退场层，既保留行内代码样式又避免克隆 HTML 与被 refreshMarkdown 误扫。
          exiting.markdownSource = null;
          exiting.removeAttribute?.("role");
          exiting.removeAttribute?.("aria-live");
          exiting.setAttribute("aria-hidden", "true");
          exiting.className = "command-group-title is-exiting";
          if (prevWidth > 0 && exiting.style) {
            // 摘要行网格固定列宽：16px 图标 + 6px 间距 + 6px 间距 + 12px 箭头 = 40px，避免满宽退场文案压住箭头。
            const maxWidth = groupWidth > 48 ? groupWidth - 40 : prevWidth;
            exiting.style.width = `${Math.min(prevWidth, maxWidth)}px`;
          }
          const fresh = createCommandGroupTitleNode();
          fresh.className = `${titleClass} is-entering`;
          writeCommandGroupTitleContent(fresh, presentation);
          state.titleStage.replaceChildren(exiting, fresh);
          state.title = fresh;
          state.titleCleanupTimer = setTimeout(() => {
            state.titleCleanupTimer = null;
            exiting.remove?.();
            fresh.classList?.remove?.("is-entering");
          }, COMMAND_GROUP_TITLE_CLEANUP_MS);
        } else {
          if (state.titleCleanupTimer != null && typeof clearTimeout === "function") {
            clearTimeout(state.titleCleanupTimer);
            state.titleCleanupTimer = null;
          }
          for (const ghost of state.titleStage.querySelectorAll?.(":scope > .is-exiting") || []) ghost.remove?.();
          if (state.title.className !== titleClass) state.title.className = titleClass;
          writeCommandGroupTitleContent(state.title, presentation);
        }
        state.committed = presentation;
        state.idleGapKey = "";
        state.idleGapSince = 0;
        // 同条思考流式追加沿用该思考项的起始停留时间，避免结束思考后切到下一工具被多余拖延。
        if (!inlineStream || !state.committedAt) state.committedAt = transitionNowMs();
      },
      schedulePresentation(target, gapKey = "") {
        const prev = state.committed;
        const bypass = commandGroupReducedMotion() || commandGroupPageHidden() || typeof setTimeout !== "function";
        // 首帧、终态收敛（active=false）或降级模式直接落定，不引入延迟。
        if (bypass || !prev || !target.active) {
          state.clearPendingTimer();
          state.pendingPresentation = null;
          state.idleGapKey = "";
          state.idleGapSince = 0;
          const visualChanged =
            !!prev &&
            (prev.text !== target.text || prev.icon !== target.icon || prev.thinking !== target.thinking || prev.active !== target.active);
          state.applyPresentation(target, { animate: !bypass && visualChanged });
          return;
        }
        // 视觉内容未变：清理过时等待，仅静默同步计数 aria-label。
        if (prev.text === target.text && prev.icon === target.icon && prev.thinking === target.thinking && prev.active === target.active) {
          state.clearPendingTimer();
          state.pendingPresentation = null;
          state.idleGapKey = "";
          state.idleGapSince = 0;
          const label = commandGroupAriaLabel(target);
          if (state.summary.getAttribute("aria-label") !== label) state.summary.setAttribute("aria-label", label);
          state.committed = target;
          return;
        }
        // 同条 reasoning 项流式追加文本：直通原地更新，保持流光相位连续。
        if (prev.kind === "reasoning" && target.kind === "reasoning" && prev.itemId && prev.itemId === target.itemId) {
          state.clearPendingTimer();
          state.pendingPresentation = null;
          state.idleGapKey = "";
          state.idleGapSince = 0;
          state.applyPresentation(target, { animate: false, inlineStream: true });
          return;
        }
        const now = transitionNowMs();
        const elapsed = Math.max(0, now - state.committedAt);
        let waitMs = Math.max(0, WORK_SUMMARY_MIN_DWELL_MS - elapsed);
        if (target.kind === "idle-gap-thinking") {
          // 同一空窗期间重复触发重渲染时沿用首次进入空窗的时间戳，避免不断推迟 320ms 思考宽限导致饿死。
          if (state.idleGapKey !== gapKey || !state.idleGapSince) {
            state.idleGapKey = gapKey;
            state.idleGapSince = now;
          }
          const idleElapsed = Math.max(0, now - state.idleGapSince);
          waitMs = Math.max(waitMs, Math.max(0, WORK_SUMMARY_IDLE_GAP_MS - idleElapsed));
        } else {
          state.idleGapKey = "";
          state.idleGapSince = 0;
        }
        if (waitMs <= COMMAND_GROUP_DWELL_EPSILON_MS) {
          state.clearPendingTimer();
          state.pendingPresentation = null;
          state.idleGapKey = "";
          state.idleGapSince = 0;
          state.applyPresentation(target, { animate: true });
          return;
        }
        state.pendingPresentation = target;
        const desiredDueAt = now + waitMs;
        if (state.pendingTimer == null || Math.abs(desiredDueAt - state.pendingDueAt) > 10) {
          state.clearPendingTimer();
          state.pendingDueAt = desiredDueAt;
          state.pendingTimer = setTimeout(() => {
            state.pendingTimer = null;
            state.pendingDueAt = 0;
            state.idleGapKey = "";
            state.idleGapSince = 0;
            const next = state.pendingPresentation;
            state.pendingPresentation = null;
            if (!next || !group.isConnected) return;
            state.applyPresentation(next, { animate: !commandGroupPageHidden() && !commandGroupReducedMotion() });
          }, waitMs);
        }
      },
      flushTransition() {
        state.clearPendingTimer();
        state.clearExitGhosts();
        state.idleGapKey = "";
        state.idleGapSince = 0;
        const next = state.pendingPresentation;
        state.pendingPresentation = null;
        if (next && group.isConnected) state.applyPresentation(next, { animate: false });
      },
      cancelTransition() {
        state.clearPendingTimer();
        state.pendingPresentation = null;
        state.idleGapKey = "";
        state.idleGapSince = 0;
        state.clearExitGhosts();
      },
      renderBody() {
        const scrollTop = panel.childElementCount ? panel.scrollTop : state.scrollTop;
        if (panel.childElementCount)
          state.openItems = new Set(
            [...panel.querySelectorAll(":scope > details[data-command-group-item][open]")].map(node => node.dataset.commandGroupItem),
          );
        const pendingReopen = [];
        const children = state.items.map((item, index) => {
          const key = String(item.id ?? index);
          const node = state.renderMessage(item, true);
          node.dataset.commandGroupItem = key;
          if (
            node instanceof HTMLDetailsElement &&
            state.openItems.has(key) &&
            (!node.open || !node.querySelector(":scope > .tool-body"))
          ) {
            pendingReopen.push({ node, item });
          }
          return node;
        });
        if (state.historyLoad) children.unshift(state.historyLoad);
        // reconcileChildren 会在插入/跨分组迁移/同组重排后统一恢复全部子 .tool-output 滚动位置。
        reconcileChildren(panel, children);
        // 先完成 DOM 挂载再展开并调用 renderToolOutput，确保 output 拥有真实布局尺寸，流式输出初始定位不会在离屏时写 0 卡顶。
        for (const { node, item } of pendingReopen) {
          node.open = true;
          renderToolOutput(node, item, node._toolOutputOptions);
        }
        panel.scrollTop = scrollTop;
      },
      clearBody() {
        if (panel.childElementCount) {
          state.scrollTop = panel.scrollTop;
          state.openItems = new Set(
            [...panel.querySelectorAll(":scope > details[data-command-group-item][open]")].map(node => node.dataset.commandGroupItem),
          );
          // 外层工作分组收起时释放内部思考项的流式游标并拆除其瞬态 .tool-body，
          // 防止再次展开时带着收起前的旧游标重播打字机（命令项保留 .tool-body 以维持分页与滚动状态）。
          for (const child of panel.children) {
            const pacerKey = child.dataset?.streamKey || child.dataset?.key;
            if (pacerKey) {
              dropStreamPacerKey(pacerKey);
            }
            if (child.classList?.contains("reasoning-item")) {
              child.querySelector?.(":scope > .tool-body")?.remove();
            }
          }
        }
        panel.replaceChildren();
      },
    };
    group.commandGroupState = state;
    group.ontoggle = () => {
      if (!group.isConnected) return;
      if (group.open) {
        state.renderBody();
        if (state.historyLoad) (state.onScheduleHistoryLoad || scheduleHistoryLoad)(true);
      } else state.clearBody();
    };
  }
  state.items = records;
  state.renderMessage = renderMessage;
  state.historyLoad = historyLoad;
  state.onScheduleHistoryLoad = onScheduleHistoryLoad;
  const active = running;
  const presentation = workGroupSummary(records, active, { preferActiveTool });
  if (!records.length && historyLoad) {
    presentation.text = "较早的过程记录";
    presentation.description = "展开后加载较早的过程记录";
    presentation.active = false;
    presentation.kind = "summary";
    presentation.itemId = "history";
  }
  const lastRecord = records.at(-1);
  const gapKey = presentation.kind === "idle-gap-thinking" ? `${lastRecord?.id ?? ""}:${records.length}` : "";
  state.schedulePresentation(presentation, gapKey);
  if (group.open) state.renderBody();
  else state.clearBody();
  return group;
}
export function renderActivity(
  turn,
  work,
  running,
  collapsible,
  renderMessage,
  showSummary = true,
  historyLoad = null,
  passiveStartedAtMs = null,
  ctx = null,
) {
  const activitiesMap = ctx?.renderedActivities || renderedActivities;
  const activeThread = ctx && Object.hasOwn(ctx, "thread") ? ctx.thread : readMainSessionState().thread;
  const scheduleRender = ctx?.scheduleMessages || scheduleMessages;
  const scheduleLoad = ctx?.scheduleHistoryLoad || scheduleHistoryLoad;
  const locked = ctx?.compactionLocked ? ctx.compactionLocked() : compactionLocked();
  // 区分“带较早过程记录按钮的空占位”与“纯等待思考占位”，防止同轮存在 pendingSteering 时与底部 pending-thinking 键冲突覆盖。
  const key = `${turn.id}:${work[0]?.id || (historyLoad ? "history-load-pending" : "pending-thinking")}`;
  let activity = activitiesMap.get(key);
  if (!activity && work.length) {
    const pendingKey = `${turn.id}:pending-thinking`;
    activity = activitiesMap.get(pendingKey);
    if (activity) activitiesMap.delete(pendingKey);
  }
  if (!activity) {
    const previous = work.map(item => activitiesMap.get(`${turn.id}:${item.id}`)).find(Boolean);
    const node = element("details", "activity-group");
    const summary = element("summary", "activity-summary"),
      state = element("span"),
      label = element("span");
    const body = element("div", "activity-body");
    summary.append(state, label, icon("chevron"));
    node.append(summary, body);
    activity = {
      node,
      summary,
      state,
      label,
      body,
      manualOpen: previous?.manualOpen ?? null,
      scheduleRender,
      scheduleLoad,
      commandGroups: new Map(previous?.commandGroups),
      imageGroups: new Map(previous?.imageGroups),
    };
    summary.onclick = event => {
      if (!activity.collapsible) {
        event.preventDefault();
        return;
      }
      activity.manualOpen = !node.open;
    };
    node.ontoggle = () => {
      if (!node.isConnected) return;
      if (node.open) {
        restoreTrackedScrollersIn(body, ".tool-output");
      } else {
        markTrackedScrollersHiddenIn(body, ".tool-output");
      }
      activity.scheduleRender();
      if (node.open && activity.historyLoad) activity.scheduleLoad(true);
    };
  }
  activity.scheduleRender = scheduleRender;
  activity.scheduleLoad = scheduleLoad;
  activitiesMap.set(key, activity);
  const { node, summary, state, label, body } = activity;
  if (activity.historyLoad !== historyLoad) activity.historyLoad?.remove();
  activity.historyLoad = historyLoad;
  node.dataset.activityKey = key;
  activity.turn = turn;
  activity.work = work;
  activity.running = running;
  activity.workCount = work.length;
  activity.showSummary = showSummary;
  activity.passiveStartedAtMs = passiveStartedAtMs;
  activity.nativeDialog = ctx && Object.hasOwn(ctx, "nativeDialog") ? (ctx.nativeDialog ?? null) : undefined;
  collapsible &&= showSummary;
  activity.collapsible = collapsible;
  node.classList.toggle("collapsible", collapsible);
  node.classList.toggle("activity-continuation", !showSummary);
  const open = collapsible ? (activity.manualOpen ?? false) : true;
  if (node.open !== open) {
    if (!open) {
      markTrackedScrollersHiddenIn(body, ".tool-output");
    }
    node.open = open;
    if (open) {
      restoreTrackedScrollersIn(body, ".tool-output");
    }
  }
  summary.className = `activity-summary${collapsible ? "" : " uncollapsible"}`;
  summary.hidden = !showSummary;
  summary.removeAttribute("role");
  state.className = "activity-complete";
  label.className = "";
  updateActivitySummary(activity);
  const activeFlags = activeThread?.status?.status?.activeFlags || activeThread?.status?.activeFlags || [];
  const working =
    running &&
    !locked &&
    !activeThread?.requests?.length &&
    !activeFlags.some(flag => ["waitingOnApproval", "waitingOnUserInput"].includes(flag));
  if (
    node.open ||
    (!working &&
      [...activity.commandGroups.values()].some(
        group => group.classList.contains("running") || group.commandGroupState?.pendingTimer != null,
      ))
  ) {
    const children = [],
      commandKeys = new Set(),
      imageKeys = new Set();
    let pendingHistoryLoad = historyLoad;
    let previousHistoryGroup = activity.commandGroups.get("history");
    if (!work.length && working && ctx?.deferWorkingBelow !== true) {
      const thinking = body.querySelector(":scope > .thinking-status") || element("div", "thinking-status working-label", "正在思考");
      thinking.setAttribute("role", "status");
      children.push(thinking);
    }
    const visibleWork = work.filter(
      item =>
        !["agentMessage", "plan"].includes(item.type) || stripGoalSentinelForDisplay(textContent(item), { streaming: running }).trim(),
    );
    const isCommandRecord = item =>
      item.type === "commandExecution"
        ? !skillReadInfo(item)
        : ["fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "reasoning"].includes(item.type);
    for (let index = 0; index < visibleWork.length; ) {
      if (visibleWork[index].type === "imageView") {
        const records = [];
        while (index < visibleWork.length && visibleWork[index].type === "imageView") records.push(visibleWork[index++]);
        const imageKey = records[0].id;
        const group = renderImageViewGroup(records, activity.imageGroups.get(imageKey));
        activity.imageGroups.set(imageKey, group);
        imageKeys.add(imageKey);
        children.push(group);
        continue;
      }
      if (!isCommandRecord(visibleWork[index])) {
        children.push(renderMessage(visibleWork[index++], true));
        continue;
      }
      const records = [];
      while (index < visibleWork.length && isCommandRecord(visibleWork[index])) records.push(visibleWork[index++]);
      const commandKey = records[0].id;
      // 底部已挂载待生效引导气泡并把“正在思考”指示器下移承接时，上方活动组仅保留真实进行中工具/命令的活跃态，
      // 处于纯思考或工具间空窗时收敛为安静汇总行，避免上下同时出现两个重复的“正在思考”。
      const deferWorkingBelow = ctx?.deferWorkingBelow === true;
      const hasActiveNonReasoning = records.some(item => item.type !== "reasoning" && ["inProgress", "running"].includes(item.status));
      const active =
        working &&
        (deferWorkingBelow
          ? hasActiveNonReasoning
          : records.some(item => ["inProgress", "running"].includes(item.status)) || records.at(-1) === turn.items?.at(-1));
      const previous =
        activity.commandGroups.get(commandKey) ||
        records.map(item => activity.commandGroups.get(item.id)).find(Boolean) ||
        previousHistoryGroup;
      previousHistoryGroup = null;
      const group = renderCommandGroup(records, previous, renderMessage, active, pendingHistoryLoad, scheduleLoad, deferWorkingBelow);
      pendingHistoryLoad = null;
      activity.commandGroups.set(commandKey, group);
      commandKeys.add(commandKey);
      children.push(group);
    }
    if (pendingHistoryLoad) {
      const group = renderCommandGroup([], activity.commandGroups.get("history"), renderMessage, false, pendingHistoryLoad, scheduleLoad);
      activity.commandGroups.set("history", group);
      commandKeys.add("history");
      children.unshift(group);
    }
    reconcileChildren(body, children);
    const activeGroups = new Set([...commandKeys].map(k => activity.commandGroups.get(k)));
    for (const [oldKey, oldGroup] of activity.commandGroups.entries()) {
      if (commandKeys.has(oldKey)) continue;
      if (!activeGroups.has(oldGroup)) oldGroup?.commandGroupState?.cancelTransition?.();
      activity.commandGroups.delete(oldKey);
    }
    for (const key of activity.imageGroups.keys()) if (!imageKeys.has(key)) activity.imageGroups.delete(key);
  } else if (!node.open) {
    for (const group of activity.commandGroups.values()) {
      if (group?.commandGroupState?.pendingTimer != null) group.commandGroupState.flushTransition?.();
    }
  }
  return node;
}
