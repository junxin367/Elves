import { Badge, Button, ConfirmDialog, Icon, cn } from "@elves/ui";
import { type MouseEvent, type PointerEvent, type TouchEvent, useCallback, useEffect, useRef, useState } from "react";
import { BlockingReplyStatusRow, DockMultiRequestStrip } from "./ApprovalActionParts";
import {
  type DockDeckEntry,
  QUESTION_SEGMENT_MAX_COUNT,
  type QuestionFieldItem,
  type QuestionRequestItem,
  type QuestionStepState,
  isQuestionAnswered,
  resolveAsyncUnlockConfirmCopy,
  resolveQuestionFieldPrompt,
} from "./approvalElicitationModel";
import { QuestionOptionLabelContent, formatQuestionOptionAriaLabel } from "./ConversationDockStage";

export function QuestionProgressBar({
  questions,
  stepState,
  isMobile,
  onJumpTo,
}: {
  readonly questions: readonly QuestionFieldItem[];
  readonly stepState: QuestionStepState;
  readonly isMobile: boolean;
  readonly onJumpTo: (index: number) => void;
}) {
  const total = questions.length;
  if (total === 0) return null;

  if (total > QUESTION_SEGMENT_MAX_COUNT) {
    const answeredCount = questions.filter(q => isQuestionAnswered(q, stepState.answers, stepState.customInputs)).length;
    const pct = Math.round(((stepState.currentIndex + 1) / total) * 100);
    return (
      /* 按 6072e9be6 恢复（LP-0443）：旧位置 assets/harness/features/approval-deck-render.js:308-313 */
      <div
        data-role="question-progress-continuous"
        title={`当前第 ${stepState.currentIndex + 1} / ${total} 题`}
        className="flex min-w-0 flex-1 items-center gap-2 select-none [-webkit-user-select:none]"
        aria-label={`当前第 ${stepState.currentIndex + 1} 题，共 ${total} 题，已答 ${answeredCount} 题`}
      >
        <div className="approval-deck-progress-continuous relative h-[3.5px] flex-1 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--text)_15%,transparent)]">
          <div
            className="approval-deck-progress-fill absolute inset-y-0 left-0 rounded-full bg-accent-solid transition-[width] duration-150 motion-reduce:transition-none"
            style={{ width: `${pct}%` }}
          />
        </div>
        <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">
          已答 {answeredCount}/{total}
        </span>
      </div>
    );
  }

  // 用户要求（OPT-023 / 6072e9be6 conversation.css:1486-1493）：单题保留 1 段进度条但设为 disabled 不可点击，宽固定 56px；
  // 2~6 题 PC 端每段上限 56px 且整轨限宽 min(220px, N * 56px)，手机端取消上限撑满；每段 16px 点击热区内嵌 3px（当前 3.5px）细胶囊条。
  const isSingle = total === 1;
  const maxWidthPx = Math.min(220, total * 56);

  return (
    /* 按 6072e9be6 恢复（LP-0443）：旧位置 assets/harness/features/approval-deck-render.js:309,326-332 */
    <div
      role="tablist"
      aria-label={`当前第 ${stepState.currentIndex + 1} 题，共 ${total} 题`}
      data-role="question-progress-segments"
      data-segment-count={total}
      style={isSingle ? { width: "56px", maxWidth: "56px" } : isMobile ? undefined : { maxWidth: `${maxWidthPx}px` }}
      className={cn(
        "approval-deck-progress flex min-w-0 flex-1 items-center gap-[5px] select-none [-webkit-user-select:none]",
        isSingle && "is-single-seg w-[56px] shrink-0",
      )}
    >
      {questions.map((field, idx) => {
        const isCurrent = idx === stepState.currentIndex;
        const answered = isQuestionAnswered(field, stepState.answers, stepState.customInputs);
        const segLabel = isSingle ? "共 1 题" : `第 ${idx + 1} 题（${answered ? "已作答" : "未作答"}）`;
        // 按 6072e9be6 恢复（LP-0443）：旧位置 assets/harness/features/approval-deck-render.js:328，title 展示详细状态，aria-label 保持「第 X 题」。
        const segAriaLabel = `第 ${idx + 1} 题`;
        return (
          <button
            key={field.id}
            type="button"
            role="tab"
            disabled={isSingle}
            title={segLabel}
            aria-selected={isCurrent}
            aria-label={segAriaLabel}
            data-answered={answered ? "true" : "false"}
            onClick={() => {
              if (!isSingle) onJumpTo(idx);
            }}
            className={cn(
              "approval-deck-progress-seg group elves-focus-ring relative flex h-4 flex-1 items-center border-0 bg-transparent p-0",
              isSingle ? "cursor-default" : "cursor-pointer",
              isCurrent && "is-active",
              answered && "is-answered",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "block w-full rounded-full transition-[background-color,height] duration-150 motion-reduce:transition-none",
                isCurrent
                  ? "h-[3.5px] bg-accent-solid"
                  : answered
                    ? "h-[3px] bg-[color-mix(in_srgb,var(--green)_78%,transparent)]"
                    : "h-[3px] bg-[color-mix(in_srgb,var(--text)_15%,transparent)] group-hover:h-1 group-hover:bg-[color-mix(in_srgb,var(--text)_36%,transparent)]",
              )}
            />
          </button>
        );
      })}
    </div>
  );
}

type QuestionFieldSectionProps = {
  readonly currentField: QuestionFieldItem;
  readonly introText: string;
  readonly hideHeaderTag?: boolean;
  readonly isAsync?: boolean;
  readonly isMobile: boolean;
  readonly locked: boolean;
  readonly hasPresetOptions: boolean;
  readonly currentSelections: readonly string[];
  readonly currentCustomText: string;
  readonly showCustomInput: boolean;
  readonly customInputRef: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  readonly onToggleOption: (field: QuestionFieldItem, optionId: string) => void;
  readonly onCancelAutoAdvance: () => void;
  readonly onCustomInputChange: (fieldId: string, value: string) => void;
  readonly onExpandCustomInput: (fieldId: string) => void;
  readonly onCollapseCustomInput: (fieldId: string) => void;
  readonly onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerUp?: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerCancel?: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onTouchStart: (event: TouchEvent<HTMLDivElement>) => void;
  readonly onTouchEnd: (event: TouchEvent<HTMLDivElement>) => void;
  readonly onClickCapture: (event: MouseEvent<HTMLDivElement>) => void;
  readonly onScrollBottomChange?: (hasBottom: boolean) => void;
  readonly autoAdvanceActive: boolean;
};

function QuestionCustomInputBlock({ sectionProps, promptText }: { readonly sectionProps: QuestionFieldSectionProps; readonly promptText: string }) {
  const { currentField, isAsync = false, locked, hasPresetOptions, currentCustomText, showCustomInput } = sectionProps;
  const collapseBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [secretVisible, setSecretVisible] = useState(false);

  useEffect(() => {
    setSecretVisible(false);
  }, [currentField.id]);

  useEffect(
    () => () => {
      if (collapseBlurTimerRef.current !== null) clearTimeout(collapseBlurTimerRef.current);
    },
    [],
  );

  // 按 6072e9be6 恢复（LP-0452/LP-0458）：旧位置 assets/harness/features/approvals.js:118-120,618,648-650
  const triggerLabel = !isAsync && currentField.multiSelect ? "补充其他说明…（可与多选共存）" : "输入其他回答…";
  const inputPlaceholder = currentField.isSecret ? "输入内容…" : hasPresetOptions ? (isAsync ? "输入自定义回答…" : triggerLabel) : "输入你的回答…";
  const inputAriaLabel = hasPresetOptions ? `${promptText}：其他回答` : promptText || "自定义回答";

  if (currentField.allowCustomInput === false) {
    const limitHint = currentField.optionsOnly ? "仅支持选择 Antigravity 提供的选项" : "请从上方选项中选择";
    return (
      /* 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:646 */
      <small data-role="question-limit-hint" className="question-limit-hint px-1 text-[0.78571rem] leading-[1.45] text-muted select-text">
        {limitHint}
      </small>
    );
  }

  const clearCollapseTimer = () => {
    if (collapseBlurTimerRef.current !== null) {
      clearTimeout(collapseBlurTimerRef.current);
      collapseBlurTimerRef.current = null;
    }
  };
  const sharedInputProps = {
    disabled: locked,
    value: currentCustomText,
    placeholder: inputPlaceholder,
    "aria-label": inputAriaLabel,
    onFocus: () => {
      clearCollapseTimer();
      sectionProps.onCancelAutoAdvance();
    },
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => sectionProps.onCustomInputChange(currentField.id, event.target.value),
    onBlur: () => {
      if (hasPresetOptions && !currentCustomText.trim()) {
        collapseBlurTimerRef.current = setTimeout(() => {
          collapseBlurTimerRef.current = null;
          sectionProps.onCollapseCustomInput(currentField.id);
        }, 120);
      }
    },
  };

  return (
    <div
      className={cn(
        // 按 6072e9be6 恢复（LP-0236）：旧位置 09-claude-codex-history-models.case.mjs:4180，保留折叠容器语义类且不改变视觉布局
        hasPresetOptions && "question-other-collapsible",
        hasPresetOptions && !showCustomInput && "is-collapsed",
        "flex flex-col",
      )}
    >
      {showCustomInput ? (
        <div className="flex items-start gap-1.5">
          {currentField.isSecret ? (
            /* 按 6072e9be6 恢复（LP-0595）：旧位置 assets/harness/features/elicitation-form.js:166-201 */
            <div className="question-secret-wrap relative flex min-w-0 flex-1 items-center">
              <input
                ref={sectionProps.customInputRef as React.RefObject<HTMLInputElement | null>}
                type={secretVisible ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                {...sharedInputProps}
                className="question-other-input question-input elves-focus-ring h-[34px] min-w-0 flex-1 rounded-[8px] border border-line bg-bg pr-8 pl-2.5 text-[length:var(--control-font-size-sm,12px)] text-fg outline-none select-text placeholder:text-muted"
              />
              <button
                type="button"
                disabled={locked}
                aria-label={secretVisible ? "隐藏内容" : "显示内容"}
                aria-pressed={secretVisible}
                title={secretVisible ? "隐藏内容" : "显示内容"}
                onClick={() => {
                  if (locked) return;
                  setSecretVisible(prev => !prev);
                }}
                className="ui-input-action-btn elves-focus-ring absolute right-1 inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted select-none hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Icon name={secretVisible ? "eyeOff" : "eye"} size={14} />
              </button>
            </div>
          ) : (
            <textarea
              ref={sectionProps.customInputRef as React.RefObject<HTMLTextAreaElement | null>}
              rows={1}
              {...sharedInputProps}
              className="question-other-input elves-focus-ring min-h-[34px] max-h-[120px] min-w-0 flex-1 resize-y rounded-[8px] border border-line bg-bg px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg outline-none select-text placeholder:text-muted"
            />
          )}
          {hasPresetOptions ? (
            /* 按 6072e9be6 恢复（LP-0594）：旧位置 assets/harness/features/elicitation-form.js:387-388 */
            <button
              type="button"
              title="收起并清空"
              aria-label="收起并清空"
              disabled={locked}
              onClick={() => {
                clearCollapseTimer();
                sectionProps.onCustomInputChange(currentField.id, "");
                sectionProps.onCollapseCustomInput(currentField.id);
              }}
              className="question-other-clear elves-focus-ring mt-0.5 inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted select-none hover:bg-hover hover:text-fg"
            >
              {/* 对齐 6072e9be6 conversation.css:1533：自定义回答清除按钮 × 图标固定 13px。 */}
              <Icon name="close" size={13} />
            </button>
          ) : null}
        </div>
      ) : (
        <button
          type="button"
          disabled={locked}
          onClick={() => sectionProps.onExpandCustomInput(currentField.id)}
          className="question-other-trigger elves-focus-ring flex min-h-[32px] max-[760px]:min-h-[34px] w-full cursor-pointer items-center gap-[6px] rounded-[8px] border border-dashed border-line bg-transparent pt-[5px] pr-[6px] pb-[5px] pl-[4px] text-left text-[0.85714rem] leading-[1.45] text-muted select-none [-webkit-user-select:none] hover:border-muted hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-fg disabled:cursor-not-allowed disabled:opacity-55"
        >
          {/* 对齐 6072e9be6 conversation.css:1525-1529：自由回答折叠触发行左侧保留 14px 铅笔图标与 8px 圆角虚线框 */}
          <Icon name="edit" size={14} className="shrink-0 opacity-75" />
          <span className="question-other-trigger-label min-w-0 truncate">{triggerLabel}</span>
        </button>
      )}
    </div>
  );
}

/**
 * 三段式问答中段（对齐 6072e9be6:approval-deck-render.js & conversation.css）：
 * - .question-field-head 固定在滚动区上方，兼顾长题干自身滚动上限（PC 118px / 手机 98px），兼容读取 prompt 或 question 字段；
 * - .question-field-scroll 仅包裹选项与自定义输入区，滚动时同步切换顶部/底部动态阴影（has-scroll-top / has-scroll-bottom）；
 * - 未选中选项保留浅灰底 color-mix(in srgb, var(--text) 3.2%, transparent)。
 */
export function QuestionFieldSection(props: QuestionFieldSectionProps) {
  const { currentField, introText, hideHeaderTag = false, isMobile, locked, hasPresetOptions, currentSelections, showCustomInput } = props;
  const { onToggleOption, onCancelAutoAdvance, onScrollBottomChange, autoAdvanceActive } = props;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollShadows, setScrollShadows] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false });
  const promptText = resolveQuestionFieldPrompt(currentField);

  const syncScrollShadows = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const top = el.scrollTop > 3;
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > 3;
    setScrollShadows(prev => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
    onScrollBottomChange?.(bottom);
  }, [onScrollBottomChange]);

  // 按 6072e9be6 恢复（LP-0445）：旧位置 assets/harness/features/approval-deck-render.js:243-255
  // 通过 ResizeObserver 与 rAF 在容器缩放、键盘弹出或展开切换时同步更新上下滚动阴影。
  useEffect(() => {
    syncScrollShadows();
    const rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(() => syncScrollShadows()) : null;
    const el = scrollContainerRef.current;
    let observer: ResizeObserver | null = null;
    if (el && typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => {
        syncScrollShadows();
      });
      observer.observe(el);
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [currentField.id, currentField.options?.length, showCustomInput, syncScrollShadows]);

  const showHeaderTag = Boolean(!hideHeaderTag && currentField.header && currentField.header.trim() && currentField.header.trim() !== promptText.trim());

  return (
    <div className="question-field-body flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          // 对齐 6072e9be6 conversation.css:1507-1511：题干固定吸顶（3px 12px 8px / 手机 3px 11px 7px）且常驻 1px 透明底边防滚动阴影跳动
          "question-field-head block shrink-0 overflow-y-auto border-b border-transparent px-3 pt-[3px] pb-2 text-[0.92857rem] leading-[1.55] text-fg select-text transition-shadow duration-150 max-[760px]:px-[11px] max-[760px]:pb-[7px]",
          isMobile ? "max-h-[98px]" : "max-h-[118px]",
          scrollShadows.top && "has-scroll-top border-line shadow-[0_4px_10px_-6px_rgba(0,0,0,0.28)]",
        )}
      >
        {introText ? <p className="m-0 mb-1 text-[length:var(--control-font-size-sm,12px)] text-muted select-text">{introText}</p> : null}
        {showHeaderTag ? (
          <span className="question-tag mr-[6px] inline-flex items-center rounded-[5px] bg-hover px-[6px] py-[1px] align-[1px] text-[0.75rem] font-semibold leading-[1.35] text-muted">
            {currentField.header}
          </span>
        ) : null}
        {currentField.multiSelect ? (
          <span className="question-tag question-tag--multi mr-[6px] inline-flex items-center rounded-[5px] bg-[color-mix(in_srgb,var(--info)_14%,transparent)] px-[6px] py-[1px] align-[1px] text-[0.75rem] font-semibold leading-[1.35] text-info">
            多选
          </span>
        ) : null}
        <span className="question-field-title inline font-medium leading-[1.55] text-fg">{promptText}</span>
      </div>

      <div
        ref={scrollContainerRef}
        data-role="question-field-scroll"
        data-scroll-top={scrollShadows.top ? "true" : "false"}
        data-scroll-bottom={scrollShadows.bottom ? "true" : "false"}
        onPointerDown={props.onPointerDown}
        onPointerUp={props.onPointerUp}
        onPointerCancel={props.onPointerCancel}
        onTouchStart={props.onTouchStart}
        onTouchEnd={props.onTouchEnd}
        onClickCapture={props.onClickCapture}
        onWheel={() => {
          if (autoAdvanceActive) onCancelAutoAdvance();
        }}
        onScroll={() => {
          syncScrollShadows();
          if (autoAdvanceActive) onCancelAutoAdvance();
        }}
        className={cn(
          // 对齐 6072e9be6 conversation.css:1512：滚槽 9px + 边框 1px + 选项左内边距 2px = 12px，与上方题干精确左齐
          "question-field-scroll flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-[9px] pt-[2px] pb-2 max-[760px]:px-[8px]",
          scrollShadows.top && "has-scroll-top",
          scrollShadows.bottom && "has-scroll-bottom shadow-[inset_0_-8px_8px_-8px_rgba(0,0,0,0.22)]",
        )}
      >
        {hasPresetOptions ? (
          <div className="question-options question-options--list flex flex-col gap-[2px]">
            {currentField.options?.map((option, idx) => {
              const optionValue = option.id || option.label;
              const selected = currentSelections.includes(optionValue);
              // 按 6072e9be6 恢复（LP-0316）：旧位置 assets/harness/features/elicitation-form.js:437-442
              const accessibleName = formatQuestionOptionAriaLabel(option.label, option.description ?? "");
              return (
                <button
                  key={optionValue || idx}
                  type="button"
                  disabled={locked || option.disabled}
                  aria-label={accessibleName || undefined}
                  aria-pressed={selected}
                  onClick={() => onToggleOption(currentField, optionValue)}
                  className={cn(
                    // 用户要求（T-D6 & 6072e9be6:conversation.css:1305,1516-1519）：等待回答时整行可点击选项禁止文字拖选（button.question-option）；
                    // 选项采用 32px（手机 34px）紧凑行高、8px 圆角、5px 6px 5px 2px 内边距与浅灰底 color-mix(in srgb, var(--text) 3.2%, transparent)。
                    "question-option elves-focus-ring flex w-full shrink-0 items-start gap-[6px] rounded-[8px] border pt-[5px] pr-[6px] pb-[5px] pl-[2px] text-left",
                    "min-h-[32px] max-[760px]:min-h-[34px] text-[0.85714rem] leading-[1.45] cursor-pointer select-none [-webkit-user-select:none]",
                    "transition-colors duration-150 motion-reduce:transition-none",
                    selected
                      ? "is-checked border-[color-mix(in_srgb,var(--accent-solid)_42%,transparent)] bg-[color-mix(in_srgb,var(--text)_10.5%,transparent)] text-fg"
                      : "border-transparent bg-[color-mix(in_srgb,var(--text)_3.2%,transparent)] text-fg hover:bg-[color-mix(in_srgb,var(--text)_7%,transparent)]",
                    (locked || option.disabled) && "cursor-not-allowed opacity-55",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      // 对齐 6072e9be6 conversation.css:1313-1315 & elicitation-form.js:156：单选选中态继续保留数字序号，仅多选显示勾选符
                      "question-option-indicator mt-[1px] inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center border text-[0.71429rem] font-semibold leading-none tabular-nums",
                      currentField.multiSelect ? "question-option-indicator--check rounded-[5px] text-[0.78571rem]" : "rounded-full",
                      selected ? "border-accent-solid bg-accent-solid text-on-accent" : "border-line bg-side text-muted",
                    )}
                  >
                    {currentField.multiSelect ? selected ? <Icon name="check" size={11} /> : null : idx + 1}
                  </span>
                  <QuestionOptionLabelContent label={option.label} description={option.description} />
                </button>
              );
            })}
          </div>
        ) : null}

        <QuestionCustomInputBlock sectionProps={props} promptText={promptText} />
      </div>
    </div>
  );
}

export function QuestionDeckFooter({
  questionRequest,
  currentIndex = 0,
  isMobile,
  locked,
  readOnly = false,
  backendOnline = true,
  hasScrollBottom = false,
  isLastQuestion,
  firstUnansweredRequiredIdx,
  autoAdvance,
  reducedMotion,
  onSkip,
  onCancel,
  onCheckAsyncReceipt,
  onUnlockAsyncReceipt,
  onPrimaryAction,
}: {
  readonly questionRequest: QuestionRequestItem;
  readonly currentIndex?: number;
  readonly isMobile: boolean;
  readonly locked: boolean;
  readonly readOnly?: boolean;
  readonly backendOnline?: boolean;
  readonly hasScrollBottom?: boolean;
  readonly isLastQuestion: boolean;
  readonly firstUnansweredRequiredIdx: number;
  readonly autoAdvance: { readonly active: boolean; readonly remainingSeconds: number; readonly progressRatio: number };
  readonly reducedMotion: boolean;
  readonly onSkip?: (requestId: string) => void;
  readonly onCancel?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onCheckAsyncReceipt?: (requestId: string) => void;
  readonly onUnlockAsyncReceipt?: (requestId: string) => void;
  readonly onPrimaryAction: () => void;
}) {
  const [unlockConfirmOpen, setUnlockConfirmOpen] = useState(false);
  const isAsync = questionRequest.isAsync === true;
  const asyncHasNoQuestions = isAsync && questionRequest.questions.length === 0;
  const allOptionsOnly = questionRequest.allOptionsOnly === true;
  const isUnknownAsync = isAsync && questionRequest.submissionState === "unknown";
  const hasUnknownRecoveryControls = isUnknownAsync && !readOnly && questionRequest.hasLocalReceipt !== false;

  // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approvals.js:166，确认弹窗打开期间若锁态已失效则自动收起避免误解锁。
  useEffect(() => {
    if (!hasUnknownRecoveryControls && unlockConfirmOpen) {
      setUnlockConfirmOpen(false);
    }
  }, [hasUnknownRecoveryControls, unlockConfirmOpen]);
  const isNativeSubmitted = questionRequest.nativeQuestionSubmitted === true;
  const isBlockingConfirming = !isAsync && !isNativeSubmitted && questionRequest.status === "confirming";
  const isSubmittingOrConfirming =
    isNativeSubmitted || Boolean(questionRequest.submissionState) || questionRequest.status === "submitting" || questionRequest.status === "confirming";
  const isSkipInFlight =
    isAsync &&
    Boolean(questionRequest.submissionState || questionRequest.status === "submitting" || questionRequest.status === "confirming") &&
    questionRequest.receiptSkip === true;
  const showSkip = !readOnly && (allOptionsOnly || (questionRequest.allowSkip !== false && questionRequest.allowCancel !== false));
  const unlockCopy = resolveAsyncUnlockConfirmCopy();

  // 按 6072e9be6 恢复（LP-0452/LP-0453/LP-0455/LP-0460）：旧位置 assets/harness/features/approvals.js:132-198,376-380,776-785
  // 已有提交确认态（submitted / unknown）优先展示确认状态，其余不可操作态按无权限/离线展示原因说明。
  let statusText = "";
  let statusIsWarn = false;
  if (isNativeSubmitted) {
    statusText = "回答已提交，等待 Claude 确认结果。";
  } else if (isUnknownAsync) {
    statusText = questionRequest.receiptSkip ? "正在确认问题跳过结果。" : "正在确认回答结果。";
  } else if (readOnly) {
    statusText = "此设备没有问答回复权限，请使用有权限的远程设备处理。";
  } else if (!backendOnline) {
    statusText = "连接恢复后可以提交回答。";
  } else if (isLastQuestion && firstUnansweredRequiredIdx >= 0) {
    statusText = `第 ${firstUnansweredRequiredIdx + 1} 题未作答`;
    statusIsWarn = true;
  }

  // 按 6072e9be6 恢复（LP-0444/LP-0452/LP-0453/LP-0458/LP-0460）：旧位置 assets/harness/features/approvals.js:60-94,190-191,661-678 & approval-deck-render.js:836
  const totalQuestions = questionRequest.questions.length;
  const showSubmitAction = isLastQuestion || isSubmittingOrConfirming;
  const primaryLabel = showSubmitAction
    ? isSubmittingOrConfirming && !isSkipInFlight
      ? "提交中…"
      : "提交回答"
    : autoAdvance.active
      ? `下一题 (${autoAdvance.remainingSeconds}s)`
      : "下一题";
  const primaryAriaLabel = showSubmitAction ? (isAsync ? "提交问答选择" : "提交所有问题的回答") : `进入下一题（第 ${currentIndex + 2} / ${totalQuestions} 题）`;
  const skipLabel = isSkipInFlight ? "跳过中…" : allOptionsOnly ? "取消" : "跳过";
  const skipAriaLabel = allOptionsOnly ? "取消此次提问" : "跳过此次问答";
  // 异步问答无题或未答全时禁用提交（approvals.js:93）；阻塞问答允许点击后跳回漏答题并 toast「请回答所有问题」（approvals.js:680-686）；
  // 非末题翻题属于本地只读浏览，不因断线/锁定禁用（approval-deck-render.js:826）。
  const primaryDisabled = showSubmitAction ? locked || (isAsync && (asyncHasNoQuestions || firstUnansweredRequiredIdx >= 0)) : false;

  // 用户要求（OPT-023 / 6072e9be6:approval-deck-render.js:24,662）：
  // - 取消底栏独立的暂停按钮，仅在主按钮文案「下一题 (Ns)」与底边 2.5px 进度条表达倒计时；
  // - OPT-023：unknown 态追加「查回执 / 已人工确认」后共 4 个按钮，在 390px 手机端允许按钮组自动换行防横向溢出。（LP-0452 按 6072e9be6 恢复）
  return (
    <>
      <footer
        className={cn(
          "question-footer flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1.5 border-t border-[color-mix(in_srgb,var(--line)_75%,transparent)] bg-side px-3 pt-2 pb-2.5 max-[760px]:px-[11px]",
          hasScrollBottom && "has-scroll-bottom",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {isBlockingConfirming ? (
            <BlockingReplyStatusRow backendOnline={backendOnline} inline />
          ) : statusText ? (
            <span
              role="status"
              className={cn("question-status text-[0.82143rem] leading-[1.4] select-text", statusIsWarn ? "is-warn text-warning-text" : "muted text-muted")}
            >
              {statusText}
            </span>
          ) : null}
        </div>

        {!readOnly ? (
          <div className={cn("question-actions flex shrink-0 items-center gap-[6px]", hasUnknownRecoveryControls && "flex-wrap justify-end")}>
            {showSkip ? (
              <Button
                variant="secondary"
                size="sm"
                aria-label={skipAriaLabel}
                disabled={locked || asyncHasNoQuestions}
                onClick={() => {
                  if (allOptionsOnly && onCancel) onCancel(questionRequest.id, "cancel");
                  else if (onSkip) onSkip(questionRequest.id);
                  else onCancel?.(questionRequest.id, "cancel");
                }}
                className={isMobile ? "h-[34px] min-h-[34px] rounded-[8px] px-2.5" : undefined}
              >
                {skipLabel}
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              aria-label={primaryAriaLabel}
              disabled={primaryDisabled}
              loading={questionRequest.status === "submitting" && !isSkipInFlight}
              onClick={onPrimaryAction}
              className={cn("relative overflow-hidden", isMobile && "h-[34px] min-h-[34px] rounded-[8px] px-2.5")}
            >
              <span>{primaryLabel}</span>
              {!showSubmitAction && autoAdvance.active && !reducedMotion ? (
                <span
                  aria-hidden="true"
                  data-role="auto-advance-progress"
                  style={{ transform: `scaleX(${autoAdvance.progressRatio})` }}
                  className="pointer-events-none absolute right-0 bottom-0 left-0 h-[2.5px] origin-left bg-current opacity-60"
                />
              ) : null}
            </Button>
            {hasUnknownRecoveryControls ? (
              <>
                <Button
                  variant="text"
                  size="sm"
                  compact
                  aria-label="只查询原问答提交回执，不会重复提交"
                  disabled={!backendOnline}
                  onClick={() => onCheckAsyncReceipt?.(questionRequest.id)}
                >
                  查回执
                </Button>
                <Button variant="text" size="sm" compact aria-label="确认会话记录后解除问答提交锁定" onClick={() => setUnlockConfirmOpen(true)}>
                  已人工确认
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
      </footer>

      <ConfirmDialog
        open={unlockConfirmOpen}
        onOpenChange={setUnlockConfirmOpen}
        title={unlockCopy.title}
        description={unlockCopy.description}
        confirmLabel={unlockCopy.confirmLabel}
        tone="danger"
        onConfirm={() => {
          setUnlockConfirmOpen(false);
          onUnlockAsyncReceipt?.(questionRequest.id);
        }}
      />
    </>
  );
}

export function QuestionDeckHeader({
  deckEntries,
  activeDeckIndex,
  onSelectDeckRequest,
  hideMultiStrip = false,
  allQuestions,
  activeRequestIndex,
  questionRequest,
  stepState,
  backgroundApprovalCount,
  isMobile,
  onSelectRequest,
  onJumpTo,
  onCollapse,
}: {
  readonly deckEntries?: readonly DockDeckEntry[];
  readonly activeDeckIndex?: number;
  readonly onSelectDeckRequest?: (requestId: string) => void;
  readonly hideMultiStrip?: boolean;
  readonly allQuestions: readonly QuestionRequestItem[];
  readonly activeRequestIndex: number;
  readonly questionRequest: QuestionRequestItem;
  readonly stepState: QuestionStepState;
  readonly backgroundApprovalCount: number;
  readonly isMobile: boolean;
  readonly onSelectRequest: (requestId: string) => void;
  readonly onJumpTo: (nextIndex: number) => void;
  readonly onCollapse: () => void;
}) {
  const hasUnifiedMultiDeck = Boolean(deckEntries && deckEntries.length > 1 && onSelectDeckRequest);
  const safeDeckIdx = typeof activeDeckIndex === "number" && activeDeckIndex >= 0 ? activeDeckIndex : 0;

  return (
    <>
      {hideMultiStrip ? null : hasUnifiedMultiDeck ? (
        <DockMultiRequestStrip deckEntries={deckEntries!} activeDeckIndex={safeDeckIdx} onSelectDeckRequest={onSelectDeckRequest!} />
      ) : allQuestions.length > 1 ? (
        <div
          role="tablist"
          aria-label="待处理请求列表"
          className="approval-deck-req-strip flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line px-3.5 py-1.5"
        >
          {allQuestions.map((req, idx) => (
            <button
              key={req.id}
              type="button"
              role="tab"
              aria-selected={idx === activeRequestIndex}
              onClick={() => onSelectRequest(req.id)}
              className={cn(
                "elves-focus-ring shrink-0 cursor-pointer rounded-full border px-2.5 py-0.5 text-[length:var(--menu-description-font-size,11px)] select-none [-webkit-user-select:none]",
                idx === activeRequestIndex ? "border-accent-solid bg-accent-solid/15 text-accent-text" : "border-line bg-transparent text-muted hover:bg-hover",
              )}
            >
              提问 {idx + 1}
            </button>
          ))}
        </div>
      ) : null}

      {/* 对齐 6072e9be6 conversation.css:1485-1498：顶部进度与收起单行无底部分割线，PC 20px 步进 / 24px 收起，手机 24px / 26px */}
      <div className="approval-deck-top-bar flex min-h-[30px] max-[760px]:min-h-[32px] shrink-0 items-center justify-between gap-[10px] max-[760px]:gap-[8px] pt-[6px] pr-[10px] pb-[2px] pl-[12px] max-[760px]:pr-[8px] max-[760px]:pl-[11px]">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <QuestionProgressBar questions={questionRequest.questions} stepState={stepState} isMobile={isMobile} onJumpTo={onJumpTo} />
          {!hasUnifiedMultiDeck && backgroundApprovalCount > 0 ? (
            <Badge variant="warning" size="sm">
              待审批 {backgroundApprovalCount}
            </Badge>
          ) : null}
        </div>

        <div className="approval-deck-controls ml-auto flex shrink-0 items-center gap-[2px] text-[0.78571rem] tabular-nums text-muted select-none [-webkit-user-select:none]">
          {questionRequest.questions.length > 1 ? (
            <>
              <button
                type="button"
                aria-label="上一题"
                disabled={stepState.currentIndex <= 0}
                onClick={() => onJumpTo(stepState.currentIndex - 1)}
                className="approval-deck-icon-btn elves-focus-ring inline-grid h-5 w-5 max-[760px]:h-6 max-[760px]:w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-[0.32]"
              >
                <Icon name="chevronLeft" size={13} />
              </button>
              <span className="approval-deck-counter px-[3px] whitespace-nowrap">
                {stepState.currentIndex + 1}/{questionRequest.questions.length}
              </span>
              <button
                type="button"
                aria-label="下一题"
                disabled={stepState.currentIndex >= questionRequest.questions.length - 1}
                onClick={() => onJumpTo(stepState.currentIndex + 1)}
                className="approval-deck-icon-btn elves-focus-ring inline-grid h-5 w-5 max-[760px]:h-6 max-[760px]:w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-[0.32]"
              >
                <Icon name="chevronRight" size={13} />
              </button>
            </>
          ) : null}

          {/* 按 6072e9be6 恢复（LP-0443）：旧位置 assets/harness/features/approval-deck-render.js:351，问答卡片收起按钮无障碍标签为「收起问答」 */}
          <button
            type="button"
            title="收起问答"
            aria-label="收起问答"
            onClick={onCollapse}
            className="approval-deck-collapse-btn elves-focus-ring inline-grid h-6 w-6 max-[760px]:h-[26px] max-[760px]:w-[26px] cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
          >
            <Icon name="chevronDown" size={14} />
          </button>
        </div>
      </div>
    </>
  );
}
