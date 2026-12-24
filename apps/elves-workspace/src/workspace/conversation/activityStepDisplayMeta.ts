import {
  type ActivityStepItem,
  type ActivityStepKind,
  formatFileChangeBasenames,
  formatReadableToolTitle,
  isStepInProgress,
  normalizeActivityStepKind,
  resolveReasoningStepTitle,
  resolveWebSearchQuery,
} from "./activityStreamModel";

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
