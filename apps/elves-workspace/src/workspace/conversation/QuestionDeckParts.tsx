import { Badge, Button, Icon, cn } from "@elves/ui";
import { type MouseEvent, type TouchEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  type DockDeckEntry,
  QUESTION_SEGMENT_MAX_COUNT,
  type QuestionFieldItem,
  type QuestionRequestItem,
  type QuestionStepState,
  isQuestionAnswered,
  resolveQuestionFieldPrompt,
} from "./approvalElicitationModel";
import { DockMultiRequestStrip, QuestionOptionLabelContent } from "./ElicitationFormCard";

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
      <div
        data-role="question-progress-continuous"
        className="flex min-w-0 flex-1 items-center gap-2 select-none [-webkit-user-select:none]"
        aria-label={`进度 ${stepState.currentIndex + 1}/${total}，已答 ${answeredCount} 题`}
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
    <div
      role="tablist"
      aria-label="提问进度"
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
        return (
          <button
            key={field.id}
            type="button"
            role="tab"
            disabled={isSingle}
            aria-selected={isCurrent}
            aria-label={`第 ${idx + 1} 题${answered ? "（已作答）" : ""}`}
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

/**
 * 三段式问答中段（对齐 6072e9be6:approval-deck-render.js & conversation.css）：
 * - .question-field-head 固定在滚动区上方，兼顾长题干自身滚动上限（PC 118px / 手机 98px），兼容读取 prompt 或 question 字段；
 * - .question-field-scroll 仅包裹选项与自定义输入区，滚动时同步切换顶部/底部动态阴影（has-scroll-top / has-scroll-bottom）；
 * - 未选中选项保留浅灰底 color-mix(in srgb, var(--text) 3.2%, transparent)。
 */
export function QuestionFieldSection({
  currentField,
  introText,
  hideHeaderTag = false,
  isMobile,
  locked,
  hasPresetOptions,
  currentSelections,
  currentCustomText,
  showCustomInput,
  customInputRef,
  onToggleOption,
  onCancelAutoAdvance,
  onCustomInputChange,
  onExpandCustomInput,
  onCollapseCustomInput,
  onTouchStart,
  onTouchEnd,
  onClickCapture,
  autoAdvanceActive,
}: {
  readonly currentField: QuestionFieldItem;
  readonly introText: string;
  readonly hideHeaderTag?: boolean;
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
  readonly onTouchStart: (event: TouchEvent<HTMLDivElement>) => void;
  readonly onTouchEnd: (event: TouchEvent<HTMLDivElement>) => void;
  readonly onClickCapture: (event: MouseEvent<HTMLDivElement>) => void;
  readonly autoAdvanceActive: boolean;
}) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const collapseBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [scrollShadows, setScrollShadows] = useState<{ top: boolean; bottom: boolean }>({ top: false, bottom: false });
  const promptText = resolveQuestionFieldPrompt(currentField);

  const syncScrollShadows = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const top = el.scrollTop > 3;
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > 3;
    setScrollShadows(prev => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  useEffect(() => {
    syncScrollShadows();
  }, [currentField.id, currentField.options?.length, showCustomInput, syncScrollShadows]);

  useEffect(
    () => () => {
      if (collapseBlurTimerRef.current !== null) clearTimeout(collapseBlurTimerRef.current);
    },
    [],
  );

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
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onClickCapture={onClickCapture}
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
              return (
                <button
                  key={optionValue || idx}
                  type="button"
                  disabled={locked || option.disabled}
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

        {currentField.allowCustomInput !== false ? (
          showCustomInput ? (
            <div className="flex items-start gap-1.5">
              {currentField.isSecret ? (
                <input
                  ref={customInputRef as React.RefObject<HTMLInputElement | null>}
                  type="password"
                  disabled={locked}
                  value={currentCustomText}
                  placeholder="输入自定义回答..."
                  aria-label="自定义回答"
                  onFocus={() => {
                    if (collapseBlurTimerRef.current !== null) {
                      clearTimeout(collapseBlurTimerRef.current);
                      collapseBlurTimerRef.current = null;
                    }
                    onCancelAutoAdvance();
                  }}
                  onChange={event => onCustomInputChange(currentField.id, event.target.value)}
                  onBlur={() => {
                    if (hasPresetOptions && !currentCustomText.trim()) {
                      collapseBlurTimerRef.current = setTimeout(() => {
                        collapseBlurTimerRef.current = null;
                        onCollapseCustomInput(currentField.id);
                      }, 120);
                    }
                  }}
                  className="question-other-input elves-focus-ring h-[34px] min-w-0 flex-1 rounded-[8px] border border-line bg-bg px-2.5 text-[length:var(--control-font-size-sm,12px)] text-fg outline-none select-text placeholder:text-muted"
                />
              ) : (
                <textarea
                  ref={customInputRef as React.RefObject<HTMLTextAreaElement | null>}
                  rows={1}
                  disabled={locked}
                  value={currentCustomText}
                  placeholder="输入自定义回答..."
                  aria-label="自定义回答"
                  onFocus={() => {
                    if (collapseBlurTimerRef.current !== null) {
                      clearTimeout(collapseBlurTimerRef.current);
                      collapseBlurTimerRef.current = null;
                    }
                    onCancelAutoAdvance();
                  }}
                  onChange={event => onCustomInputChange(currentField.id, event.target.value)}
                  onBlur={() => {
                    if (hasPresetOptions && !currentCustomText.trim()) {
                      collapseBlurTimerRef.current = setTimeout(() => {
                        collapseBlurTimerRef.current = null;
                        onCollapseCustomInput(currentField.id);
                      }, 120);
                    }
                  }}
                  className="question-other-input elves-focus-ring min-h-[34px] max-h-[120px] min-w-0 flex-1 resize-y rounded-[8px] border border-line bg-bg px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg outline-none select-text placeholder:text-muted"
                />
              )}
              {hasPresetOptions ? (
                <button
                  type="button"
                  aria-label="清空并收起自定义回答"
                  disabled={locked}
                  onClick={() => {
                    if (collapseBlurTimerRef.current !== null) {
                      clearTimeout(collapseBlurTimerRef.current);
                      collapseBlurTimerRef.current = null;
                    }
                    onCustomInputChange(currentField.id, "");
                    onCollapseCustomInput(currentField.id);
                  }}
                  className="elves-focus-ring mt-0.5 inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted select-none hover:bg-hover hover:text-fg"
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
              onClick={() => onExpandCustomInput(currentField.id)}
              className="question-other-trigger elves-focus-ring flex min-h-[32px] max-[760px]:min-h-[34px] w-full cursor-pointer items-center gap-[6px] rounded-[8px] border border-dashed border-line bg-transparent pt-[5px] pr-[6px] pb-[5px] pl-[4px] text-left text-[0.85714rem] leading-[1.45] text-muted select-none [-webkit-user-select:none] hover:border-muted hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-fg disabled:cursor-not-allowed disabled:opacity-55"
            >
              {/* 对齐 6072e9be6 conversation.css:1525-1529：自由回答折叠触发行左侧保留 14px 铅笔图标与 8px 圆角虚线框 */}
              <Icon name="edit" size={14} className="shrink-0 opacity-75" />
              <span className="question-other-trigger-label min-w-0 truncate">输入其他回答…</span>
            </button>
          )
        ) : null}
      </div>
    </div>
  );
}

export function QuestionDeckFooter({
  questionRequest,
  isMobile,
  locked,
  isLastQuestion,
  firstUnansweredRequiredIdx,
  autoAdvance,
  reducedMotion,
  onSkip,
  onCancel,
  onPrimaryAction,
}: {
  readonly questionRequest: QuestionRequestItem;
  readonly isMobile: boolean;
  readonly locked: boolean;
  readonly isLastQuestion: boolean;
  readonly firstUnansweredRequiredIdx: number;
  readonly autoAdvance: { readonly active: boolean; readonly remainingSeconds: number; readonly progressRatio: number };
  readonly reducedMotion: boolean;
  readonly onSkip?: (requestId: string) => void;
  readonly onCancel?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onPrimaryAction: () => void;
}) {
  const showSkip = questionRequest.allowSkip !== false && questionRequest.allowCancel !== false;

  // 用户要求（OPT-023 / 6072e9be6:approval-deck-render.js:24,662）：
  // - 取消底栏独立的暂停按钮，仅在主按钮文案「下一题 (Ns)」与底边 2.5px 进度条表达倒计时；
  // - 底栏操作严格对齐旧版「跳过」+「下一题」（最后一题「提交」），移除错误文案「取消 / 拒绝回答」。
  return (
    <footer className="question-footer flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1.5 border-t border-[color-mix(in_srgb,var(--line)_75%,transparent)] bg-side px-3 pt-2 pb-2.5 max-[760px]:px-[11px]">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isLastQuestion && firstUnansweredRequiredIdx >= 0 ? (
          <span className="question-status text-[0.82143rem] leading-[1.4] text-warning-text select-text">第 {firstUnansweredRequiredIdx + 1} 题未作答</span>
        ) : null}
      </div>

      <div className="question-actions flex shrink-0 items-center gap-[6px]">
        {showSkip ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={locked}
            onClick={() => {
              if (onSkip) onSkip(questionRequest.id);
              else onCancel?.(questionRequest.id, "cancel");
            }}
            className={isMobile ? "h-[34px] min-h-[34px] rounded-[8px] px-2.5" : undefined}
          >
            跳过
          </Button>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          disabled={locked || (isLastQuestion && firstUnansweredRequiredIdx >= 0)}
          loading={questionRequest.status === "submitting"}
          onClick={onPrimaryAction}
          className={cn("relative overflow-hidden", isMobile && "h-[34px] min-h-[34px] rounded-[8px] px-2.5")}
        >
          <span>{isLastQuestion ? "提交" : autoAdvance.active ? `下一题 (${autoAdvance.remainingSeconds}s)` : "下一题"}</span>
          {autoAdvance.active && !reducedMotion ? (
            <span
              aria-hidden="true"
              data-role="auto-advance-progress"
              style={{ transform: `scaleX(${autoAdvance.progressRatio})` }}
              className="pointer-events-none absolute right-0 bottom-0 left-0 h-[2.5px] origin-left bg-current opacity-60"
            />
          ) : null}
        </Button>
      </div>
    </footer>
  );
}

export function QuestionDeckHeader({
  deckEntries,
  activeDeckIndex,
  onSelectDeckRequest,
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
      {hasUnifiedMultiDeck ? (
        <DockMultiRequestStrip deckEntries={deckEntries!} activeDeckIndex={safeDeckIdx} onSelectDeckRequest={onSelectDeckRequest!} />
      ) : allQuestions.length > 1 ? (
        <div className="approval-deck-req-strip flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line px-3.5 py-1.5">
          {allQuestions.map((req, idx) => (
            <button
              key={req.id}
              type="button"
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

          <button
            type="button"
            aria-label="收起问答卡片"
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
