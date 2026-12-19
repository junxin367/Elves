import { Icon, type IconName, cn } from "@elves/ui";
import type { RefObject } from "react";
import { type SideMenuBackgroundTasksModel, shouldOpenBackgroundTaskRow } from "./readerInteractionModels";
import type { ReaderBackgroundTaskItem } from "./readerTypes";

/*
 * 会话菜单运行中后台任务分组（按 6072e9be6 session-menu.js:576-635 恢复，LP-0771）：
 * - 数组明细模式：渲染交互式 button[role="menuitem"][data-menu-key="task:<id>"]，点击前二次核对 isConnected、作用域与任务仍在运行列表；
 * - 旧 Claude 纯摘要字符串模式：渲染不可交互 div[role="listitem"]，头部仅在 backgroundModel.count != null 时展示计数数字；
 * - 统一展示任务类型图标与耗时/title（未知开始时间显示「—」与「未获取到任务开始时间」）。
 */

export interface SideSessionMenuBackgroundSectionProps {
  readonly backgroundModel: SideMenuBackgroundTasksModel;
  readonly runningTasks: ReadonlyArray<ReaderBackgroundTaskItem>;
  readonly runningTasksRef: RefObject<ReadonlyArray<ReaderBackgroundTaskItem>>;
  readonly snapshotThreadId: string;
  readonly snapshotThreadIdRef: RefObject<string>;
  readonly itemClassName: string;
  readonly groupHeaderClassName: string;
  readonly getTaskIconName: (task: ReaderBackgroundTaskItem) => IconName;
  readonly formatElapsed: (task: Pick<ReaderBackgroundTaskItem, "elapsedMs" | "startedAtMs" | "completedAtMs">) => {
    readonly text: string;
    readonly title: string;
  };
  readonly onSyncBackgroundTasks?: () => ReadonlyArray<ReaderBackgroundTaskItem> | undefined;
  readonly onOpenTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onNavigate: (action?: () => void) => void;
}

export function SideSessionMenuBackgroundSection({
  backgroundModel,
  runningTasks,
  runningTasksRef,
  snapshotThreadId,
  snapshotThreadIdRef,
  itemClassName,
  groupHeaderClassName,
  getTaskIconName,
  formatElapsed,
  onSyncBackgroundTasks,
  onOpenTask,
  onNavigate,
}: SideSessionMenuBackgroundSectionProps) {
  if (backgroundModel.items.length === 0) return null;

  return (
    <section
      role="group"
      aria-label="后台任务"
      className="session-related-menu-background mt-[var(--menu-padding,4px)] flex flex-col border-t border-line pt-[var(--menu-padding,4px)]"
    >
      <div className={groupHeaderClassName}>
        <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">后台任务</span>
        {backgroundModel.count != null ? (
          <span className="session-related-menu-background-count font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
            {backgroundModel.count}
          </span>
        ) : null}
      </div>
      <div role="list" aria-label="后台任务" className="session-related-menu-background-list flex flex-col">
        {backgroundModel.interactive && onOpenTask
          ? runningTasks.map(task => {
              const elapsedDisplay = formatElapsed(task);
              const expectedScope = snapshotThreadId;
              return (
                <button
                  key={task.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  data-menu-key={`task:${task.id}`}
                  onClick={event => {
                    event.preventDefault();
                    event.stopPropagation();
                    const synced = onSyncBackgroundTasks?.();
                    const currentTasks = synced ?? runningTasksRef.current ?? [];
                    if (
                      !shouldOpenBackgroundTaskRow({
                        isConnected: event.currentTarget.isConnected,
                        expectedScope,
                        currentScope: snapshotThreadIdRef.current ?? "",
                        taskId: task.id,
                        currentTasks,
                      })
                    ) {
                      return;
                    }
                    onNavigate(() => onOpenTask(task));
                  }}
                  className={itemClassName}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-[var(--menu-item-gap,8px)]">
                    <Icon name={getTaskIconName(task)} size={14} className="shrink-0 text-muted" />
                    <span className="min-w-0 flex-1 truncate" title={task.name || task.command || "后台任务"}>
                      {task.name || task.command || "后台任务"}
                    </span>
                  </span>
                  <span
                    title={elapsedDisplay.title}
                    className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums"
                  >
                    {elapsedDisplay.text}
                  </span>
                </button>
              );
            })
          : backgroundModel.items.map(item => {
              const elapsedDisplay = formatElapsed({ elapsedMs: item.elapsedMs ?? undefined });
              return (
                <div key={item.id} role="listitem" className={cn(itemClassName, "cursor-default hover:bg-transparent")}>
                  <span className="flex min-w-0 flex-1 items-center gap-[var(--menu-item-gap,8px)]">
                    <Icon name={item.icon} size={14} className="shrink-0 text-muted" />
                    <span className="min-w-0 flex-1 truncate" title={item.name}>
                      {item.name}
                    </span>
                  </span>
                  <span
                    title={elapsedDisplay.title}
                    className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums"
                  >
                    {elapsedDisplay.text}
                  </span>
                </div>
              );
            })}
      </div>
    </section>
  );
}
