import { cn } from "@elves/ui";
import { type MouseEvent, type TouchEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  type DockDeckEntry,
  QUESTION_AUTO_ADVANCE_MS,
  type QuestionFieldItem,
  type QuestionRequestItem,
  type QuestionStepState,
  canStartQuestionAutoAdvance,
  cancelQuestionAutoAdvance,
  computeQuestionAutoAdvanceProgress,
  createQuestionStepState,
  findFirstUnansweredRequiredIndex,
  isQuestionAnswered,
  sanitizeQuestionIntro,
  stepQuestionIndex,
} from "./approvalElicitationModel";
import { QuestionDeckFooter, QuestionDeckHeader, QuestionFieldSection } from "./QuestionDeckParts";

export interface QuestionSubmissionPayload {
  readonly requestId: string;
  readonly answers: Readonly<Record<string, readonly string[]>>;
  readonly customInputs: Readonly<Record<string, string>>;
}

export interface QuestionDeckCardProps {
  readonly questionRequest: QuestionRequestItem;
  readonly allQuestions: readonly QuestionRequestItem[];
  readonly activeRequestIndex: number;
  readonly onSelectRequest: (id: string) => void;
  readonly deckEntries?: readonly DockDeckEntry[];
  readonly activeDeckIndex?: number;
  readonly onSelectDeckRequest?: (id: string) => void;
  readonly backgroundApprovalCount: number;
  readonly onCollapse: () => void;
  readonly onSubmit?: (payload: QuestionSubmissionPayload) => void;
  readonly onSkip?: (requestId: string) => void;
  readonly onCancel?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onProgressChange?: (answeredCount: number, totalCount: number) => void;
  readonly isMobile: boolean;
  readonly readOnly: boolean;
  readonly reducedMotion: boolean;
}

const SWIPE_MIN_DX_PX = 56;
const SWIPE_HORIZONTAL_RATIO = 1.6;
const SWIPE_CLICK_SUPPRESS_MS = 260;

function isEditableTouchTarget(target: EventTarget | null): boolean {
  if (typeof Element !== "function" || !(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

function useQuestionSwipeNavigation({
  isMobile,
  questionCount,
  currentIndex,
  onJumpTo,
}: {
  readonly isMobile: boolean;
  readonly questionCount: number;
  readonly currentIndex: number;
  readonly onJumpTo: (idx: number) => void;
}) {
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickUntilRef = useRef<number>(0);

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (!isMobile || questionCount <= 1 || event.touches.length !== 1) return;
    if (isEditableTouchTarget(event.target)) {
      swipeStartRef.current = null;
      return;
    }
    const t = event.touches[0];
    if (t) swipeStartRef.current = { x: t.clientX, y: t.clientY };
  };

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    if (!isMobile || !swipeStartRef.current || event.changedTouches.length !== 1) {
      swipeStartRef.current = null;
      return;
    }
    const t = event.changedTouches[0];
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    // 用户要求（OPT-023）：手机横向滑动切题阈值 >= 56px 且横向位移 >= 纵向位移的 1.6 倍，
    // 忽略输入控件起点并在触发翻题后 260ms 内抑制合成 click 误点选项。
    if (Math.abs(dx) >= SWIPE_MIN_DX_PX && Math.abs(dx) >= Math.abs(dy) * SWIPE_HORIZONTAL_RATIO) {
      suppressClickUntilRef.current = Date.now() + SWIPE_CLICK_SUPPRESS_MS;
      onJumpTo(currentIndex + (dx < 0 ? 1 : -1));
    }
  };

  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (Date.now() < suppressClickUntilRef.current) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return { handleTouchStart, handleTouchEnd, handleClickCapture };
}

function buildInitialQuestionStepState(questionRequest: QuestionRequestItem): QuestionStepState {
  const base = createQuestionStepState(questionRequest.questions.length);
  // 对齐 6072e9be6 approvals.js:100：Codex 异步提问（remote/requestUserInputAsync）默认对每道单选预设题预选首项，
  // 使首屏第 1 题高亮首项且其余已预选题目在顶部进度条呈现已答绿色态。
  if (questionRequest.isAsync !== true) return base;
  const answers: Record<string, readonly string[]> = {};
  for (const field of questionRequest.questions) {
    if (field.multiSelect || !field.options || field.options.length === 0) continue;
    const firstEnabled = field.options.find(opt => !opt.disabled) ?? field.options[0];
    if (!firstEnabled) continue;
    const optionValue = firstEnabled.id || firstEnabled.label;
    if (optionValue) answers[field.id] = [optionValue];
  }
  return Object.keys(answers).length > 0 ? { ...base, answers } : base;
}

/**
 * 三段式问答卡片（OPT-023）：
 * 用户要求（2026-12-07 / OPT-023，approval-deck-render.js:24,662）：
 * - 顶部进度条与步进控制 / 中部独立纵向滚动区（带上下动态阴影与手机横滑切题）/ 底部吸底右对齐操作栏；
 * - 多题问答点击当前题目选项后，从最后一次点击起计时 3 秒自动进入下一题；重复点击或切换/增删多选项重置计时；
 * - 取消至未选、滚动选项区、进入自由输入、手动翻题/收起、窗口失焦或到达末题时立即取消计时；
 * - 通过卡片状态实时刷新顶部进度条已答态与末题左侧未作答提示，不提供独立暂停按钮。
 */
export function QuestionDeckCard({
  questionRequest,
  allQuestions,
  activeRequestIndex,
  onSelectRequest,
  deckEntries,
  activeDeckIndex,
  onSelectDeckRequest,
  backgroundApprovalCount,
  onCollapse,
  onSubmit,
  onSkip,
  onCancel,
  onProgressChange,
  isMobile,
  readOnly,
  reducedMotion,
}: QuestionDeckCardProps) {
  const [stepState, setStepState] = useState<QuestionStepState>(() => buildInitialQuestionStepState(questionRequest));
  const [customExpandedIds, setCustomExpandedIds] = useState<Readonly<Record<string, boolean>>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const customInputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);

  useEffect(() => {
    setStepState(buildInitialQuestionStepState(questionRequest));
    setCustomExpandedIds({});
  }, [questionRequest.id, questionRequest.isAsync, questionRequest.questions.length]);

  const answeredCount = useMemo(
    () => questionRequest.questions.filter(q => isQuestionAnswered(q, stepState.answers, stepState.customInputs)).length,
    [questionRequest.questions, stepState.answers, stepState.customInputs],
  );

  useEffect(() => {
    onProgressChange?.(answeredCount, questionRequest.questions.length);
  }, [answeredCount, onProgressChange, questionRequest.questions.length]);

  const locked = readOnly || questionRequest.status === "submitting" || questionRequest.status === "confirming";
  const currentField = questionRequest.questions[stepState.currentIndex] ?? null;
  const autoAdvance = useMemo(() => computeQuestionAutoAdvanceProgress(stepState, nowMs, QUESTION_AUTO_ADVANCE_MS), [stepState, nowMs]);

  useEffect(() => {
    if (locked || stepState.autoAdvanceStartedAtMs === null || stepState.autoAdvanceCancelled) return;
    const handleWindowBlur = () => {
      setStepState(prev => cancelQuestionAutoAdvance(prev));
    };
    const tick = () => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      const progress = computeQuestionAutoAdvanceProgress(stepState, currentNow, QUESTION_AUTO_ADVANCE_MS);
      if (progress.shouldAdvance) {
        setStepState(prev => stepQuestionIndex(prev, prev.currentIndex + 1));
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("blur", handleWindowBlur);
    }
    const timer = setInterval(tick, 100);
    return () => {
      clearInterval(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("blur", handleWindowBlur);
      }
    };
  }, [locked, stepState]);

  const rawIntroText = sanitizeQuestionIntro(questionRequest.intro);
  const introText = rawIntroText === "item/tool/requestUserInput" ? "" : rawIntroText;
  const currentSelections = currentField ? (stepState.answers[currentField.id] ?? []) : [];
  const currentCustomText = currentField ? (stepState.customInputs[currentField.id] ?? "") : "";
  const hasPresetOptions = Boolean(currentField?.options && currentField.options.length > 0);
  const showCustomInput = Boolean(
    currentField && (!hasPresetOptions || currentField.isSecret || customExpandedIds[currentField.id] || currentCustomText.trim().length > 0),
  );
  const isLastQuestion = stepState.currentIndex >= questionRequest.questions.length - 1;
  const firstUnansweredRequiredIdx = useMemo(
    () => findFirstUnansweredRequiredIndex(questionRequest.questions, stepState.answers, stepState.customInputs),
    [questionRequest.questions, stepState.answers, stepState.customInputs],
  );

  const handleToggleOption = (field: QuestionFieldItem, optionId: string) => {
    if (locked) return;
    setStepState(prev => {
      const existing = prev.answers[field.id] ?? [];
      const nextSelection = field.multiSelect
        ? existing.includes(optionId)
          ? existing.filter(id => id !== optionId)
          : [...existing, optionId]
        : existing.includes(optionId)
          ? []
          : [optionId];
      const shouldStartTimer = canStartQuestionAutoAdvance(prev, nextSelection.length > 0);
      const now = Date.now();
      setNowMs(now);
      // 对齐基线 approvals.js:613：单选题选中预设项时清空同题自定义输入，避免单选提交同时拼接预设项与自定义文案。
      const nextCustomInputs =
        !field.multiSelect && nextSelection.length > 0 && prev.customInputs[field.id] ? { ...prev.customInputs, [field.id]: "" } : prev.customInputs;
      return {
        ...prev,
        answers: { ...prev.answers, [field.id]: nextSelection },
        customInputs: nextCustomInputs,
        autoAdvanceStartedAtMs: shouldStartTimer ? now : null,
        autoAdvanceCancelled: !shouldStartTimer,
      };
    });
  };

  const handleCustomInputChange = (fieldId: string, nextValue: string) => {
    if (locked) return;
    setStepState(prev => {
      const targetField = questionRequest.questions.find(q => q.id === fieldId);
      // 对齐基线 approvals.js:653：单选题填写自定义文本时清除原单选预设项，保持互斥。
      const nextAnswers =
        targetField && !targetField.multiSelect && nextValue.trim().length > 0 && (prev.answers[fieldId]?.length ?? 0) > 0
          ? { ...prev.answers, [fieldId]: [] }
          : prev.answers;
      return {
        ...cancelQuestionAutoAdvance(prev),
        answers: nextAnswers,
        customInputs: { ...prev.customInputs, [fieldId]: nextValue },
      };
    });
  };

  const handleJumpTo = (idx: number) => setStepState(prev => stepQuestionIndex(prev, idx));
  const handleCancelAutoAdvance = () => setStepState(prev => cancelQuestionAutoAdvance(prev));
  const handleCollapse = () => {
    handleCancelAutoAdvance();
    onCollapse();
  };
  const { handleTouchStart, handleTouchEnd, handleClickCapture } = useQuestionSwipeNavigation({
    isMobile,
    questionCount: questionRequest.questions.length,
    currentIndex: stepState.currentIndex,
    onJumpTo: handleJumpTo,
  });

  const handlePrimaryAction = () => {
    if (locked) return;
    if (!isLastQuestion) {
      handleJumpTo(stepState.currentIndex + 1);
      return;
    }
    if (firstUnansweredRequiredIdx >= 0) return;
    onSubmit?.({ requestId: questionRequest.id, answers: stepState.answers, customInputs: stepState.customInputs });
  };

  return (
    <section
      data-role="approval-dock-card"
      data-dock-layer="question"
      data-mobile={isMobile ? "true" : "false"}
      aria-label="需要你回答"
      className={cn(
        // 用户要求（6072e9be6:conversation.css & OPT-023）：三段式卡片采用 20px（手机 18px）圆角与 bg-side 语义表面色
        "approval-card question-card flex w-full min-w-0 flex-col overflow-hidden rounded-[20px] max-[760px]:rounded-[18px] border border-line bg-side text-fg",
        isMobile ? "max-h-[min(430px,60dvh)]" : "max-h-[min(460px,56dvh)]",
      )}
    >
      <QuestionDeckHeader
        deckEntries={deckEntries}
        activeDeckIndex={activeDeckIndex}
        onSelectDeckRequest={onSelectDeckRequest}
        allQuestions={allQuestions}
        activeRequestIndex={activeRequestIndex}
        questionRequest={questionRequest}
        stepState={stepState}
        backgroundApprovalCount={backgroundApprovalCount}
        isMobile={isMobile}
        onSelectRequest={onSelectRequest}
        onJumpTo={handleJumpTo}
        onCollapse={handleCollapse}
      />

      {currentField ? (
        <QuestionFieldSection
          currentField={currentField}
          introText={introText}
          hideHeaderTag={questionRequest.isAsync === true}
          isMobile={isMobile}
          locked={locked}
          hasPresetOptions={hasPresetOptions}
          currentSelections={currentSelections}
          currentCustomText={currentCustomText}
          showCustomInput={showCustomInput}
          customInputRef={customInputRef}
          onToggleOption={handleToggleOption}
          onCancelAutoAdvance={handleCancelAutoAdvance}
          onCustomInputChange={handleCustomInputChange}
          onExpandCustomInput={fieldId => {
            handleCancelAutoAdvance();
            setCustomExpandedIds(prev => ({ ...prev, [fieldId]: true }));
            requestAnimationFrame(() => customInputRef.current?.focus());
          }}
          onCollapseCustomInput={fieldId => setCustomExpandedIds(prev => ({ ...prev, [fieldId]: false }))}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onClickCapture={handleClickCapture}
          autoAdvanceActive={autoAdvance.active}
        />
      ) : null}

      <QuestionDeckFooter
        questionRequest={questionRequest}
        isMobile={isMobile}
        locked={locked}
        isLastQuestion={isLastQuestion}
        firstUnansweredRequiredIdx={firstUnansweredRequiredIdx}
        autoAdvance={autoAdvance}
        reducedMotion={reducedMotion}
        onSkip={onSkip}
        onCancel={onCancel}
        onPrimaryAction={handlePrimaryAction}
      />
    </section>
  );
}
