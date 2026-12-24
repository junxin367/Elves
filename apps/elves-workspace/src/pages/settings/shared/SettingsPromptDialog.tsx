import { useMemo, useRef, useState } from "react";
import { Button, ContainerDialog, Textarea, cn } from "@elves/ui";

const PROMPT_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

export interface PromptDialogDisplaySnapshot {
  title: string;
  description: string | undefined;
  value: string | null;
  defaultValue: string | null | undefined;
  defaultPreviewLabel: string;
  maxLength: number;
  placeholder: string;
  blockReason: string;
  saveLabel: string;
  cancelLabel: string;
  resetLabel: string;
}

function isSamePromptDialogSnapshot(a: PromptDialogDisplaySnapshot, b: PromptDialogDisplaySnapshot): boolean {
  return (
    Object.is(a.title, b.title) &&
    Object.is(a.description, b.description) &&
    Object.is(a.value, b.value) &&
    Object.is(a.defaultValue, b.defaultValue) &&
    Object.is(a.defaultPreviewLabel, b.defaultPreviewLabel) &&
    Object.is(a.maxLength, b.maxLength) &&
    Object.is(a.placeholder, b.placeholder) &&
    Object.is(a.blockReason, b.blockReason) &&
    Object.is(a.saveLabel, b.saveLabel) &&
    Object.is(a.cancelLabel, b.cancelLabel) &&
    Object.is(a.resetLabel, b.resetLabel)
  );
}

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
function resolvePromptDialogPlaceholder(placeholder: string | undefined, defaultValue: string | null | undefined): string {
  if (placeholder !== undefined) return placeholder;
  if (defaultValue === undefined) return "暂未取得默认提示词";
  if (defaultValue === null) return "使用原生默认（无附加提示词）";
  return "输入自定义提示词，或点击下方「恢复默认」使用内置模板";
}

function usePromptDialogValidation(displaySnapshot: PromptDialogDisplaySnapshot, useDefault: boolean, draftText: string) {
  const isDirty = useMemo(() => {
    const initialNormalized = displaySnapshot.value === null ? null : displaySnapshot.value;
    const currentNormalized = useDefault ? null : draftText;
    return currentNormalized !== initialNormalized;
  }, [displaySnapshot.value, useDefault, draftText]);
  const charCount = useMemo(() => Array.from(draftText).length, [draftText]);
  const validationError = useMemo(() => {
    if (useDefault) return "";
    // 按 6072e9be6 恢复（LP-0809）：非法或空草稿统一提示范围与控制字符限制。
    if (!draftText.trim() || PROMPT_CONTROL_CHAR_PATTERN.test(draftText) || charCount > displaySnapshot.maxLength) {
      return `请输入 1～${displaySnapshot.maxLength} 个字符，不包含控制字符。`;
    }
    return "";
  }, [useDefault, draftText, charCount, displaySnapshot.maxLength]);
  const showDefaultPreview = useMemo(() => {
    if (displaySnapshot.defaultValue === undefined || useDefault) return false;
    return !(typeof displaySnapshot.defaultValue === "string" && draftText.trim() === displaySnapshot.defaultValue.trim());
  }, [displaySnapshot.defaultValue, useDefault, draftText]);
  return { isDirty, charCount, validationError, showDefaultPreview };
}

export function SettingsPromptDialog({
  open,
  onOpenChange,
  title,
  description,
  value,
  defaultValue,
  defaultPreviewLabel = "默认提示词",
  maxLength = 10000,
  placeholder,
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
  const [prevOpen, setPrevOpen] = useState<boolean>(open);
  const [prevOpenValue, setPrevOpenValue] = useState<string | null>(value);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const viewportCleanupRef = useRef<(() => void) | null>(null);

  const cleanupVisualViewport = () => {
    viewportCleanupRef.current?.();
    viewportCleanupRef.current = null;
  };

  // 按 6072e9be6 恢复（LP-0808）：旧位置 assets/harness/ui/dialog.js:483,490；
  // 未传自定义 placeholder 且 defaultValue === undefined 时提示「暂未取得默认提示词」，defaultValue === null 时提示原生默认。
  const resolvedPlaceholder = resolvePromptDialogPlaceholder(placeholder, defaultValue);

  const liveBlockReason = readOnly ? readOnlyReason || "当前处于只读状态，不可编辑提示词。" : getBlock ? String(getBlock() || "").trim() : "";

  const liveSnapshot: PromptDialogDisplaySnapshot = {
    title,
    description,
    value,
    defaultValue,
    defaultPreviewLabel,
    maxLength,
    placeholder: resolvedPlaceholder,
    blockReason: liveBlockReason,
    saveLabel,
    cancelLabel,
    resetLabel,
  };

  // 按 v0.1.3 基线还原（UIP-0256）：165ms 退场过渡期间冻结打开态展示快照（默认模板、标题、正文与阻塞态），
  // 避免关闭瞬间父组件清空锚点/会话对象导致 textarea 退回空串闪现占位文案（桌面与手机共用）。
  const [frozenSnapshot, setFrozenSnapshot] = useState<PromptDialogDisplaySnapshot>(() => liveSnapshot);

  // 每次弹窗由关闭转为打开或外部已保存值变更时在渲染阶段同步重置本地草稿；关闭时释放 visualViewport 监听并保留草稿与快照供 165ms 平滑淡出。
  if (open && !prevOpen) {
    setPrevOpen(true);
    setPrevOpenValue(value);
    setUseDefault(value === null);
    setDraftText(value === null ? "" : value);
    setErrorText("");
    setSaving(false);
    if (!isSamePromptDialogSnapshot(frozenSnapshot, liveSnapshot)) {
      setFrozenSnapshot(liveSnapshot);
    }
  } else if (open && !saving && value !== prevOpenValue) {
    setPrevOpenValue(value);
    setUseDefault(value === null);
    setDraftText(value === null ? "" : value);
    setErrorText("");
    if (!isSamePromptDialogSnapshot(frozenSnapshot, liveSnapshot)) {
      setFrozenSnapshot(liveSnapshot);
    }
  } else if (!open && prevOpen) {
    setPrevOpen(false);
    cleanupVisualViewport();
  } else if (open && !saving && !isSamePromptDialogSnapshot(frozenSnapshot, liveSnapshot)) {
    setFrozenSnapshot(liveSnapshot);
  }

  const displaySnapshot = open && !saving ? liveSnapshot : frozenSnapshot;
  const blockReason = displaySnapshot.blockReason;

  const isLocked = Boolean(blockReason) || saving;
  const { isDirty, charCount, validationError, showDefaultPreview } = usePromptDialogValidation(displaySnapshot, useDefault, draftText);

  // 用户要求恢复默认只修改弹窗草稿；取消不写入，保存才提交当前文本或移除实例覆盖。（LP-0808 按 6072e9be6 恢复）
  const requestClose = () => {
    if (!open || saving) return;
    onOpenChange(false);
  };

  const handleDialogOpenChange = (nextOpen: boolean, eventDetails?: { cancel?: () => void }) => {
    if (nextOpen) {
      onOpenChange(true);
      return;
    }
    if (!open) return;
    if (saving) {
      eventDetails?.cancel?.();
      return;
    }
    onOpenChange(false);
  };

  const restoreDisabled = isLocked || useDefault || displaySnapshot.defaultValue === undefined;

  const handleRestoreDefault = () => {
    if (!open || restoreDisabled) return;
    setUseDefault(true);
    setDraftText(typeof displaySnapshot.defaultValue === "string" ? displaySnapshot.defaultValue : "");
    if (textareaRef.current) textareaRef.current.scrollTop = 0;
    setErrorText("");
  };

  // 按 6072e9be6 恢复（LP-0808）：旧位置 assets/harness/ui/dialog.js:452-457,470-473,565-569；
  // 手机端/Android 软键盘弹出时监听 window.visualViewport resize/scroll 实时同步 --settings-prompt-viewport-height 与 --settings-prompt-viewport-top。
  const handleViewportHostRef = (node: HTMLDivElement | null) => {
    cleanupVisualViewport();
    if (!node || !open || typeof window === "undefined" || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const dialogEl = (node.closest?.('[role="dialog"]') as HTMLElement | null) ?? node;
    const fit = () => {
      dialogEl.style.setProperty("--settings-prompt-viewport-height", `${viewport.height}px`);
      dialogEl.style.setProperty("--settings-prompt-viewport-top", `${viewport.offsetTop}px`);
    };
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    fit();
    viewportCleanupRef.current = () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  };

  // A27 / 按 v0.1.3 基线还原（UIP-0254）：用户要求设置页（含桌面与手机端）表单控件与按钮状态按旧版对齐；
  // 初始为内置默认态时若编辑后改回原默认正文，须恢复 useDefault=true 使 isDirty=false（对齐 baseline dialog.js:525,538）。
  const handleTextChange = (nextText: string) => {
    if (!open || isLocked) return;
    const initiallyDefault = displaySnapshot.value === null;
    const fallbackText = typeof displaySnapshot.defaultValue === "string" ? displaySnapshot.defaultValue : "";
    const backToInitialDefault = initiallyDefault && nextText === fallbackText;
    setDraftText(nextText);
    setUseDefault(backToInitialDefault);
    if (errorText) setErrorText("");
  };

  const handleSubmit = async () => {
    if (!open || saving || !isDirty) return;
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
      const errMessage =
        error && typeof error === "object" && "message" in error && typeof (error as { readonly message?: unknown }).message === "string"
          ? (error as { readonly message: string }).message
          : "";
      // 按 6072e9be6 恢复（LP-0808）：旧位置 assets/harness/ui/dialog.js:536
      setErrorText(errMessage || "保存未能确认，请重新打开设置核对。");
    } finally {
      setSaving(false);
    }
  };

  const displayError = blockReason || errorText || (isDirty ? validationError : "");

  return (
    <>
      {/* 按基线 6072e9be6（ui/dialog.js:442-565 & features.css:434-455）对齐宽度、头部/正文/底栏间距、透明底栏与文字按钮层级；
          右上角关闭图标保持 UIP-0292 baseline 24×24 线性图标，保留 UIP-0255/UIP-0293 定稿的默认态顶部提示条、底部状态行及 100% 不透明正文。 */}
      <ContainerDialog
        open={open}
        onOpenChange={handleDialogOpenChange}
        title={displaySnapshot.title}
        description={displaySnapshot.description}
        closeIconVariant="baseline"
        closeOnBackdropClick={false}
        viewportClassName="p-3"
        className="w-[min(700px,100%)] max-h-[min(var(--popup-max-height,84dvh),calc(var(--settings-prompt-viewport-height,100dvh)-24px))]"
        headerClassName="px-4 py-3"
        titleClassName="text-[1.14286rem] break-words"
        bodyClassName="gap-2 px-4 py-3"
        footerClassName="gap-3 bg-transparent px-4 pt-3 pb-4"
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-3">
            {/* 按 6072e9be6 恢复（LP-0808）：旧位置 assets/harness/ui/dialog.js:500-516,554（恢复默认与取消均为文字按钮，defaultValue === undefined 时禁用恢复默认） */}
            <Button variant="text" size="md" aria-label={`恢复默认${displaySnapshot.title}`} disabled={restoreDisabled} onClick={handleRestoreDefault}>
              {displaySnapshot.resetLabel}
            </Button>
            <div className="flex items-center gap-3">
              <Button variant="text" size="md" aria-label="取消编辑" disabled={saving} onClick={requestClose}>
                {displaySnapshot.cancelLabel}
              </Button>
              {/* A27 / 按 v0.1.3 基线还原（UIP-0254）：用户要求设置页（含桌面与手机端）按钮按旧版对齐；弹窗初始未修改态（!isDirty）必须禁用“保存”按钮，防止无改动重复提交（对齐 baseline dialog.js:525-533）。 */}
              <Button
                variant="primary"
                size="md"
                aria-label={`保存${displaySnapshot.title}`}
                loading={saving}
                disabled={Boolean(blockReason) || !isDirty || (!useDefault && Boolean(validationError))}
                onClick={() => {
                  void handleSubmit();
                }}
              >
                {displaySnapshot.saveLabel}
              </Button>
            </div>
          </div>
        }
      >
        <div ref={handleViewportHostRef} className="flex flex-col gap-2.5">
          {/* 定稿定制（UIP-0255 / UIP-0293，桌面与手机端共用提示词弹窗）：内置默认态保留新版顶部提示条与底部状态行，
              同时正文编辑区保持 100% 不透明（计算颜色 alpha = 1、opacity = 1，移除 useDefault 下的 opacity-75，对齐 baseline dialog.js:479-538、style.css:688）。 */}
          {useDefault ? (
            <div className="rounded-[8px] border border-line bg-side px-3 py-2 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg-secondary">
              当前将恢复并使用内置默认提示词（点击「保存」生效；直接编辑下方文本可切换为自定义内容）。
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Textarea
              ref={textareaRef}
              mono
              spellCheck={false}
              value={useDefault && typeof displaySnapshot.defaultValue === "string" ? displaySnapshot.defaultValue : draftText}
              onChange={event => handleTextChange(event.target.value)}
              readOnly={isLocked || !open}
              invalid={Boolean(displayError)}
              rows={10}
              placeholder={displaySnapshot.placeholder}
              aria-label={displaySnapshot.title}
              className="h-[clamp(140px,40dvh,360px)] min-h-0 resize-none overscroll-contain bg-[var(--composer-bg,var(--side))] disabled:bg-[var(--composer-bg,var(--side))] focus:bg-[var(--composer-bg,var(--side))]"
            />
            <div className="flex items-center justify-between gap-2 text-[length:var(--menu-description-font-size,11px)] leading-[1.4]">
              {/* 按 6072e9be6 恢复（LP-0809）：旧位置 assets/harness/ui/dialog.js:492-510；saving 态显示「正在保存…」，错误/阻塞/dirty 非法态显示对应文案，常态为空。 */}
              <span
                role={!saving && displayError ? "alert" : undefined}
                className={cn("min-h-[16px] min-w-0 flex-1 break-words", !saving && displayError ? "text-danger-text" : "text-muted")}
              >
                {saving ? "正在保存…" : displayError || ""}
              </span>
              {!useDefault ? (
                <span className={cn("shrink-0 tabular-nums", charCount > displaySnapshot.maxLength ? "text-danger-text" : "text-muted")}>
                  {charCount} / {displaySnapshot.maxLength}
                </span>
              ) : null}
            </div>
          </div>

          {showDefaultPreview ? (
            <details className="mt-2 text-[0.85714rem]">
              <summary className="cursor-pointer select-none text-fg-secondary">{displaySnapshot.defaultPreviewLabel}</summary>
              <pre className="mt-2 mb-0 max-h-[160px] overflow-auto whitespace-pre-wrap break-words font-mono text-[length:var(--code-font-size,12px)] leading-[1.6] text-muted">
                {displaySnapshot.defaultValue === null ? "使用原生默认（无附加提示词）" : displaySnapshot.defaultValue}
              </pre>
            </details>
          ) : null}
        </div>
      </ContainerDialog>
    </>
  );
}
