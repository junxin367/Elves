import { Button, ContainerDialog, Icon, Input } from "@elves/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { type SidebarThreadEntry, THREAD_RENAME_MAX_LENGTH, validateThreadRenameTitle } from "./shellModel";

export type ThreadAutoNamingMode = "regenerate" | "resume";

export interface SidebarRenameDialogProps {
  readonly open: boolean;
  readonly thread: SidebarThreadEntry | null;
  readonly readOnly?: boolean;
  readonly online?: boolean;
  readonly deletionLocked?: boolean;
  /** 是否允许展示「重新生成标题 / 恢复自动命名」入口（对齐 actions.js:671） */
  readonly canAutoName?: boolean;
  /** 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:622-624；授权 scope 变化时自动取消并关闭弹窗。 */
  readonly authScope?: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmitRename: (thread: SidebarThreadEntry, nextTitle: string) => void | boolean | Promise<void | boolean>;
  readonly onAutoName?: (thread: SidebarThreadEntry, mode: ThreadAutoNamingMode) => void | boolean | Promise<void | boolean>;
}

/**
 * 侧栏会话重命名弹窗（1:1 对齐 assets/harness/features/sidebar/actions.js:608-789 与 DESIGN.md 第 87 / 92.1 条）：
 * - 表单弹窗禁止点击遮罩关闭（closeOnBackdropClick={false}），提交中锁定所有控件防重入；
 * - 沿用后端 1–200 字符校验与无变化短路，行内展示明确错误；
 * - 支持可选自动命名入口：「重新生成标题」（不解除手动保护）与「恢复自动命名」（显式解除手动保护）。
 */
export function SidebarRenameDialog({
  open,
  thread,
  readOnly = false,
  online = true,
  deletionLocked = false,
  canAutoName = false,
  authScope,
  onOpenChange,
  onSubmitRename,
  onAutoName,
}: SidebarRenameDialogProps) {
  const inputId = useId();
  const errorId = useId();
  const formId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const openScopeRef = useRef<string | undefined>(undefined);
  const liveScopeRef = useRef<string | undefined>(authScope);
  liveScopeRef.current = authScope;

  const [value, setValue] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      openScopeRef.current = undefined;
      return;
    }
    openScopeRef.current = authScope;
    setValue(thread?.title ?? "");
    setErrorMessage(null);
    setSaving(false);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, thread?.id, thread?.title]);

  // 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:682-685,757-760；
  // 授权 scope 在弹窗打开期间发生切换时立即取消并关闭重命名弹窗。
  useEffect(() => {
    if (!open || openScopeRef.current === undefined || authScope === openScopeRef.current) return;
    setSaving(false);
    setErrorMessage(null);
    onOpenChange(false);
  }, [authScope, onOpenChange, open]);

  // 按 6072e9be6 恢复（LP-0399）：旧位置 assets/harness/features/sidebar/actions.js:679,738-741,748；
  // 输入框与操作按钮仅在保存中禁用（disabled={saving}），离线/只读/删除锁定时提交或点击自动命名均在表单内提示连接错误且不发请求（桌面与手机共用）。
  const showAutoNameRow = Boolean(canAutoName && onAutoName && thread);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && saving) return;
    onOpenChange(nextOpen);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !thread) return;

    const validation = validateThreadRenameTitle(value, thread.title ?? "");
    if (!validation.valid) {
      setErrorMessage(validation.error);
      inputRef.current?.focus();
      return;
    }

    if (readOnly || !online || deletionLocked) {
      setErrorMessage("当前无法修改此会话名称，请检查连接和授权后重试。");
      return;
    }

    if (validation.unchanged) {
      onOpenChange(false);
      return;
    }

    const submitScope = liveScopeRef.current;
    setSaving(true);
    setErrorMessage(null);
    try {
      const outcome = await onSubmitRename(thread, validation.trimmed);
      if (!mountedRef.current) return;
      if (submitScope !== liveScopeRef.current) {
        onOpenChange(false);
        return;
      }
      if (outcome !== false) {
        onOpenChange(false);
      }
    } catch (error) {
      if (mountedRef.current && submitScope === liveScopeRef.current) {
        const message = error instanceof Error && error.message ? error.message : "重命名失败，请重试。";
        setErrorMessage(message);
        inputRef.current?.focus();
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleAutoName = async (mode: ThreadAutoNamingMode) => {
    if (saving || !thread || !onAutoName) return;
    if (readOnly || !online || deletionLocked) {
      setErrorMessage("当前无法修改此会话名称，请检查连接和授权后重试。");
      return;
    }
    const submitScope = liveScopeRef.current;
    setSaving(true);
    setErrorMessage(null);
    try {
      const outcome = await onAutoName(thread, mode);
      if (!mountedRef.current) return;
      if (submitScope !== liveScopeRef.current) {
        onOpenChange(false);
        return;
      }
      if (outcome !== false) {
        onOpenChange(false);
      }
    } catch (error) {
      if (mountedRef.current && submitScope === liveScopeRef.current) {
        const message = error instanceof Error && error.message ? error.message : "命名请求尚未确认，请稍后核对。";
        setErrorMessage(message);
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <ContainerDialog
      open={open && Boolean(thread)}
      onOpenChange={handleOpenChange}
      title="重命名会话"
      closeLabel="关闭重命名会话"
      closeOnBackdropClick={false}
      showCloseButton={!saving}
      className="w-[min(420px,calc(100vw-32px))]"
      footer={
        <>
          <Button variant="secondary" size="md" disabled={saving} aria-label="取消重命名" onClick={() => handleOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" size="md" type="submit" form={formId} loading={saving} disabled={saving}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} aria-busy={saving || undefined} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={inputId} className="text-[length:var(--control-font-size-md,13px)] font-medium text-fg select-none [-webkit-user-select:none]">
            会话名称
          </label>
          <Input
            ref={inputRef}
            id={inputId}
            type="text"
            value={value}
            maxLength={THREAD_RENAME_MAX_LENGTH}
            autoComplete="off"
            disabled={saving}
            invalid={Boolean(errorMessage)}
            aria-describedby={errorMessage ? errorId : undefined}
            placeholder="请输入 1–200 个字符的会话名称"
            onChange={event => {
              setValue(event.currentTarget.value);
              if (errorMessage) setErrorMessage(null);
            }}
            onKeyDown={event => {
              // 按 6072e9be6 恢复（LP-0399）：提交按钮位于弹窗 footer 外置关联 formId，输入框按 Enter 显式触发 form.requestSubmit 保证离线/在线均可提交校验。
              if (event.key === "Enter" && !event.nativeEvent.isComposing && !saving) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            className="w-full"
          />
        </div>

        {/* 用户确认自动命名入口：普通「重新生成标题」不自动解除手动保护；「恢复自动命名」显式解除手动保护并重新生成 */}
        {showAutoNameRow ? (
          <div data-rename-automatic-actions="true" className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              variant="text"
              size="sm"
              compact
              type="button"
              disabled={saving}
              leadingIcon={<Icon name="sparkles" size={13} />}
              onClick={() => void handleAutoName("regenerate")}
            >
              重新生成标题
            </Button>
            <Button
              variant="text"
              size="sm"
              compact
              type="button"
              disabled={saving}
              leadingIcon={<Icon name="refresh" size={13} />}
              onClick={() => void handleAutoName("resume")}
            >
              恢复自动命名
            </Button>
          </div>
        ) : null}

        {errorMessage ? (
          <p id={errorId} role="alert" className="m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-danger">
            {errorMessage}
          </p>
        ) : null}
      </form>
    </ContainerDialog>
  );
}
