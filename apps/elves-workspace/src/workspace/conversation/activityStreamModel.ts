// 过程摘要 / 活动分组流式平滑模型（420ms dwell / 320ms idle-gap / 180ms crossfade）。
// 零 DOM、零 React 依赖，可由 Node 单测直接导入并与 React 视图层共用同一真源。

// 用户确认方案 A（docs/product-standards/core/product-behavior.md 第 66 行）：
// 折叠过程分组摘要行跨步骤切换至少停留 420ms（停留期内尾帧合并，不排队重播旧步骤）；
// 非思考项完成后的空窗兜底「正在思考」延迟 320ms 显现以吸收短间隙闪烁；
// 切换时使用 180ms 纯 opacity 交叉淡入淡出（退场 140ms 锁宽避免截断），prefers-reduced-motion 下归零。
export const ACTIVITY_DWELL_MS = 420;
export const THINKING_FALLBACK_DELAY_MS = 320;
export const ACTIVITY_CROSSFADE_MS = 180;
export const ACTIVITY_EXIT_MS = 140;

export type ActivityStepKind = "reasoning" | "idle-gap-thinking" | "command" | "fileChange" | "webSearch" | "tool" | "skill" | "summary";
export type ActivityStepStatus = "running" | "inProgress" | "completed" | "failed" | "interrupted" | "unknown";

export interface ActivityStepItem {
  readonly id: string;
  readonly kind: Exclude<ActivityStepKind, "idle-gap-thinking" | "summary">;
  readonly title: string;
  readonly status: ActivityStepStatus;
  readonly detail?: string;
  readonly command?: string;
  readonly output?: string;
  readonly outputDeferred?: boolean;
  readonly outputPreview?: string;
  readonly deferredByteLen?: number;
  readonly durationMs?: number | null;
}

export interface ActivityPresentation {
  readonly text: string;
  readonly kind: ActivityStepKind;
  readonly itemId: string;
  readonly active: boolean;
  readonly thinking: boolean;
  readonly icon: "thinking" | "terminal" | "file" | "globe" | "sparkles" | "settings";
  readonly description: string;
}

export interface ActivityDisplayState {
  readonly committed: ActivityPresentation | null;
  readonly committedAtMs: number;
  readonly pending: ActivityPresentation | null;
  readonly pendingDueAtMs: number;
  readonly idleGapKey: string;
  readonly idleGapSinceMs: number;
}

export type ActivityTransitionAction = "commit-immediate" | "commit-crossfade" | "commit-inline" | "schedule-wait" | "noop";

export interface ActivityTransitionInput {
  readonly current: ActivityDisplayState;
  readonly target: ActivityPresentation;
  readonly nowMs: number;
  readonly reducedMotion?: boolean;
  readonly pageHidden?: boolean;
  readonly pausedForApproval?: boolean;
  readonly gapKey?: string;
}

export interface ActivityTransitionResult {
  readonly nextState: ActivityDisplayState;
  readonly action: ActivityTransitionAction;
  readonly waitMs: number;
  readonly crossfadeMs: number;
}

export function createInitialActivityDisplayState(): ActivityDisplayState {
  return Object.freeze({
    committed: null,
    committedAtMs: 0,
    pending: null,
    pendingDueAtMs: 0,
    idleGapKey: "",
    idleGapSinceMs: 0,
  });
}

/** 根据系统减少动态效果偏好解析活动摘要交叉淡换时长（180ms 或 0ms）。 */
export function resolveActivityCrossfadeMs(reducedMotion = false): number {
  return reducedMotion ? 0 : ACTIVITY_CROSSFADE_MS;
}

function isStepInProgress(status: ActivityStepStatus): boolean {
  return status === "running" || status === "inProgress";
}

/** 将过程步骤列表归约为折叠摘要行展示模型（含运行态当前步骤、空窗思考兜底与结束态汇总）。 */
export function summarizeActivitySteps(steps: readonly ActivityStepItem[], running: boolean): ActivityPresentation {
  const commandCount = steps.filter(s => s.kind === "command").length;
  const fileCount = steps.filter(s => s.kind === "fileChange").length;
  const searchCount = steps.filter(s => s.kind === "webSearch").length;
  const toolCount = steps.filter(s => s.kind === "tool").length;
  const skillCount = steps.filter(s => s.kind === "skill").length;
  const reasoningCount = steps.filter(s => s.kind === "reasoning").length;
  const failedCount = steps.filter(s => s.status === "failed").length;

  const description = [
    commandCount ? `${commandCount} 条命令` : "",
    toolCount ? `${toolCount} 次工具调用` : "",
    fileCount ? `${fileCount} 个文件修改` : "",
    searchCount ? `${searchCount} 次网页搜索` : "",
    skillCount ? `${skillCount} 项技能` : "",
    reasoningCount ? `${reasoningCount} 条思考记录` : "",
    failedCount ? `${failedCount} 项失败，展开查看详情` : "",
  ]
    .filter(Boolean)
    .join("，");

  if (running) {
    const latest = steps[steps.length - 1];
    if (!latest) {
      return { text: "正在思考", kind: "idle-gap-thinking", itemId: "idle-gap-empty", active: true, thinking: true, icon: "thinking", description };
    }
    if (latest.kind !== "reasoning" && !isStepInProgress(latest.status)) {
      return { text: "正在思考", kind: "idle-gap-thinking", itemId: `idle-gap:${latest.id}`, active: true, thinking: true, icon: "thinking", description };
    }
    if (latest.kind === "reasoning") {
      return {
        text: latest.title.replace(/\s+/gu, " ").trim() || "正在思考",
        kind: "reasoning",
        itemId: latest.id,
        active: true,
        thinking: true,
        icon: "thinking",
        description,
      };
    }
    const labelMap: Record<Exclude<ActivityStepKind, "reasoning" | "idle-gap-thinking" | "summary">, string> = {
      command: "正在运行命令",
      fileChange: "正在修改文件",
      webSearch: "正在搜索网页",
      skill: "正在使用技能",
      tool: "正在执行操作",
    };
    const iconMap: Record<Exclude<ActivityStepKind, "reasoning" | "idle-gap-thinking" | "summary">, ActivityPresentation["icon"]> = {
      command: "terminal",
      fileChange: "file",
      webSearch: "globe",
      skill: "sparkles",
      tool: "settings",
    };
    return {
      text: latest.title.trim() || labelMap[latest.kind],
      kind: latest.kind,
      itemId: latest.id,
      active: true,
      thinking: false,
      icon: iconMap[latest.kind],
      description,
    };
  }

  const summaryParts: string[] = [];
  if (toolCount) summaryParts.push("使用了工具");
  if (skillCount) summaryParts.push("使用了技能");
  if (searchCount) summaryParts.push("搜索了网页");
  if (fileCount) summaryParts.push("编辑了文件");
  if (commandCount) summaryParts.push("运行了命令");
  const text = summaryParts.join("，") || (reasoningCount ? "已完成思考" : "已完成操作");
  const icon: ActivityPresentation["icon"] = searchCount
    ? "globe"
    : skillCount
      ? "sparkles"
      : fileCount
        ? "file"
        : commandCount
          ? "terminal"
          : reasoningCount
            ? "thinking"
            : "settings";

  return { text, kind: "summary", itemId: "summary", active: false, thinking: false, icon, description };
}

function sameVisualPresentation(left: ActivityPresentation, right: ActivityPresentation): boolean {
  return left.text === right.text && left.icon === right.icon && left.thinking === right.thinking && left.active === right.active;
}

/** 纯函数过程摘要状态转换器（420ms dwell / 320ms idle-gap / 180ms crossfade）。 */
export function computeActivityDisplayTransition(input: ActivityTransitionInput): ActivityTransitionResult {
  const { current, target, nowMs, reducedMotion = false, pageHidden = false, pausedForApproval = false, gapKey = target.itemId } = input;
  const bypass = reducedMotion || pageHidden || pausedForApproval;
  const prev = current.committed;

  if (bypass || !prev || !target.active) {
    const visualChanged = prev !== null && !sameVisualPresentation(prev, target);
    const crossfadeMs = !bypass && visualChanged ? resolveActivityCrossfadeMs(reducedMotion) : 0;
    return {
      nextState: Object.freeze({ committed: target, committedAtMs: nowMs, pending: null, pendingDueAtMs: 0, idleGapKey: "", idleGapSinceMs: 0 }),
      action: crossfadeMs > 0 ? "commit-crossfade" : "commit-immediate",
      waitMs: 0,
      crossfadeMs,
    };
  }

  if (sameVisualPresentation(prev, target)) {
    return {
      nextState: Object.freeze({
        committed: target,
        committedAtMs: current.committedAtMs,
        pending: null,
        pendingDueAtMs: 0,
        idleGapKey: "",
        idleGapSinceMs: 0,
      }),
      action: "noop",
      waitMs: 0,
      crossfadeMs: 0,
    };
  }

  if (prev.kind === "reasoning" && target.kind === "reasoning" && prev.itemId && prev.itemId === target.itemId) {
    return {
      nextState: Object.freeze({
        committed: target,
        committedAtMs: current.committedAtMs || nowMs,
        pending: null,
        pendingDueAtMs: 0,
        idleGapKey: "",
        idleGapSinceMs: 0,
      }),
      action: "commit-inline",
      waitMs: 0,
      crossfadeMs: 0,
    };
  }

  const elapsed = Math.max(0, nowMs - current.committedAtMs);
  let waitMs = Math.max(0, ACTIVITY_DWELL_MS - elapsed);
  let nextIdleGapKey = "";
  let nextIdleGapSinceMs = 0;

  if (target.kind === "idle-gap-thinking") {
    nextIdleGapKey = gapKey;
    nextIdleGapSinceMs = current.idleGapKey === gapKey && current.idleGapSinceMs > 0 ? current.idleGapSinceMs : nowMs;
    const idleElapsed = Math.max(0, nowMs - nextIdleGapSinceMs);
    waitMs = Math.max(waitMs, Math.max(0, THINKING_FALLBACK_DELAY_MS - idleElapsed));
  }

  const crossfadeMs = resolveActivityCrossfadeMs(reducedMotion);
  if (waitMs <= 0) {
    return {
      nextState: Object.freeze({ committed: target, committedAtMs: nowMs, pending: null, pendingDueAtMs: 0, idleGapKey: "", idleGapSinceMs: 0 }),
      action: crossfadeMs > 0 ? "commit-crossfade" : "commit-immediate",
      waitMs: 0,
      crossfadeMs,
    };
  }

  return {
    nextState: Object.freeze({
      committed: prev,
      committedAtMs: current.committedAtMs,
      pending: target,
      pendingDueAtMs: nowMs + waitMs,
      idleGapKey: nextIdleGapKey,
      idleGapSinceMs: nextIdleGapSinceMs,
    }),
    action: "schedule-wait",
    waitMs,
    crossfadeMs,
  };
}

/** 定时器到达或需要立即冲刷挂起尾帧时提交 pending。 */
export function flushPendingActivityTransition(current: ActivityDisplayState, nowMs: number, reducedMotion = false): ActivityTransitionResult {
  if (!current.pending) {
    return { nextState: current, action: "noop", waitMs: 0, crossfadeMs: 0 };
  }
  const crossfadeMs = resolveActivityCrossfadeMs(reducedMotion);
  return {
    nextState: Object.freeze({
      committed: current.pending,
      committedAtMs: nowMs,
      pending: null,
      pendingDueAtMs: 0,
      idleGapKey: "",
      idleGapSinceMs: 0,
    }),
    action: crossfadeMs > 0 ? "commit-crossfade" : "commit-immediate",
    waitMs: 0,
    crossfadeMs,
  };
}
