import { Icon, type IconName } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TURN_PLAN_STATUS_ICON_NAMES, type TurnPlanStep, type TurnPlanStepStatus, formatTurnPlanSummary } from "./conversationCoreModel";

/**
 * 会话轮次尾部任务清单卡片（OPT-034 方案 A + 贯通图标删除线）：
 * - 用户要求（product-behavior.md 会话任务清单恢复）：
 *   1) 仅统计原生计划快照（不从正文推测），全实例默认收起，按内容宽度占位（fit-content，上限 100%）；
 *   2) PC 端（hover:hover 且 pointer:fine）展开最小宽度 min(350px, 100%)、明细区高上限 120px、右侧留白 50px；
 *   3) 折叠行仅保留 aria-label 不设冗余 title，标题禁选、展开正文可选；
 *   4) Codex/Antigravity 按轮次、Claude 按会话记忆折叠状态与内部滚动位置（展开时锚定底部待办，手动上滚保留阅读位）。
 * - 用户要求（OPT-034）：
 *   5) 5 种状态图标统一使用 viewBox 0 0 16 16 等光学大小线性圆环（taskCompleted / taskInProgress / taskPending / taskCancelled / taskFailed）；
 *   6) 已完成状态的删除横线须连同图标、间距与文字形成连续贯穿直线，同时保持多行折行悬挂缩进左对齐首行文字。
 */

const REENGAGE_BOTTOM_THRESHOLD_PX = 4;
const MAX_PERSISTED_PLAN_VIEWS = 240;

interface PersistedTurnPlanView {
  open: boolean;
  followLatest: boolean;
  scrollTop: number;
}

const persistedTurnPlanViews = new Map<string, PersistedTurnPlanView>();

function getOrCreateViewState(storageKey: string): PersistedTurnPlanView {
  const existing = persistedTurnPlanViews.get(storageKey);
  if (existing) return existing;
  if (persistedTurnPlanViews.size >= MAX_PERSISTED_PLAN_VIEWS) {
    const oldestKey = persistedTurnPlanViews.keys().next().value;
    if (oldestKey !== undefined) persistedTurnPlanViews.delete(oldestKey);
  }
  const initial: PersistedTurnPlanView = { open: false, followLatest: true, scrollTop: 0 };
  persistedTurnPlanViews.set(storageKey, initial);
  return initial;
}

/** 仅用于测试重置跨组件记忆的折叠与滚动状态。 */
export function resetTurnPlanViewMemoryForTest(): void {
  persistedTurnPlanViews.clear();
}

export const TURN_PLAN_STATUS_ICON_MAP: Readonly<Record<TurnPlanStepStatus, IconName>> = TURN_PLAN_STATUS_ICON_NAMES;
export { formatTurnPlanSummary };

export interface TurnPlanCardProps {
  readonly steps: readonly TurnPlanStep[];
  readonly threadId?: string | null;
  readonly planKey: string;
  readonly onToggleOpen?: () => void;
}

export function TurnPlanCard({ steps, threadId, planKey, onToggleOpen }: TurnPlanCardProps) {
  const storageKey = `${threadId ?? ""}:${planKey}`;
  const [open, setOpen] = useState<boolean>(() => persistedTurnPlanViews.get(storageKey)?.open === true);
  const listRef = useRef<HTMLUListElement | null>(null);
  const programmaticScrollTopRef = useRef<number | null>(null);

  // 切换 storageKey（如跨会话复用实例或切换轮次）时同步对应的持久化展开态。
  useEffect(() => {
    setOpen(persistedTurnPlanViews.get(storageKey)?.open === true);
  }, [storageKey]);

  const applyScrollPosition = useCallback((el: HTMLUListElement, view: PersistedTurnPlanView) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const target = view.followLatest ? maxScroll : Math.min(view.scrollTop, maxScroll);
    if (Math.abs(el.scrollTop - target) > 0.5) {
      programmaticScrollTopRef.current = target;
      el.scrollTop = target;
    }
    view.scrollTop = el.scrollTop;
  }, []);

  // 展开态首次挂载或任务列表更新时：贴底跟随最新任务，手动上滚时保留原阅读位置。
  useLayoutEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el) return;
    const view = getOrCreateViewState(storageKey);
    applyScrollPosition(el, view);
  }, [open, steps, storageKey, applyScrollPosition]);

  const handleSummaryClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
      const view = getOrCreateViewState(storageKey);
      const nextOpen = !open;
      view.open = nextOpen;
      if (nextOpen) {
        // 明确展开时重新定位底部最新任务；仅切回会话仍沿用此前跟随态或手动阅读位置。
        view.followLatest = true;
      }
      setOpen(nextOpen);
      onToggleOpen?.();
    },
    [open, storageKey, onToggleOpen],
  );

  const handleListScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    if (programmaticScrollTopRef.current !== null && Math.abs(el.scrollTop - programmaticScrollTopRef.current) <= 1) {
      programmaticScrollTopRef.current = null;
      return;
    }
    programmaticScrollTopRef.current = null;
    const view = getOrCreateViewState(storageKey);
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    view.scrollTop = el.scrollTop;
    view.followLatest = maxScroll - el.scrollTop <= REENGAGE_BOTTOM_THRESHOLD_PX;
  }, [storageKey]);

  if (steps.length === 0) return null;

  const summaryText = formatTurnPlanSummary(steps);

  return (
    <details className="turn-plan-block" data-role="turn-plan" data-plan-key={planKey} open={open}>
      <summary className="turn-plan-title" aria-label={`${summaryText}，展开或收起任务清单`} onClick={handleSummaryClick}>
        <span>{summaryText}</span>
        <Icon name="chevronDown" size={14} className="turn-plan-chevron" />
      </summary>
      <ul ref={listRef} className="turn-plan" onScroll={handleListScroll}>
        {steps.map((step, index) => (
          <li key={`${index}:${step.step}`} className="turn-plan-item" data-status={step.status}>
            <span className="turn-plan-icon-slot" aria-hidden="true">
              <Icon name={TURN_PLAN_STATUS_ICON_MAP[step.status]} size={14} className="turn-plan-icon" />
            </span>
            <span className="turn-plan-text">{step.step}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
