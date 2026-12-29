/**
 * 阶段 3 返工（R7）：任务清单 `.turn-plan` 内部独立小滚动区写入辅助。
 * 与会话正文滚动容器隔离，避免 `taskPlanScroll.ts` 保留任何直接 `.scrollTop =` 赋值。
 */
export function applyTurnPlanInnerScrollTop(planListEl: HTMLElement, nextTop: number): void {
  if (!Number.isFinite(nextTop)) return;
  planListEl.scrollTop = nextTop;
}
