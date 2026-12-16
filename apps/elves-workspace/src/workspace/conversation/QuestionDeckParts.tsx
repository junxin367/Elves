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
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">
          <div className="h-full rounded-full bg-accent-solid transition-[width] duration-150 motion-reduce:transition-none" style={{ width: `${pct}%` }} />
        </div>
        <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">
          已答 {answeredCount}/{total}
        </span>
      </div>
    );
  }

  // 用户要求（OPT-023）：单题保留 1 段进度条但设为 disabled 不可点击，宽固定 56px；
  // 2~6 题 PC 端每段上限 56px 且整轨限宽 min(220px, N * 56px)，手机端取消上限撑满。
  const isSingle = total === 1;
  const maxWidthPx = Math.min(220, total * 56);

  return (
    <div
      role="tablist"
      aria-label="提问进度"
      data-role="question-progress-segments"
      data-segment-count={total}
      style={isSingle ? { width: "56px", maxWidth: "56px" } : isMobile ? undefined : { maxWidth: `${maxWidthPx}px` }}
      className={cn("flex min-w-0 items-center gap-1.5 select-none [-webkit-user-select:none]", isSingle ? "w-[56px] shrink-0" : "w-full")}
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
              "elves-focus-ring h-1.5 flex-1 rounded-full border-0 p-0 transition-colors duration-150 motion-reduce:transition-none",
              isSingle ? "cursor-default" : "cursor-pointer",
              isCurrent ? "bg-accent-solid" : answered ? "bg-success-text/75" : "bg-line hover:bg-muted/60",
            )}
          />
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

  return (
    <div className="question-field-body flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          "question-field-head shrink-0 overflow-y-auto px-3.5 pt-2.5 pb-2 text-[0.92857rem] leading-[1.5] text-fg select-text transition-shadow duration-150",
          isMobile ? "max-h-[98px]" : "max-h-[118px]",
          scrollShadows.top && "has-scroll-top shadow-[0_6px_10px_-8px_rgba(0,0,0,0.28)]",
        )}
      >
        {introText ? <p className="m-0 mb-1 text-[length:var(--control-font-size-sm,12px)] text-muted select-text">{introText}</p> : null}
        {currentField.header ? (
          <Badge variant="neutral" size="sm" className="mr-1.5 align-middle">
            {currentField.header}
          </Badge>
        ) : null}
        {currentField.multiSelect ? (
          <Badge variant="info" size="sm" className="mr-1.5 align-middle">
            多选
          </Badge>
        ) : null}
        {currentField.required !== false ? (
          <Badge variant="warning" size="sm" className="mr-1.5 align-middle">
            必填
          </Badge>
        ) : null}
        <span className="align-middle font-medium">{promptText}</span>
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
          "question-field-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-3.5 pt-0.5 pb-2.5",
          scrollShadows.top && "has-scroll-top",
          scrollShadows.bottom && "has-scroll-bottom shadow-[inset_0_-8px_8px_-8px_rgba(0,0,0,0.22)]",
        )}
      >
        {hasPresetOptions ? (
          <div className="flex flex-col gap-1">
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
                    // 用户要求（T-D6 & 6072e9be6:conversation.css:1305）：等待回答时整行可点击选项禁止文字拖选（button.question-option）；
                    // 未选中项使用浅灰底 color-mix(in srgb, var(--text) 3.2%, transparent) 区分层次。
                    "question-option elves-focus-ring flex w-full items-start gap-2.5 rounded-[10px] border px-2.5 py-2 text-left",
                    "text-[length:var(--control-font-size-md,13px)] leading-[1.4] cursor-pointer select-none [-webkit-user-select:none]",
                    "transition-colors duration-150 motion-reduce:transition-none",
                    selected
                      ? "border-[color-mix(in_srgb,var(--accent-solid)_42%,transparent)] bg-[color-mix(in_srgb,var(--text)_10.5%,transparent)] text-fg"
                      : "border-transparent bg-[color-mix(in_srgb,var(--text)_3.2%,transparent)] text-fg hover:bg-[color-mix(in_srgb,var(--text)_7%,transparent)]",
                    (locked || option.disabled) && "cursor-not-allowed opacity-45",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center border text-[0.78571rem] font-medium tabular-nums",
                      currentField.multiSelect ? "rounded-[5px]" : "rounded-full",
                      selected ? "border-accent-solid bg-accent-solid text-on-accent" : "border-line bg-bg text-muted",
                    )}
                  >
                    {selected ? <Icon name="check" size={11} /> : currentField.multiSelect ? null : idx + 1}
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
              className="elves-focus-ring flex h-8 w-full cursor-pointer items-center rounded-[10px] border border-dashed border-line bg-[color-mix(in_srgb,var(--text)_2.2%,transparent)] px-2.5 text-left text-[length:var(--control-font-size-sm,12px)] text-muted select-none [-webkit-user-select:none] hover:border-muted hover:text-fg"
            >
              输入其他回答…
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
    <footer className="question-footer flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line bg-side px-3.5 py-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isLastQuestion && firstUnansweredRequiredIdx >= 0 ? (
          <span className="question-status text-[length:var(--control-font-size-sm,12px)] text-warning-text select-text">
            第 {firstUnansweredRequiredIdx + 1} 题未作答
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {showSkip ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={locked}
            onClick={() => {
              if (onSkip) onSkip(questionRequest.id);
              else onCancel?.(questionRequest.id, "cancel");
            }}
            className={isMobile ? "h-[34px] min-h-[34px]" : undefined}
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
          className={cn("relative overflow-hidden", isMobile && "h-[34px] min-h-[34px]")}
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

      <div className="approval-deck-top-bar flex shrink-0 items-center justify-between gap-2 border-b border-line px-3.5 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <QuestionProgressBar questions={questionRequest.questions} stepState={stepState} isMobile={isMobile} onJumpTo={onJumpTo} />
          {!hasUnifiedMultiDeck && backgroundApprovalCount > 0 ? (
            <Badge variant="warning" size="sm">
              待审批 {backgroundApprovalCount}
            </Badge>
          ) : null}
        </div>

        <div className="approval-deck-controls flex shrink-0 items-center gap-1 select-none [-webkit-user-select:none]">
          {questionRequest.questions.length > 1 ? (
            <div className="flex items-center gap-0.5 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">
              <button
                type="button"
                aria-label="上一题"
                disabled={stepState.currentIndex <= 0}
                onClick={() => onJumpTo(stepState.currentIndex - 1)}
                className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon name="chevronLeft" size={13} />
              </button>
              <span className="px-1">
                {stepState.currentIndex + 1}/{questionRequest.questions.length}
              </span>
              <button
                type="button"
                aria-label="下一题"
                disabled={stepState.currentIndex >= questionRequest.questions.length - 1}
                onClick={() => onJumpTo(stepState.currentIndex + 1)}
                className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon name="chevronRight" size={13} />
              </button>
            </div>
          ) : null}

          <button
            type="button"
            aria-label="收起问答卡片"
            onClick={onCollapse}
            className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
          >
            <Icon name="chevronDown" size={14} />
          </button>
        </div>
      </div>
    </>
  );
}
