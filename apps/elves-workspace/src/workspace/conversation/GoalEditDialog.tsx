import { Button, ContainerDialog, cn } from "@elves/ui";
import { useEffect, useMemo, useRef } from "react";
import { fitGoalEditor } from "../../protocol/goal/state";
import { type GoalEditBaseline, type GoalEditPendingRecord, evaluateGoalEditorState, handleGoalEditorKeyDown } from "../../protocol/goal/status";

export interface GoalEditDialogProps {
  readonly open: boolean;
  readonly threadId: string;
  readonly value: string;
  readonly baseline: GoalEditBaseline;
  readonly currentGoal: unknown;
  readonly isClaude?: boolean;
  readonly online?: boolean;
  readonly readOnly?: boolean;
  readonly pendingRecord?: GoalEditPendingRecord | null;
  readonly currentDeviceId?: string | null;
  readonly hasReceiptRequest?: boolean;
  readonly onValueChange: (nextValue: string) => void;
  readonly onSubmit: () => void | Promise<void>;
  readonly onCancel: () => void;
}

interface GoalEditorDialogHandle {
  open: boolean;
  goalEditorViewportWidth?: number;
  style: CSSStyleDeclaration;
}

/**
 * 目标编辑弹窗（按 UI-040 与基线 6072e9be6 对齐）：
 * - 用户要求移除核对回执（.goal-edit-receipt-actions）与解除锁定设计，底部仅保留 3 个等高 40px 主按钮（PC 3×76px / 手机 3 等分）；
 * - 用户要求提示信息（.goal-edit-status）并入输入框字数行左侧组成同行 .goal-edit-meta-row，PC 与手机端显隐、切换错误均零跳高；
 * - Enter 正常换行，Ctrl/⌘ + Enter 在保存可用时直接提交；
 * - 手机端（<=760px）弹窗头 min-height: 52px、内容 padding: 12px，并经 fitGoalEditor 锁定键盘收起基准高度（顶部 6%、高度 48%）。
 */
export function GoalEditDialog({
  open,
  threadId,
  value,
  baseline,
  currentGoal,
  isClaude = false,
  online = true,
  readOnly = false,
  pendingRecord = null,
  currentDeviceId = null,
  hasReceiptRequest = false,
  onValueChange,
  onSubmit,
  onCancel,
}: GoalEditDialogProps) {
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const dialogHandleRef = useRef<GoalEditorDialogHandle | null>(null);

  const editorState = useMemo(
    () =>
      evaluateGoalEditorState({
        value,
        baseline,
        currentGoal,
        isClaude,
        online,
        readOnly,
        pendingRecord,
        currentDeviceId,
        hasReceiptRequest,
      }),
    [baseline, currentDeviceId, currentGoal, hasReceiptRequest, isClaude, online, pendingRecord, readOnly, value],
  );

  useEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") {
      dialogHandleRef.current = null;
      return;
    }
    const syncViewport = () => {
      const popupEl = document.querySelector<HTMLElement>(".goal-edit-dialog");
      if (!popupEl) return;
      if (!dialogHandleRef.current || dialogHandleRef.current.style !== popupEl.style) {
        dialogHandleRef.current = { open: true, style: popupEl.style };
      } else {
        dialogHandleRef.current.open = true;
      }
      fitGoalEditor({ dialog: dialogHandleRef.current });
    };
    const frame = requestAnimationFrame(() => {
      syncViewport();
      if (!editorState.inputDisabled) {
        inputRef.current?.focus();
      }
    });
    const vv = window.visualViewport;
    window.addEventListener("resize", syncViewport);
    vv?.addEventListener("resize", syncViewport);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", syncViewport);
      vv?.removeEventListener("resize", syncViewport);
      dialogHandleRef.current = null;
    };
  }, [open, threadId, editorState.inputDisabled]);

  const handleRevert = () => {
    if (pendingRecord) return;
    onValueChange(baseline.objective);
    inputRef.current?.focus();
  };

  // 按 6072e9be6 恢复（LP-0603）：关闭/取消清理草稿并回焦 .goal-edit-button。
  const handleCancel = () => {
    onCancel();
    queueMicrotask(() => {
      if (typeof document === "undefined") return;
      const btn = document.querySelector<HTMLElement>(".goal-edit-button");
      if (btn?.isConnected) btn.focus();
    });
  };

  const footer = (
    <div className="goal-edit-primary-actions ml-auto grid shrink-0 grid-cols-[repeat(3,76px)] items-center gap-2 max-[760px]:ml-0 max-[760px]:w-full max-[760px]:grid-cols-3">
      <Button variant="secondary" size="md" aria-label="还原目标编辑内容" disabled={editorState.revertDisabled} onClick={handleRevert} className="h-10 w-full">
        还原
      </Button>
      <Button variant="secondary" size="md" aria-label="取消目标编辑草稿" onClick={handleCancel} className="h-10 w-full">
        取消
      </Button>
      <Button variant="primary" size="md" aria-label="保存目标内容" disabled={editorState.saveDisabled} onClick={() => void onSubmit()} className="h-10 w-full">
        保存
      </Button>
    </div>
  );

  return (
    <ContainerDialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) handleCancel();
      }}
      title={editorState.title}
      closeLabel="关闭目标编辑并取消草稿"
      // 按 DESIGN.md 第 87 条：表单编辑弹窗禁止遮罩关闭。
      closeOnBackdropClick={false}
      footer={footer}
      className={cn(
        "goal-edit-dialog w-[min(600px,calc(100%-32px))] max-h-[min(520px,var(--popup-max-height,80dvh),calc(var(--goal-edit-viewport-height,100dvh)-32px))]",
        // 手机端（<=760px）锁定顶部 6%、高度 48%，软键盘弹起与滚动不改弹窗尺寸（remote-access-guide.md:404，LP-0604）
        "max-[760px]:fixed max-[760px]:inset-x-0 max-[760px]:top-[calc(var(--goal-edit-viewport-height,100lvh)*0.06)] max-[760px]:bottom-auto max-[760px]:mx-auto max-[760px]:h-[calc(var(--goal-edit-viewport-height,100lvh)*0.48)] max-[760px]:w-[calc(100%-16px)] max-[760px]:max-h-none",
      )}
      headerClassName="goal-edit-heading min-h-[58px] px-4 py-3 max-[760px]:min-h-[52px] max-[760px]:px-3 max-[760px]:py-2.5"
      bodyClassName="goal-edit-scroll flex flex-1 flex-col min-h-0 overflow-auto p-4 max-[760px]:p-3"
      footerClassName="goal-edit-actions justify-end px-4 py-3 max-[760px]:px-3 max-[760px]:py-2.5"
    >
      <div
        className={cn(
          "goal-edit-field relative flex min-h-[72px] flex-1 flex-col min-w-0 overflow-hidden rounded-[var(--radius-control,8px)] border border-line bg-bg",
          "focus-within:border-focus-ring focus-within:shadow-[inset_0_0_0_1px_var(--focus-ring)] max-[760px]:min-h-0",
        )}
        data-thread-id={threadId}
      >
        <textarea
          ref={inputRef}
          id="goal-edit-input"
          aria-label="目标内容"
          rows={4}
          maxLength={editorState.maxLength}
          value={value}
          disabled={editorState.inputDisabled}
          onChange={event => onValueChange(event.currentTarget.value)}
          onKeyDown={event => {
            handleGoalEditorKeyDown(event, editorState.saveDisabled, () => void onSubmit());
          }}
          className="goal-edit-input h-[200px] min-h-[72px] w-full flex-1 resize-none overflow-auto border-0 bg-transparent px-3 pt-[11px] pb-1.5 text-[length:var(--control-font-size-md,13px)] leading-[1.65] text-fg outline-none disabled:cursor-not-allowed disabled:bg-side disabled:opacity-65 max-[760px]:h-full max-[760px]:min-h-0"
        />
        {/* 用户要求（UI-040）：提示信息置于输入框字数行左侧，PC 与手机端同构、常驻单行且显隐零高度跳动 */}
        <div className="goal-edit-meta-row flex min-h-[30px] shrink-0 items-center justify-between gap-2.5 px-3 pt-1 pb-2">
          <span
            role={editorState.statusIsError ? "alert" : "status"}
            title={editorState.statusText || undefined}
            className={cn(
              "goal-edit-status min-w-0 flex-1 truncate text-left text-[11px] leading-[1.45]",
              editorState.statusIsError ? "error-text text-danger" : "text-muted",
            )}
          >
            {editorState.statusText}
          </span>
          <span
            className={cn(
              "goal-edit-count shrink-0 whitespace-nowrap text-[10.5px] leading-[1.45] tabular-nums",
              editorState.tooLong ? "error-text font-semibold text-danger" : "text-muted",
            )}
          >
            {editorState.countText}
          </span>
        </div>
      </div>
    </ContainerDialog>
  );
}
