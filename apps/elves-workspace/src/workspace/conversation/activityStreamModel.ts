// 过程摘要 / 活动分组流式平滑模型（N1-D 840ms 档：840ms dwell / 320ms idle-gap / 560ms exit / 120ms delay + 680ms enter）。
// 零 DOM、零 React 依赖，可由 Node 单测直接导入并与 React 视图层共用同一真源。

// 用户确认 N1-D 840ms 档方案（2026-12-23 由原 0.5× 1680ms 等比收回至 1× 节奏，docs/product-standards/core/product-behavior.md 第 80 行）：
// 折叠过程分组摘要行跨步骤切换至少停留 840ms（覆盖 120ms + 680ms = 800ms 完整过渡并留 40ms 余量，避免打断闪烁；
// 停留期内仅覆盖保留最新一次状态，不排队不积压；<=12ms 容差直接提交，定时器偏差 <=10ms 不重建）；
// 非思考项完成后的空窗兜底「正在思考」延迟 320ms 显现以吸收短间隙闪烁；
// 切换时将标题与折叠箭头合并为同一单元，采用 48% 宽柔边渐变遮罩从左向右微错峰扫换（退场 560ms / 入场延迟 120ms 后 680ms），
// 箭头零滑动随所属内容一体出现或消失；prefers-reduced-motion 下归零。
import { stripActivityTitleEmphasis } from "./activityTitleEmphasis";
import {
  type ToolPresentationIcon,
  type ToolResultPart,
  genericToolPresentation,
  isBuiltinToolStep,
  resolveIntegrationToolName,
} from "./toolPresentationModel";

export const ACTIVITY_DWELL_MS = 840;
export const ACTIVITY_DWELL_EPSILON_MS = 12;
export const ACTIVITY_DWELL_TIMER_JITTER_MS = 10;
export const THINKING_FALLBACK_DELAY_MS = 320;
export const ACTIVITY_ENTER_DELAY_MS = 120;
export const ACTIVITY_CROSSFADE_MS = 680;
export const ACTIVITY_EXIT_MS = 560;
export const ACTIVITY_EXIT_START_OPACITY = 1;
export const ACTIVITY_EXIT_MIN_VISIBLE_OPACITY = 0.05;
export const ACTIVITY_CROSSFADE_FALLBACK_EXTRA_MS = 120;

export type ActivityStepKind =
  "reasoning" | "idle-gap-thinking" | "command" | "fileChange" | "webSearch" | "tool" | "dynamicToolCall" | "imageView" | "skill" | "summary";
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
  readonly server?: string;
  readonly tool?: string;
  readonly query?: string;
  readonly action?: { readonly query?: string };
  readonly exitCode?: number | null;
  readonly backgroundStatus?: string;
  readonly paths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly remoteImages?: readonly Record<string, unknown>[];
  readonly imageUrl?: string;
  readonly source?: string;
  readonly pluginId?: string;
  readonly arguments?: Record<string, unknown>;
  readonly argumentsText?: string;
  readonly toolSurface?: Record<string, unknown>;
  readonly resultParts?: readonly ToolResultPart[];
  readonly backgroundKind?: string;
  readonly backgroundOutputTruncated?: boolean;
  readonly backgroundSummary?: string;
  readonly deferredBlobId?: string;
  readonly error?: string;
}

export interface ActivityPresentation {
  readonly text: string;
  readonly kind: ActivityStepKind;
  readonly itemId: string;
  readonly active: boolean;
  readonly thinking: boolean;
  readonly icon: ToolPresentationIcon;
  readonly description: string;
}

export type ActivityBlockEntry =
  | { readonly kind: "command-group"; readonly id: string; readonly steps: readonly ActivityStepItem[] }
  | { readonly kind: "image-view-group"; readonly id: string; readonly steps: readonly ActivityStepItem[] }
  | { readonly kind: "skill-read"; readonly id: string; readonly step: ActivityStepItem };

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

/** 判断停留等待定时器是否需要新建或重建（对齐 6072e9be6 activity.js:249，到期差值 <=10ms 时复用原定时器做尾帧合并）。 */
export function shouldResetActivityDwellTimer(hasActiveTimer: boolean, prevDueAtMs: number, nextDueAtMs: number): boolean {
  return !hasActiveTimer || Math.abs(nextDueAtMs - prevDueAtMs) > ACTIVITY_DWELL_TIMER_JITTER_MS;
}

/**
 * 计算退场旧标题锁宽上限（对齐 6072e9be6 activity.js:161-163）：
 * 摘要行网格固定列宽为 16px 图标 + 6px 间距 + 6px 间距 + 12px 箭头 = 40px；
 * 容器宽度 > 48px 时以 groupWidth - 40 封顶，避免退场文案压住右侧箭头。
 */
export function resolveActivityExitingTitleWidthPx(prevWidth: number, groupWidth: number): number | null {
  const normalizedPrev = Number.isFinite(prevWidth) ? Math.ceil(prevWidth) : 0;
  if (normalizedPrev <= 0) return null;
  const normalizedGroup = Number.isFinite(groupWidth) ? Math.floor(groupWidth) : 0;
  const maxWidth = normalizedGroup > 48 ? normalizedGroup - 40 : normalizedPrev;
  return Math.min(normalizedPrev, maxWidth);
}

/** 根据系统减少动态效果偏好解析活动摘要扫换入场时长（680ms 或 0ms）。 */
export function resolveActivityCrossfadeMs(reducedMotion = false): number {
  return reducedMotion ? 0 : ACTIVITY_CROSSFADE_MS;
}

/** 计算标题扫换动画兜底清理超时（覆盖入场延迟 + 入场时长与退场时长最大值，避免提前截断）。 */
export function resolveActivityCrossfadeFallbackMs(crossfadeMs: number): number {
  return Math.max(crossfadeMs + ACTIVITY_ENTER_DELAY_MS, ACTIVITY_EXIT_MS) + ACTIVITY_CROSSFADE_FALLBACK_EXTRA_MS;
}

/**
 * 计算离场标题起始不透明度（对齐 DESIGN.md 第 99.6 条反向打断无缝衔接）：
 * - 常规满不透明度切走返回 0.85；
 * - 过渡中被二次打断且上一新标题尚在半淡入态时，承接其实时不透明度（<=0.85）避免向上跳亮；
 * - 若上一新标题仍处于 0~50ms 隐身段（<=0.05，用户从未看到），返回 0 跳过虚假残影。
 */
export function resolveActivityExitStartOpacity(currentOpacity: number | null | undefined): number {
  if (typeof currentOpacity !== "number" || !Number.isFinite(currentOpacity)) return ACTIVITY_EXIT_START_OPACITY;
  const clamped = Math.max(0, Math.min(1, currentOpacity));
  if (clamped <= ACTIVITY_EXIT_MIN_VISIBLE_OPACITY) return 0;
  return Math.min(ACTIVITY_EXIT_START_OPACITY, Math.round(clamped * 1000) / 1000);
}

/** 判断活动展示状态是否发生需要同步给 React 视图层的变化，避免高频流式 noop 触发多余同步 layout 重渲染。 */
export function hasActivityDisplayStateChanged(prev: ActivityDisplayState, next: ActivityDisplayState): boolean {
  if (prev === next) return false;
  const prevCommitted = prev.committed;
  const nextCommitted = next.committed;
  if (prevCommitted === null || nextCommitted === null) {
    if (prevCommitted !== nextCommitted) return true;
  } else if (
    prevCommitted.text !== nextCommitted.text ||
    prevCommitted.kind !== nextCommitted.kind ||
    prevCommitted.icon !== nextCommitted.icon ||
    prevCommitted.active !== nextCommitted.active ||
    prevCommitted.thinking !== nextCommitted.thinking ||
    prevCommitted.description !== nextCommitted.description ||
    prevCommitted.itemId !== nextCommitted.itemId
  ) {
    return true;
  }
  return prev.pending !== next.pending;
}

/**
 * 判断摘要标题本身是否需要播放交叉淡换（对齐 6072e9be6 activity.js:66 并排除纯图标切换的同文叠影）：
 * 仅当展示文案变化，或思考态星号轻量强调解析开关变化时才触发标题退场/入场动画；
 * 仅图标变化由左侧 CommandGroupStateIcon 独立淡换，避免相同文字原地叠印。
 */
export function shouldCrossfadeActivityTitle(prev: ActivityPresentation | null | undefined, next: ActivityPresentation | null | undefined): boolean {
  if (!prev || !next) return false;
  if (prev.text !== next.text) return true;
  const prevReasoning = prev.kind === "reasoning";
  const nextReasoning = next.kind === "reasoning";
  return prevReasoning !== nextReasoning && prev.text.includes("*");
}

function isStepInProgress(status: ActivityStepStatus): boolean {
  return status === "running" || status === "inProgress";
}

/** 归一化步骤类型（兼容测试与历史投影中传入的 thinking 别名）。 */
export function normalizeActivityStepKind(kind: string): Exclude<ActivityStepKind, "idle-gap-thinking" | "summary"> {
  if (kind === "thinking" || kind === "reasoning") return "reasoning";
  if (kind === "command" || kind === "commandExecution") return "command";
  if (kind === "fileChange") return "fileChange";
  if (kind === "webSearch") return "webSearch";
  if (kind === "dynamicToolCall") return "dynamicToolCall";
  if (kind === "imageView") return "imageView";
  if (kind === "skill") return "skill";
  return "tool";
}

/** 对齐 6072e9be6:items.js，思考步骤标题固定按状态返回，不以正文首句覆写标题。 */
export function resolveReasoningStepTitle(status: ActivityStepStatus): string {
  if (isStepInProgress(status)) return "正在思考";
  if (status === "completed") return "已完成思考";
  return "思考";
}

/** 对齐 6072e9be6:tool-info.js，MCP / 动态工具标题分隔符统一使用 ` · `（不再用 `/`）。 */
export function formatMcpStepTitle(step: ActivityStepItem): string {
  const server = typeof step.server === "string" ? step.server.trim() : "";
  const tool = typeof step.tool === "string" ? step.tool.trim() : "";
  if (server && tool) return `${server} · ${tool}`;
  if (tool) return tool;
  if (server) return server;
  const raw = (step.title || "").trim();
  if (!raw) return "工具调用";
  // 兼容上游投影暂仍按 "server / tool" 拼接的情况，统一转为旧版中点分隔符
  if (raw.includes(" / ") && !/^[a-zA-Z]:[\\/]|^\/|^\.\.?\//.test(raw)) {
    return raw.replace(/\s+\/\s+/g, " · ");
  }
  return raw;
}

/** 对齐 6072e9be6:items.js，读取网页搜索词（依次兼容 query / action.query / 非默认 title）。 */
export function resolveWebSearchQuery(step: ActivityStepItem): string {
  const direct = typeof step.query === "string" ? step.query.trim() : "";
  if (direct) return direct;
  const fromAction = typeof step.action?.query === "string" ? step.action.query.trim() : "";
  if (fromAction) return fromAction;
  const title = (step.title || "").trim();
  if (title && title !== "webSearch" && title !== "搜索网页") return title;
  return "";
}

/** I-08：计算 imageView 分组标题（对齐 6072e9be6:activity.js）。 */
export function resolveImageViewSummaryLabel(steps: readonly ActivityStepItem[]): string {
  if (steps.some(step => isStepInProgress(step.status))) return "正在查看图像";
  if (steps.some(step => step.status === "failed")) return "图像查看失败";
  let imageCount = 0;
  for (const step of steps) {
    const remoteCount = Array.isArray(step.remoteImages) ? step.remoteImages.length : 0;
    const pathCount = Array.isArray(step.imagePaths) ? step.imagePaths.length : 0;
    const singleCount = step.imageUrl || step.source ? 1 : 0;
    imageCount += Math.max(remoteCount, pathCount, singleCount, 1);
  }
  return imageCount > 1 ? `已查看 ${imageCount} 张图像` : "已查看图像";
}

/**
 * 将活动步骤切分为旧版中层折叠块（对齐 6072e9be6:assets/harness/features/messages/activity.js）：
 * - 连续的思考/命令/文件变更/搜索/工具/动态工具并入可折叠 command-group；
 * - 连续的 imageView 并入独立 image-view-group（默认展开，展示缩略图条）；
 * - skill 步骤保留独立只读行。
 */
export function splitActivityBlocks(steps: readonly ActivityStepItem[]): readonly ActivityBlockEntry[] {
  const blocks: ActivityBlockEntry[] = [];
  let commandBucket: ActivityStepItem[] = [];
  let imageBucket: ActivityStepItem[] = [];
  let blockSeq = 0;

  const flushCommands = () => {
    if (commandBucket.length === 0) return;
    blockSeq += 1;
    blocks.push({ kind: "command-group", id: `cmd-group-${blockSeq}`, steps: commandBucket });
    commandBucket = [];
  };

  const flushImages = () => {
    if (imageBucket.length === 0) return;
    blockSeq += 1;
    blocks.push({ kind: "image-view-group", id: `img-group-${blockSeq}`, steps: imageBucket });
    imageBucket = [];
  };

  for (const step of steps) {
    const kind = normalizeActivityStepKind(step.kind);
    if (kind === "imageView") {
      flushCommands();
      imageBucket.push(step);
      continue;
    }
    if (kind === "skill") {
      flushCommands();
      flushImages();
      blockSeq += 1;
      blocks.push({ kind: "skill-read", id: `skill-${step.id}-${blockSeq}`, step });
      continue;
    }
    flushImages();
    commandBucket.push(step);
  }

  flushCommands();
  flushImages();
  return blocks;
}

/**
 * 对齐基线 v0.1.3（item-presentation.js:246-367）：
 * - Claude / Antigravity 内置工具按原生语义映射为中文动作 + 文件名/关键参数；
 * - 外部 MCP / Codex 工具优先取 `arguments.title`（如 `Run mcp_fastsh_run`），缺失时回退可读中点标题。
 */
export function formatReadableToolTitle(step: ActivityStepItem): string {
  return genericToolPresentation(step).description;
}

/** 对齐基线 v0.1.3（item-presentation.js:353-367）：判定是否为浏览器类工具。 */
export function isBrowserToolStep(step: ActivityStepItem): boolean {
  return (
    genericToolPresentation(step).icon === "globe" ||
    /(?:^|[\s_-])(?:browser|chrome|cua)(?:$|[\s_-])/iu.test(`${step.server || ""} ${step.tool || ""} ${step.title || ""}`)
  );
}

/** 对齐 6072e9be6:items.js:290-297，文件修改步骤行仅展示文件名基名，以中文顿号分隔。 */
export function formatFileChangeBasenames(step: ActivityStepItem): string {
  if (step.paths && step.paths.length > 0) {
    return step.paths
      .map(
        p =>
          String(p || "")
            .split(/[\\/]/u)
            .at(-1) || p,
      )
      .filter(Boolean)
      .join("、");
  }
  const fallback = (step.title || "").replace(/^(?:文件变更|修改文件)\s*[·:/-]\s*/u, "").trim();
  if (!fallback) return "";
  return fallback
    .split(/[,，、]\s*/u)
    .map(
      p =>
        String(p || "")
          .split(/[\\/]/u)
          .at(-1) || p,
    )
    .filter(Boolean)
    .join("、");
}

/** 计算外层 `<details class="activity-group">` 的总览摘要文案（去掉「活动」过渡字样，无具体进行中步骤时统一按「已处理 1秒 / 用时 1秒」起步）。 */
export function summarizeOuterActivityLabel(steps: readonly ActivityStepItem[], running: boolean): string {
  if (running) {
    const activeStep = [...steps].reverse().find(step => isStepInProgress(step.status));
    if (!activeStep) return "已处理 1秒";
    const kind = normalizeActivityStepKind(activeStep.kind);
    if (kind === "reasoning") return "正在思考";
    if (kind === "command") return "正在运行命令";
    if (kind === "fileChange") return "正在编辑文件";
    if (kind === "webSearch") return "正在搜索网页";
    if (kind === "imageView") return "正在查看图像";
    if (kind === "skill") return "正在使用技能";
    return "正在调用工具";
  }
  return "用时 1秒";
}

/** 将过程步骤列表归约为折叠摘要行展示模型（含运行态当前步骤、空窗思考兜底与结束态汇总）。 */
export function summarizeActivitySteps(
  steps: readonly ActivityStepItem[],
  running: boolean,
  options?: { readonly preferActiveTool?: boolean },
): ActivityPresentation {
  const preferActiveTool = options?.preferActiveTool === true;
  const kinds = steps.map(step => normalizeActivityStepKind(step.kind));
  const commandCount = kinds.filter(k => k === "command").length;
  const fileCount = kinds.filter(k => k === "fileChange").length;
  const searchCount = kinds.filter(k => k === "webSearch").length;
  const toolCount = kinds.filter(k => k === "tool" || k === "dynamicToolCall").length;
  const imageCount = kinds.filter(k => k === "imageView").length;
  const skillCount = kinds.filter(k => k === "skill").length;
  const reasoningCount = kinds.filter(k => k === "reasoning").length;
  const failedCount = steps.filter(
    s => s.status === "failed" || (normalizeActivityStepKind(s.kind) === "command" && typeof s.exitCode === "number" && s.exitCode !== 0),
  ).length;
  const changedPaths = new Set(
    steps
      .filter(s => normalizeActivityStepKind(s.kind) === "fileChange")
      .flatMap(s => s.paths ?? [])
      .filter(Boolean),
  );

  // 按 6072e9be6 恢复（LP-0615）：旧位置 assets/harness/features/messages/activity-state.js:263；
  // 无具体路径时展示“有文件修改”，避免多条 fileChange 修改同一文件时以条目数冒充文件数。
  const description = [
    commandCount ? `${commandCount} 条命令` : "",
    toolCount ? `${toolCount} 次工具调用` : "",
    fileCount ? (changedPaths.size ? `${changedPaths.size} 个文件修改` : "有文件修改") : "",
    searchCount ? `${searchCount} 次网页搜索` : "",
    imageCount ? `${imageCount} 次查看图像` : "",
    skillCount ? `${skillCount} 项技能` : "",
    reasoningCount ? `${reasoningCount} 条思考记录` : "",
    failedCount ? `${failedCount} 项失败，展开查看详情` : "",
  ]
    .filter(Boolean)
    .join("，");

  // 按 6072e9be6 恢复（LP-0051）：旧位置 assets/harness/features/messages/activity-state.js:218-235；
  // 底部已挂载待生效引导并把“正在思考”下移承接时（preferActiveTool=true），
  // 仅以最后一个进行中的非思考工具项作为活跃摘要，避免并行工具伴随末尾思考项导致上下重复渲染“正在思考”。
  const preferredTool =
    running && preferActiveTool
      ? ([...steps].reverse().find(step => normalizeActivityStepKind(step.kind) !== "reasoning" && isStepInProgress(step.status)) ?? null)
      : null;
  const effectiveRunning = running && (!preferActiveTool || Boolean(preferredTool));

  if (effectiveRunning) {
    const latest = preferActiveTool ? preferredTool : steps[steps.length - 1];
    if (!latest) {
      return { text: "正在思考", kind: "idle-gap-thinking", itemId: "idle-gap-empty", active: true, thinking: true, icon: "thinking", description };
    }
    const latestKind = normalizeActivityStepKind(latest.kind);
    if (!preferActiveTool && latestKind !== "reasoning" && !isStepInProgress(latest.status)) {
      return { text: "正在思考", kind: "idle-gap-thinking", itemId: `idle-gap:${latest.id}`, active: true, thinking: true, icon: "thinking", description };
    }
    if (latestKind === "reasoning") {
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
    // 对齐基线 v0.1.3（activity-state.js:200-221）：
    // 命令/文件变更/网页搜索运行中固定展示动作语义文案；通用工具展示 genericToolPresentation 的中文/可读标题与对应语义图标。
    if (latestKind === "tool" || latestKind === "dynamicToolCall") {
      const presentation = genericToolPresentation(latest);
      return {
        text: presentation.description || "正在执行操作",
        kind: latestKind,
        itemId: latest.id,
        active: true,
        thinking: false,
        icon: presentation.icon,
        description,
      };
    }
    const labelMap: Record<Exclude<ActivityStepKind, "reasoning" | "idle-gap-thinking" | "summary" | "tool" | "dynamicToolCall">, string> = {
      command: "正在运行命令",
      fileChange: "正在修改文件",
      webSearch: "正在搜索网页",
      imageView: "正在查看图像",
      skill: "正在使用技能",
    };
    const iconMap: Record<
      Exclude<ActivityStepKind, "reasoning" | "idle-gap-thinking" | "summary" | "tool" | "dynamicToolCall">,
      ActivityPresentation["icon"]
    > = {
      command: "terminal",
      fileChange: "file",
      webSearch: "globe",
      imageView: "image",
      skill: "sparkles",
    };
    return {
      text: labelMap[latestKind],
      kind: latestKind,
      itemId: latest.id,
      active: true,
      thinking: false,
      icon: iconMap[latestKind],
      description,
    };
  }

  // 用户要求（2026-12-18 15:38，1:1 对齐基线 v0.1.3 activity-state.js:164-187,235-236）：
  // Claude 与 Antigravity 内置工具不是外部集成，按 explore 标记汇总为“浏览了文件 / 使用了工具”；
  // 外部 MCP / Codex 动态工具才按服务器名汇总为“已使用 <name> 集成”，绝不把 read_file 等内置工具误拼成外部集成。
  const toolSteps = steps.filter(s => {
    const k = normalizeActivityStepKind(s.kind);
    return k === "tool" || k === "dynamicToolCall";
  });
  const builtinTools = toolSteps.filter(isBuiltinToolStep);
  const integrationTools = toolSteps.filter(s => !isBuiltinToolStep(s));
  const explored = builtinTools.some(s => genericToolPresentation(s).explore === true);
  const usedBuiltinTools = builtinTools.some(s => genericToolPresentation(s).explore !== true);
  const integrationNames = [...new Set(integrationTools.map(resolveIntegrationToolName))];
  const joinedIntegrationName =
    integrationNames.length > 1 ? `${integrationNames.slice(0, -1).join("、")}和${integrationNames.at(-1)}` : (integrationNames[0] ?? "");
  const isIntegration = integrationNames.length > 0 && !integrationNames.includes("浏览器");
  const text =
    `${joinedIntegrationName ? `已使用 ${joinedIntegrationName}${isIntegration ? " 集成" : ""}` : ""}${explored ? "浏览了文件" : ""}${usedBuiltinTools ? "使用了工具" : ""}${skillCount ? "使用了技能" : ""}${searchCount ? "搜索了网页" : ""}${imageCount ? "查看了图像" : ""}${fileCount ? "编辑了多个文件" : ""}${commandCount ? "运行了命令" : ""}` ||
    (reasoningCount ? "思考" : "已完成操作");
  const icon: ActivityPresentation["icon"] =
    (integrationNames.length === 1 && ["Chrome", "Edge", "浏览器"].includes(joinedIntegrationName)) || (toolCount === 0 && searchCount > 0)
      ? "globe"
      : toolCount > 0
        ? "settings"
        : skillCount > 0
          ? "sparkles"
          : imageCount > 0
            ? "image"
            : fileCount > 0
              ? "file"
              : commandCount > 0
                ? "terminal"
                : reasoningCount > 0
                  ? "thinking"
                  : "terminal";

  return { text, kind: "summary", itemId: "summary", active: false, thinking: false, icon, description };
}

function sameVisualPresentation(left: ActivityPresentation, right: ActivityPresentation): boolean {
  return left.text === right.text && left.icon === right.icon && left.thinking === right.thinking && left.active === right.active;
}

/** 纯函数过程摘要状态转换器（840ms dwell / 320ms idle-gap / N1-D 840ms 档柔边扫换）。 */
export function computeActivityDisplayTransition(input: ActivityTransitionInput): ActivityTransitionResult {
  const { current, target, nowMs, reducedMotion = false, pageHidden = false, pausedForApproval = false, gapKey = target.itemId } = input;
  const bypass = reducedMotion || pageHidden || pausedForApproval;
  const prev = current.committed;

  if (bypass || !prev || !prev.active || !target.active) {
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
  // 对齐 6072e9be6 activity.js:21,239：剩余停留 <=12ms 直接提交过渡，避免只差几毫秒仍排短定时器。
  if (waitMs <= ACTIVITY_DWELL_EPSILON_MS) {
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

/**
 * 按 6072e9be6 恢复（LP-0051）：旧位置 assets/harness/features/messages/activity.js:479-490；判定中层命令组是否处于活跃流光态。
 * 调用方传入的 `isLastBlock` 必须同时满足位于整轮时间线最末尾段（`ownsLiveTail && idx === renderBlocks.length - 1`），
 * 避免同轮被 `contextCompaction` 等事件拆分后前置已完成段误触发空窗「正在思考」。
 */
export function resolveCommandGroupBlockRunning(
  steps: readonly ActivityStepItem[],
  effectiveWorking: boolean,
  deferWorkingBelow: boolean,
  isLastBlock: boolean,
): boolean {
  if (!effectiveWorking) return false;
  if (deferWorkingBelow) {
    return steps.some(step => normalizeActivityStepKind(step.kind) !== "reasoning" && isStepInProgress(step.status));
  }
  return isLastBlock || steps.some(step => isStepInProgress(step.status));
}

/** 按 6072e9be6 恢复（LP-0617）：空步骤且携带较早过程记录分页时展示「较早的过程记录」。 */
export function resolveCommandGroupHistoryPresentation(
  committed: ActivityPresentation,
  stepsLength: number,
  hasHistoryLoad: boolean,
): { readonly isHistoryOnly: boolean; readonly presentation: ActivityPresentation; readonly ariaLabel: string } {
  const isHistoryOnly = stepsLength === 0 && hasHistoryLoad;
  const presentation = isHistoryOnly
    ? { ...committed, text: "较早的过程记录", description: "展开后加载较早的过程记录", active: false, thinking: false }
    : committed;
  // 思考摘要展示层会解析成对 `*` 强调标记，无障碍标签同步去除星号以免朗读原始符号。
  const accessibleText = !isHistoryOnly && presentation.kind === "reasoning" ? stripActivityTitleEmphasis(presentation.text) : presentation.text;
  const ariaLabel = presentation.description ? `${accessibleText}，${presentation.description}` : accessibleText;
  return { isHistoryOnly, presentation, ariaLabel };
}

export interface ActivityStepDisplayMeta {
  readonly kind: Exclude<ActivityStepKind, "idle-gap-thinking" | "summary">;
  readonly isGenericTool: boolean;
  readonly isRichWebSearch: boolean;
  readonly isRunning: boolean;
  readonly isFailed: boolean;
  readonly isInterrupted: boolean;
  readonly isCompactSummary: boolean;
  readonly showChevron: boolean;
  readonly hideReasoningGlyph: boolean;
  readonly reasoningBody: string;
  readonly genericToolTitle: string;
  readonly summaryPrefix: string;
  readonly summaryMeta: string;
  readonly statusTag: string;
  readonly summaryAriaLabel?: string;
}

/** 计算第 3 层单步工具/思考折叠项的展示文案、状态标签与可访问性描述（零 React/DOM 依赖）。 */
export function resolveActivityStepDisplayMeta(step: ActivityStepItem, backgroundLabel: string): ActivityStepDisplayMeta {
  const kind = normalizeActivityStepKind(step.kind);
  const isGenericTool = kind === "tool" || kind === "dynamicToolCall";
  const isRichWebSearch = kind === "webSearch" && (step.source === "claude" || step.source === "antigravity");
  const isRunning = isStepInProgress(step.status);
  const isFailed = step.status === "failed";
  const isInterrupted = step.status === "interrupted";
  // 用户要求（2026-12-24）：第 3 层 command 行（含 Antigravity 以 commandExecution 呈现的 MCP Tool 行与普通命令行）
  // 与 genericTool / reasoning 统一使用紧凑摘要，折叠箭头紧随文字或状态标签右侧 6px，不再被 flex-1 推至最右端。
  const isCompactSummary = isGenericTool || kind === "reasoning" || kind === "command";
  const showChevron = isGenericTool || kind === "command" || kind === "reasoning";
  const hideReasoningGlyph = kind === "reasoning" && !isRunning;

  let reasoningBody = "";
  if (kind === "reasoning") {
    const rawTitle = (step.title || "").trim();
    const rawDetail = (step.detail || "").trim();
    const isDefaultReasoningLabel = !rawTitle || rawTitle === "思考过程" || rawTitle === "正在思考" || rawTitle === "已完成思考" || rawTitle === "思考";
    if (!isDefaultReasoningLabel && rawTitle && !rawDetail.includes(rawTitle)) {
      reasoningBody = rawDetail ? `${rawTitle}\n\n${rawDetail}` : rawTitle;
    } else {
      reasoningBody = rawDetail || (isDefaultReasoningLabel ? "" : rawTitle);
    }
  }

  const genericToolTitle = isGenericTool ? formatReadableToolTitle(step) : "";
  const summaryPrefix =
    kind === "reasoning"
      ? resolveReasoningStepTitle(step.status)
      : kind === "command"
        ? isRunning && !step.backgroundStatus
          ? "正在运行"
          : backgroundLabel || (step.status === "completed" ? "已运行" : "执行命令")
        : kind === "webSearch"
          ? "搜索网页"
          : kind === "fileChange"
            ? "修改文件"
            : genericToolTitle;

  const summaryMeta =
    kind === "command"
      ? (step.command || (step.title !== "执行命令" ? step.title : "")).trim()
      : kind === "webSearch"
        ? resolveWebSearchQuery(step)
        : kind === "fileChange"
          ? formatFileChangeBasenames(step)
          : "";

  // 对齐基线 v0.1.3 items.js:234,297-298：通用工具运行态靠流光提示不叠“进行中”；非通用工具运行态（未转后台）展示“进行中”。
  const statusTag =
    !isGenericTool && isRunning && !step.backgroundStatus
      ? "进行中"
      : kind === "command" && typeof step.exitCode === "number" && step.exitCode !== 0
        ? `退出码 ${step.exitCode}`
        : isFailed
          ? "失败"
          : isInterrupted
            ? "已中断"
            : step.status === "unknown"
              ? "状态未知"
              : "";

  const summaryAriaLabel = isGenericTool
    ? isRunning
      ? `${genericToolTitle}，执行中`
      : statusTag
        ? `${genericToolTitle}，${statusTag}`
        : genericToolTitle
    : undefined;

  return {
    kind,
    isGenericTool,
    isRichWebSearch,
    isRunning,
    isFailed,
    isInterrupted,
    isCompactSummary,
    showChevron,
    hideReasoningGlyph,
    reasoningBody,
    genericToolTitle,
    summaryPrefix,
    summaryMeta,
    statusTag,
    summaryAriaLabel,
  };
}

export interface ExitingTitleGhost {
  readonly id: number;
  readonly text: string;
  readonly kind?: ActivityStepKind;
  readonly active?: boolean;
  readonly widthPx: number | null;
  readonly startOpacity: number;
}

export const nowTimestampMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

export interface ActivitySmoothedDisplayOptions {
  readonly groupId: string;
  readonly blockId: string;
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly preferActiveTool: boolean;
  readonly pausedForApproval: boolean;
  readonly reducedMotion: boolean;
  readonly isHistoryOnly?: boolean;
  readonly titleMeasureRef: { readonly current: HTMLSpanElement | null };
  readonly groupRef?: { readonly current: HTMLElement | null };
}
