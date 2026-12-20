import { Button, ContainerDialog, Textarea, cn, showToast } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { fitGoalEditor } from "../../protocol/goal/state";
import {
  type GoalEditBaseline,
  type GoalEditPendingRecord,
  confirmUnlockGoalEditPending,
  evaluateGoalEditorState,
  handleGoalEditorKeyDown,
} from "../../protocol/goal/status";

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
  readonly onCheckReceipt?: () => void | Promise<void>;
  readonly onUnlocked?: () => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

interface GoalEditorDialogHandle {
  open: boolean;
  goalEditorViewportWidth?: number;
  style: CSSStyleDeclaration;
}

/**
 * 目标编辑与回执核对弹窗（按 6072e9be6 恢复，LP-0130 / LP-0604）：
 * 旧位置：assets/harness/features/goal/status.js:406-547、state.js:325-346、styles/conversation.css:1179-1197。
 * - 实时同步草稿、按 Codex（16,384 B UTF-8 字节）或 Claude（4,000 字符）计数并高亮超限；
 * - Enter 正常换行，Ctrl/⌘ + Enter 在保存可用时直接提交；
 * - 「已在桌面核对」统一经 confirmUnlockGoalEditPending 弹出二次确认与并发重验；
 * - 手机端（<=760px）经 fitGoalEditor 锁定键盘收起基准高度，弹窗顶部 6%、高度 48%，软键盘弹起不改尺寸，转屏宽度变化重算。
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
  onCheckReceipt,
  onUnlocked,
  onNotice,
}: GoalEditDialogProps) {
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const dialogHandleRef = useRef<GoalEditorDialogHandle | null>(null);
  const [checkingReceipt, setCheckingReceipt] = useState(false);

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
        hasReceiptRequest: hasReceiptRequest || checkingReceipt,
      }),
    [baseline, checkingReceipt, currentDeviceId, currentGoal, hasReceiptRequest, isClaude, online, pendingRecord, readOnly, value],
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

  // 按 6072e9be6 恢复（LP-0603）：旧位置 assets/harness/features/goal/status.js:314-325，关闭/取消清理草稿并回焦 .goal-edit-button。
  const handleCancel = () => {
    onCancel();
    queueMicrotask(() => {
      if (typeof document === "undefined") return;
      const btn = document.querySelector<HTMLElement>(".goal-edit-button");
      if (btn?.isConnected) btn.focus();
    });
  };

  // 按 6072e9be6 恢复（LP-0603）：旧位置 assets/harness/features/goal/status.js:477-486，查回执只读查询且失败提示「查询目标操作回执失败：」。
  const handleCheckReceipt = () => {
    if (typeof onCheckReceipt !== "function" || checkingReceipt) return;
    setCheckingReceipt(true);
    void Promise.resolve(onCheckReceipt())
      .catch(error => {
        const message = `查询目标操作回执失败：${error instanceof Error && error.message ? error.message : String(error || "未知错误")}`;
        if (typeof onNotice === "function") onNotice(message, true);
        else showToast(message, { variant: "error" });
      })
      .finally(() => {
        setCheckingReceipt(false);
      });
  };

  const handleUnlock = () => {
    void confirmUnlockGoalEditPending(threadId, { onUnlocked });
  };

  const footer = (
    <div className="goal-edit-actions flex w-full items-center justify-between gap-3 max-[760px]:flex-col max-[760px]:items-stretch">
      {!editorState.checkHidden || !editorState.unlockHidden ? (
        <div className="goal-edit-receipt-actions flex flex-wrap items-center gap-2 max-[760px]:w-full">
          {!editorState.checkHidden ? (
            <Button
              variant="secondary"
              size="md"
              aria-label="只查询目标操作回执，不会重复提交"
              disabled={editorState.checkDisabled}
              onClick={handleCheckReceipt}
            >
              查回执
            </Button>
          ) : null}
          {!editorState.unlockHidden ? (
            <Button variant="secondary" size="md" aria-label="确认在桌面核对后解除目标操作锁定" onClick={handleUnlock}>
              已在桌面核对
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="goal-edit-primary-actions ml-auto grid grid-cols-3 items-center gap-2 max-[760px]:ml-0 max-[760px]:w-full">
        {!editorState.revertHidden ? (
          <Button
            variant="secondary"
            size="md"
            aria-label="还原目标编辑内容"
            disabled={editorState.revertDisabled}
            onClick={handleRevert}
            className="h-10 w-full"
          >
            还原
          </Button>
        ) : null}
        <Button variant="secondary" size="md" aria-label="取消目标编辑草稿" onClick={handleCancel} className="h-10 w-full">
          取消
        </Button>
        {!editorState.saveHidden ? (
          <Button
            variant="primary"
            size="md"
            aria-label="保存目标内容"
            disabled={editorState.saveDisabled}
            onClick={() => void onSubmit()}
            className="h-10 w-full"
          >
            保存
          </Button>
        ) : null}
      </div>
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
      // 按 DESIGN.md 第 87 条与 6072e9be6 恢复（LP-0130）：表单编辑弹窗禁止遮罩关闭，避免点击嵌套 ConfirmDialog 取消时误关外层编辑弹窗。
      closeOnBackdropClick={false}
      footer={footer}
      className={cn(
        "goal-edit-dialog w-[min(600px,calc(100%-32px))] max-h-[min(520px,var(--popup-max-height,80dvh),calc(var(--goal-edit-viewport-height,100dvh)-32px))]",
        // 手机端（<=760px）锁定顶部 6%、高度 48%，软键盘弹起与滚动不改弹窗尺寸（remote-access-guide.md:404，LP-0604 按 6072e9be6 恢复）
        "max-[760px]:fixed max-[760px]:inset-x-0 max-[760px]:top-[calc(var(--goal-edit-viewport-height,100lvh)*0.06)] max-[760px]:bottom-auto max-[760px]:mx-auto max-[760px]:h-[calc(var(--goal-edit-viewport-height,100lvh)*0.48)] max-[760px]:w-[calc(100%-16px)] max-[760px]:max-h-none",
      )}
      bodyClassName="goal-edit-scroll flex flex-1 flex-col min-h-0 overflow-auto p-4 max-[760px]:p-3"
      footerClassName="p-3 px-4 max-[760px]:px-3 max-[760px]:py-2.5"
    >
      <div className="goal-edit-field relative flex min-h-[72px] flex-1 flex-col min-w-0 max-[760px]:min-h-0" data-thread-id={threadId}>
        <Textarea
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
          className="goal-edit-input h-[240px] min-h-[72px] w-full flex-1 resize-none overflow-auto px-3 pt-[11px] pb-[38px] text-[length:var(--control-font-size-md,13px)] leading-[1.65] max-[760px]:h-full max-[760px]:min-h-0"
        />
        <span
          className={cn(
            "goal-edit-count pointer-events-none absolute right-[11px] bottom-[9px] max-w-[calc(100%-22px)] bg-bg pl-2 text-[length:calc(var(--font-size,14px)*0.72)] leading-[1.5] tabular-nums",
            editorState.tooLong ? "error-text text-danger" : "text-muted",
          )}
        >
          {editorState.countText}
        </span>
      </div>

      {!editorState.statusHidden ? (
        <div
          className={cn(
            "goal-edit-status mt-2.5 shrink-0 break-words text-[length:calc(var(--font-size,14px)*0.78)] leading-[1.5]",
            editorState.statusIsError ? "error-text text-danger" : "text-muted",
          )}
        >
          {editorState.statusText}
        </div>
      ) : null}
    </ContainerDialog>
  );
}
