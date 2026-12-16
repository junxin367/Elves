import { useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog, ContainerDialog, Textarea, cn } from "@elves/ui";

const PROMPT_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

export interface SettingsPromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** 当前已保存值：`null` 表示跟随内置默认。 */
  value: string | null;
  /** 内置默认模板：`undefined` 时隐藏折叠预览，`null` 展示“使用原生默认（无附加提示词）”。 */
  defaultValue?: string | null;
  /** 默认模板折叠区摘要标题 */
  defaultPreviewLabel?: string;
  maxLength?: number;
  placeholder?: string;
  readOnly?: boolean;
  readOnlyReason?: string;
  /** 独立冲突或写入阻塞检测（如共享设置 revision 冲突时实时锁定输入与保存）。 */
  getBlock?: () => string;
  saveLabel?: string;
  cancelLabel?: string;
  resetLabel?: string;
  /** 保存回调：`null` 表示恢复默认，非空字符串表示写入自定义提示词。 */
  onSave: (nextValue: string | null) => Promise<void> | void;
}

/**
 * 通用提示词编辑弹窗（供「会话命名提示词」与「手动压缩提示词」共用）：
 * - 精确对齐 assets/harness/ui/dialog.js openPromptDialog：
 *   1. 支持折叠查看内置默认模板（使用默认或内容与默认一致时自动隐藏）；
 *   2. 「恢复默认」仅切换草稿状态（不直接落盘），点击「保存」时传 null 落盘；
 *   3. 支持 getBlock 独立冲突锁定、字符数/控制字符校验、保存中锁闭与未保存改动退出二次确认。
 */
export function SettingsPromptDialog({
  open,
  onOpenChange,
  title,
  description,
  value,
  defaultValue,
  defaultPreviewLabel = "查看内置默认提示词",
  maxLength = 10000,
  placeholder = "输入自定义提示词，或点击下方「恢复默认」使用内置模板",
  readOnly = false,
  readOnlyReason = "",
  getBlock,
  saveLabel = "保存",
  cancelLabel = "取消",
  resetLabel = "恢复默认",
  onSave,
}: SettingsPromptDialogProps) {
  const initialUseDefault = value === null;
  const initialText = value === null ? "" : value;

  const [useDefault, setUseDefault] = useState<boolean>(initialUseDefault);
  const [draftText, setDraftText] = useState<string>(initialText);
  const [errorText, setErrorText] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState<boolean>(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // 每次弹窗由关闭转为打开时重置本地草稿为外部最新值。
  useEffect(() => {
    if (!open) {
      setDiscardConfirmOpen(false);
      return;
    }
    setUseDefault(value === null);
    setDraftText(value === null ? "" : value);
    setErrorText("");
    setSaving(false);
  }, [open, value]);

  const blockReason = useMemo(() => {
    if (readOnly) return readOnlyReason || "当前处于只读状态，不可编辑提示词。";
    return getBlock ? String(getBlock() || "").trim() : "";
  }, [readOnly, readOnlyReason, getBlock]);

  const isLocked = Boolean(blockReason) || saving;

  const isDirty = useMemo(() => {
    const initialNormalized = value === null ? null : value;
    const currentNormalized = useDefault ? null : draftText;
    return currentNormalized !== initialNormalized;
  }, [value, useDefault, draftText]);

  const charCount = useMemo(() => Array.from(draftText).length, [draftText]);

  const validationError = useMemo(() => {
    if (useDefault) return "";
    if (!draftText.trim()) return "请输入提示词内容，或点击「恢复默认」。";
    if (PROMPT_CONTROL_CHAR_PATTERN.test(draftText)) return "提示词包含不受支持的控制字符，请检查后重试。";
    if (charCount > maxLength) return `提示词不能超过 ${maxLength} 个字符（当前 ${charCount} 个）。`;
    return "";
  }, [useDefault, draftText, charCount, maxLength]);

  const showDefaultPreview = useMemo(() => {
    if (defaultValue === undefined) return false;
    if (useDefault) return false;
    if (typeof defaultValue === "string" && draftText.trim() === defaultValue.trim()) return false;
    return true;
  }, [defaultValue, useDefault, draftText]);

  const requestClose = () => {
    if (saving) return;
    if (isDirty && !blockReason) {
      setDiscardConfirmOpen(true);
      return;
    }
    onOpenChange(false);
  };

  const handleDialogOpenChange = (nextOpen: boolean, eventDetails?: { cancel?: () => void }) => {
    if (nextOpen) {
      onOpenChange(true);
      return;
    }
    if (saving) {
      eventDetails?.cancel?.();
      return;
    }
    if (isDirty && !blockReason) {
      eventDetails?.cancel?.();
      setDiscardConfirmOpen(true);
      return;
    }
    onOpenChange(false);
  };

  const handleRestoreDefault = () => {
    if (isLocked) return;
    setUseDefault(true);
    setDraftText(typeof defaultValue === "string" ? defaultValue : "");
    setErrorText("");
  };

  const handleTextChange = (nextText: string) => {
    if (isLocked) return;
    setDraftText(nextText);
    if (useDefault) {
      setUseDefault(false);
    }
    if (errorText) setErrorText("");
  };

  const handleSubmit = async () => {
    if (saving) return;
    const currentBlock = readOnly ? readOnlyReason || "当前处于只读状态，不可保存。" : getBlock ? String(getBlock() || "").trim() : "";
    if (currentBlock) {
      setErrorText(currentBlock);
      return;
    }
    if (validationError) {
      setErrorText(validationError);
      textareaRef.current?.focus();
      return;
    }
    setSaving(true);
    setErrorText("");
    try {
      await onSave(useDefault ? null : draftText);
      onOpenChange(false);
    } catch (error) {
      setErrorText(error instanceof Error && error.message ? error.message : "保存提示词失败，请重试。");
    } finally {
      setSaving(false);
    }
  };

  const displayError = blockReason || errorText || (isDirty ? validationError : "");

  return (
    <>
      <ContainerDialog
        open={open}
        onOpenChange={handleDialogOpenChange}
        title={title}
        description={description}
        closeOnBackdropClick={false}
        className="w-[min(640px,calc(100vw-32px))]"
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button variant="text" size="md" disabled={isLocked || useDefault} onClick={handleRestoreDefault}>
              {resetLabel}
            </Button>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="md" disabled={saving} onClick={requestClose}>
                {cancelLabel}
              </Button>
              <Button
                variant="primary"
                size="md"
                loading={saving}
                disabled={Boolean(blockReason) || (!useDefault && Boolean(validationError))}
                onClick={() => {
                  void handleSubmit();
                }}
              >
                {saveLabel}
              </Button>
            </div>
          </div>
        }
      >
        <div className="flex flex-col gap-2.5">
          {useDefault ? (
            <div className="rounded-[8px] border border-line bg-side px-3 py-2 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg-secondary">
              当前将恢复并使用内置默认提示词（点击「保存」生效；直接编辑下方文本可切换为自定义内容）。
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Textarea
              ref={textareaRef}
              value={useDefault && typeof defaultValue === "string" ? defaultValue : draftText}
              onChange={event => handleTextChange(event.target.value)}
              readOnly={isLocked}
              invalid={Boolean(displayError)}
              rows={10}
              placeholder={placeholder}
              aria-label={title}
              className={cn("min-h-[200px] max-h-[380px]", useDefault && "opacity-75")}
            />
            <div className="flex items-center justify-between gap-2 text-[length:var(--menu-description-font-size,11px)] leading-[1.4]">
              <span
                role={displayError ? "alert" : undefined}
                className={cn("min-h-[16px] min-w-0 flex-1 break-words", displayError ? "text-danger-text" : "text-muted")}
              >
                {displayError || (useDefault ? "状态：使用内置默认" : "支持多行纯文本，保存后立即写入")}
              </span>
              {!useDefault ? (
                <span className={cn("shrink-0 tabular-nums", charCount > maxLength ? "text-danger-text" : "text-muted")}>
                  {charCount} / {maxLength}
                </span>
              ) : null}
            </div>
          </div>

          {showDefaultPreview ? (
            <details className="rounded-[8px] border border-line bg-side px-3 py-2 text-[length:var(--control-font-size-sm,12px)]">
              <summary className="cursor-pointer select-none font-medium text-fg-secondary">{defaultPreviewLabel}</summary>
              <pre className="mt-2 mb-0 max-h-[180px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[length:var(--code-font-size,12px)] leading-[1.55] text-muted">
                {defaultValue === null ? "使用原生默认（无附加提示词）" : defaultValue}
              </pre>
            </details>
          ) : null}
        </div>
      </ContainerDialog>

      <ConfirmDialog
        open={discardConfirmOpen}
        onOpenChange={setDiscardConfirmOpen}
        title="放弃未保存的修改？"
        description="当前提示词草稿尚未保存，关闭弹窗将丢失这些改动。"
        tone="warning"
        confirmLabel="放弃并关闭"
        cancelLabel="继续编辑"
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          onOpenChange(false);
        }}
        onCancel={() => {
          setDiscardConfirmOpen(false);
        }}
      />
    </>
  );
}
