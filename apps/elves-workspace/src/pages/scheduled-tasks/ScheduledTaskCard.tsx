import { Badge, Button, Icon, SkeletonBox, SkeletonLine, Switch, cn } from "@elves/ui";
import { ScheduledBrandIcon, ScheduledModelIcon } from "./ScheduledBrandIcon";
import {
  type ScheduledTaskRecord,
  extractBackendFromInstanceId,
  formatDateTimeMinute,
  formatRelativeTime,
  formatScheduleCadence,
  formatThinkingDepthLabel,
  getTaskStatusPresentation,
} from "./scheduledTasksModel";

export interface ScheduledTaskCardProps {
  task: ScheduledTaskRecord;
  instanceLabel: string;
  projectLabel: string;
  nowMs: number;
  expanded: boolean;
  running: boolean;
  togglingTarget: boolean | null;
  readOnly?: boolean;
  onToggleExpand: (taskId: string) => void;
  onOpenThread: (threadId: string) => void;
  onRun: (task: ScheduledTaskRecord) => void;
  onToggleEnabled: (task: ScheduledTaskRecord, nextEnabled: boolean) => void;
  onEdit: (task: ScheduledTaskRecord) => void;
  onDelete: (task: ScheduledTaskRecord) => void;
}

/*
 * 三层定时任务卡片（严格对齐 product-behavior.md 第 53 行与 DESIGN.md）：
 * - 顶栏：品牌图标、任务名称、状态圆点 Badge | 上次会话、锁宽 loading 立即运行、纯 Switch 启停、编辑与删除；
 * - 正文：2 行折叠提示词预览 + 可选行内失败告警与重试入口；
 * - 底栏：模型 / 思考深度 / 工作区项目 / 实例 与 执行计划 / 下次触发 / 上次执行摘要。
 */
export function ScheduledTaskCard({
  task,
  instanceLabel,
  projectLabel,
  nowMs,
  expanded,
  running,
  togglingTarget,
  readOnly = false,
  onToggleExpand,
  onOpenThread,
  onRun,
  onToggleEnabled,
  onEdit,
  onDelete,
}: ScheduledTaskCardProps) {
  const isRunning = task.status === "running" || running;
  const isToggling = togglingTarget !== null;
  const effectiveEnabled = isToggling ? togglingTarget : Boolean(task.enabled);
  const statusInfo = getTaskStatusPresentation(task);
  const isMuted = statusInfo.variant === "neutral";
  const backend = task.backend || extractBackendFromInstanceId(task.instanceId);

  const promptText = String(task.prompt || "").trim();
  const canExpandPrompt = promptText.length > 140 || promptText.split(/\r?\n/).length > 2;
  const errorText = String(task.lastError || "").trim();
  const thinkingDepthText = formatThinkingDepthLabel(task.reasoningEffort);
  const cadenceText = formatScheduleCadence(task.schedule);
  const nextText = task.nextRunAtMs
    ? `下次 ${formatDateTimeMinute(task.nextRunAtMs)}（${formatRelativeTime(task.nextRunAtMs, nowMs)}）`
    : task.status === "completed"
      ? "已执行完毕"
      : "已暂停调度";
  const lastText = task.lastRunAtMs ? `上次 ${formatDateTimeMinute(task.lastRunAtMs)}` : "尚未运行";
  const toggleLabel = effectiveEnabled ? "暂停任务" : "启用任务";

  return (
    <article
      data-testid="scheduled-task-card"
      data-task-id={task.id}
      data-status={task.status || (effectiveEnabled ? "active" : "paused")}
      data-workspace-surface="card"
      className={cn(
        "flex flex-col gap-2.5 rounded-[var(--radius-popup,12px)] border border-line bg-card px-[18px] py-4 text-fg",
        "transition-[border-color,background-color] duration-150 motion-reduce:transition-none",
        task.status === "error" && "border-[color-mix(in_srgb,var(--danger)_48%,var(--line))]",
        isRunning && "border-[color-mix(in_srgb,var(--info)_48%,var(--line))]",
      )}
    >
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3 max-md:flex-col max-md:items-stretch">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] bg-[color-mix(in_srgb,var(--text)_6%,transparent)] text-muted"
          >
            <ScheduledBrandIcon backend={backend} size={14} />
          </span>
          <strong className={cn("min-w-0 break-words text-[0.96rem] font-semibold leading-[1.35]", isMuted ? "text-muted" : "text-fg")}>{task.name}</strong>
          {/* 运行中圆点脉冲对齐 6072e9be6 features.css:46-47 的 scheduled-dot-pulse（1.6s 透明度 1→0.4 + 缩放 1→0.82，样式见 motion-shell.css），不再用 Tailwind animate-pulse 近似。 */}
          <Badge variant={statusInfo.variant} size="md" dot data-pulse={statusInfo.pulse ? "true" : undefined}>
            {statusInfo.label}
          </Badge>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {task.lastThreadId ? (
            <Button
              variant="text"
              size="sm"
              leadingIcon={<Icon name="externalLink" size="1em" />}
              aria-label="查看上次执行会话"
              onClick={() => onOpenThread(task.lastThreadId!)}
            >
              上次会话
            </Button>
          ) : null}

          <Button
            variant="secondary"
            size="sm"
            loading={isRunning}
            disabled={readOnly}
            leadingIcon={<Icon name="play" size="1em" />}
            aria-label={isRunning ? "任务正在执行" : "立即运行"}
            onClick={() => onRun(task)}
          >
            运行
          </Button>

          <span aria-hidden="true" className="mx-0.5 h-[18px] w-px shrink-0 bg-line" />

          <Switch
            checked={effectiveEnabled}
            disabled={isRunning || readOnly}
            loading={isToggling}
            aria-label={toggleLabel}
            title={toggleLabel}
            onCheckedChange={checked => onToggleEnabled(task, checked)}
          />

          <Button variant="ghost" size="sm" iconOnly disabled={isRunning || readOnly} aria-label="编辑任务" title="编辑任务" onClick={() => onEdit(task)}>
            <Icon name="edit" size={16} />
          </Button>

          <Button
            variant="ghost"
            size="sm"
            iconOnly
            disabled={isRunning || readOnly}
            aria-label="删除任务"
            title="删除任务"
            className="text-danger hover:enabled:text-danger"
            onClick={() => onDelete(task)}
          >
            <Icon name="trash" size={16} />
          </Button>
        </div>
      </div>

      {/* 正文：2 行折叠提示词 + 可选行内失败重试条 */}
      <div className="flex min-w-0 flex-col gap-1.5">
        <p
          className={cn(
            "m-0 whitespace-pre-wrap break-words text-[0.875rem] leading-[1.55]",
            isMuted ? "text-muted" : "text-fg",
            !expanded && "line-clamp-2 overflow-hidden",
          )}
        >
          {promptText}
        </p>

        {canExpandPrompt ? (
          <button
            type="button"
            onClick={() => onToggleExpand(task.id)}
            className="elves-focus-ring self-start rounded-[4px] border-0 bg-transparent p-0 text-[0.78rem] font-medium text-accent-text cursor-pointer hover:underline"
          >
            {expanded ? "收起提示" : "展开完整提示"}
          </button>
        ) : null}

        {errorText ? (
          <div
            role="alert"
            className="mt-0.5 flex items-center gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-2 text-[0.8rem] leading-[1.45] text-danger"
          >
            <Icon name="alertTriangle" size={15} className="shrink-0" />
            <span className="min-w-0 flex-1 break-words">{errorText}</span>
            <Button
              variant="text"
              size="sm"
              disabled={isRunning || readOnly}
              aria-label="重试执行此任务"
              className="shrink-0 text-danger hover:enabled:text-danger"
              onClick={() => onRun(task)}
            >
              重试
            </Button>
          </div>
        ) : null}
      </div>

      {/* 底栏：执行目标与调度摘要 */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[color-mix(in_srgb,var(--line)_72%,transparent)] pt-2.5 text-[0.78rem] leading-[1.4] text-muted tabular-nums max-md:flex-col max-md:items-start">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
            <ScheduledModelIcon size={13} className="opacity-80" />
            <span className="min-w-0 truncate">{task.model}</span>
            {thinkingDepthText ? (
              <span
                title={`思考深度：${thinkingDepthText}`}
                className="inline-flex shrink-0 items-center rounded-full bg-[color-mix(in_srgb,var(--text)_7%,transparent)] px-1.5 py-px text-[0.7rem] leading-[1.35] text-fg"
              >
                {thinkingDepthText}
              </span>
            ) : null}
          </span>

          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
            <Icon name="folder" size={13} className="opacity-80" />
            <span className="min-w-0 truncate">{projectLabel}</span>
          </span>

          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 opacity-85">
            <span className="min-w-0 truncate">{instanceLabel}</span>
          </span>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
            <Icon name="clock" size={13} className="opacity-80" />
            <span className="min-w-0 truncate">{cadenceText}</span>
          </span>
          <span className="font-medium text-fg">{nextText}</span>
          <span className={cn(task.lastRunStatus === "success" && "text-success-text", task.lastRunStatus === "failed" && "text-danger")}>{lastText}</span>
        </div>
      </div>
    </article>
  );
}

/*
 * 遵循 DESIGN.md 第 28 / 101 / 102 条与用户要求：首次无任务读取时渲染 3 张等高整卡纯骨架，不再渲染虚线文字占位块，不混搭真实文字/控件。
 */
export function ScheduledTaskSkeletonList() {
  const titleWidths = ["42%", "36%", "46%"] as const;
  return (
    <div data-testid="scheduled-task-skeletons" className="flex flex-col gap-2.5" aria-hidden="true">
      {titleWidths.map((titleWidth, index) => (
        <article
          key={index}
          data-workspace-surface="card"
          className="flex flex-col gap-2.5 rounded-[var(--radius-popup,12px)] border border-line bg-card px-[18px] py-4"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <SkeletonBox width={24} height={24} rounded="md" />
              <SkeletonLine variant="title" width={titleWidth} />
              <SkeletonBox width={56} height={22} rounded="pill" />
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <SkeletonBox width={76} height={32} rounded="control" />
              <SkeletonBox width={34} height={20} rounded="switch" />
              <SkeletonBox width={32} height={32} rounded="control" />
              <SkeletonBox width={32} height={32} rounded="control" />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <SkeletonLine variant="sm" width="82%" />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[color-mix(in_srgb,var(--line)_72%,transparent)] pt-2.5">
            <SkeletonLine variant="sm" width={190} />
            <SkeletonLine variant="sm" width={170} />
          </div>
        </article>
      ))}
    </div>
  );
}
