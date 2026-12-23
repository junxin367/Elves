import { cn, showToast } from "@elves/ui";
import { type MouseEvent, type PointerEvent, type TouchEvent, useEffect, useMemo, useRef, useState } from "react";
import { blockingApprovalDraft, blockingApprovalDraftKey, blockingApprovalIdentity } from "../../protocol/approval-state";
import { questionLeadText } from "../../protocol/elicitation-form";
import {
  type DockDeckEntry,
  type PointerSwipeStart,
  QUESTION_AUTO_ADVANCE_CANCEL_EVENT,
  QUESTION_AUTO_ADVANCE_MS,
  QUESTION_SWIPE_CLICK_SUPPRESS_MS,
  QUESTION_SWIPE_HORIZONTAL_RATIO,
  QUESTION_SWIPE_MIN_DX_PX,
  type QuestionFieldItem,
  type QuestionRequestItem,
  type QuestionStepState,
  canStartQuestionAutoAdvance,
  cancelQuestionAutoAdvance,
  computeQuestionAutoAdvanceProgress,
  createQuestionStepState,
  evaluatePointerSwipe,
  findFirstUnansweredRequiredIndex,
  isQuestionAnswered,
  resolveQuestionCardTitle,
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
  readonly threadId?: string;
  readonly questionRequest: QuestionRequestItem;
  readonly allQuestions: readonly QuestionRequestItem[];
  readonly activeRequestIndex: number;
  readonly onSelectRequest: (id: string) => void;
  readonly deckEntries?: readonly DockDeckEntry[];
  readonly activeDeckIndex?: number;
  readonly onSelectDeckRequest?: (id: string) => void;
  readonly hideMultiStrip?: boolean;
  readonly backgroundApprovalCount: number;
  readonly onCollapse: () => void;
  readonly onSubmit?: (payload: QuestionSubmissionPayload) => void;
  readonly onSkip?: (requestId: string) => void;
  readonly onCancel?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onCheckAsyncReceipt?: (requestId: string) => void;
  readonly onUnlockAsyncReceipt?: (requestId: string) => void;
  readonly onProgressChange?: (answeredCount: number, totalCount: number) => void;
  readonly isMobile: boolean;
  readonly readOnly: boolean;
  readonly backendOnline?: boolean;
  readonly reducedMotion: boolean;
}

function isEditableTouchTarget(target: EventTarget | null): boolean {
  if (typeof Element !== "function" || !(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

export interface QuestionAutoAdvanceHostNode {
  readonly isConnected?: boolean;
  readonly hidden?: boolean | "until-found";
  readonly inert?: boolean;
  readonly hasAttribute?: (name: string) => boolean;
  readonly parentElement?: QuestionAutoAdvanceHostNode | null;
}

export interface QuestionAutoAdvanceGuardTarget {
  readonly addEventListener?: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  readonly removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
}

export interface QuestionAutoAdvanceGuardDoc extends QuestionAutoAdvanceGuardTarget {
  readonly hidden?: boolean;
  readonly querySelector?: (selector: string) => unknown;
}

export function hasHiddenOrInertAncestorNode(node: QuestionAutoAdvanceHostNode | null | undefined): boolean {
  let cur: QuestionAutoAdvanceHostNode | null | undefined = node;
  while (cur) {
    if (cur.hidden === true || cur.hidden === "until-found" || cur.inert === true || cur.hasAttribute?.("inert")) return true;
    cur = cur.parentElement;
  }
  return false;
}

export function isQuestionAutoAdvanceBlockedByHost(
  doc: QuestionAutoAdvanceGuardDoc | null | undefined,
  cardNode: QuestionAutoAdvanceHostNode | null | undefined,
): boolean {
  if (cardNode && cardNode.isConnected === false) return true;
  if (doc?.hidden === true) return true;
  if (typeof doc?.querySelector === "function" && Boolean(doc.querySelector("dialog[open]"))) return true;
  return hasHiddenOrInertAncestorNode(cardNode);
}

// 按 6072e9be6 恢复（LP-0108 / LP-0445）：旧位置 assets/harness/features/approval-deck-render.js:624-660 & 18-skills-effort-approval-deck.case.mjs:3793-3899
// 统一绑定 window.blur、document.visibilitychange（document.hidden）、dialog[open] focusin、祖先 hidden/inert 及全局 cancelAllQuestionAutoAdvance 广播，销毁时零监听泄漏。
export function attachQuestionAutoAdvanceGuards(params: {
  readonly win?: QuestionAutoAdvanceGuardTarget | null;
  readonly doc?: QuestionAutoAdvanceGuardDoc | null;
  readonly getCardNode?: () => QuestionAutoAdvanceHostNode | null;
  readonly onCancel: () => void;
}): () => void {
  const win = params.win === undefined ? (typeof window !== "undefined" ? window : null) : params.win;
  const doc = params.doc === undefined ? (typeof document !== "undefined" ? document : null) : params.doc;
  const getCardNode = params.getCardNode ?? (() => null);

  if (isQuestionAutoAdvanceBlockedByHost(doc, getCardNode())) {
    params.onCancel();
    return () => {};
  }

  const cancelNow = () => {
    params.onCancel();
  };
  const handleGlobalFocusIn = () => {
    if (isQuestionAutoAdvanceBlockedByHost(doc, getCardNode())) cancelNow();
  };
  const handleVisibilityChange = () => {
    if (doc?.hidden === true) cancelNow();
  };

  win?.addEventListener?.("blur", cancelNow);
  win?.addEventListener?.(QUESTION_AUTO_ADVANCE_CANCEL_EVENT, cancelNow);
  doc?.addEventListener?.("focusin", handleGlobalFocusIn, true);
  doc?.addEventListener?.("visibilitychange", handleVisibilityChange);

  return () => {
    win?.removeEventListener?.("blur", cancelNow);
    win?.removeEventListener?.(QUESTION_AUTO_ADVANCE_CANCEL_EVENT, cancelNow);
    doc?.removeEventListener?.("focusin", handleGlobalFocusIn, true);
    doc?.removeEventListener?.("visibilitychange", handleVisibilityChange);
  };
}

// 按 6072e9be6 恢复（LP-0445）：旧位置 assets/harness/features/approval-deck-render.js:191-242
// OPT-023：触屏/触控笔选项区左右轻滑切题（不限 isMobile 断点，排除鼠标，按 pointerId 单指追踪，
// 忽略文本输入框起点，pointercancel 清理追踪，切题后 260ms 捕获期拦截合成 click 避免 Android WebView 误选）；
// 同时保留 TouchEvent 兜底（仅在无活跃 pointer 追踪且 isMobile 时触发，兼容仅派发 TouchEvent 的测试环境）。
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
  const pointerStartRef = useRef<PointerSwipeStart | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickUntilRef = useRef<number>(0);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (questionCount <= 1) return;
    if (event.pointerType === "mouse") return;
    if (typeof event.button === "number" && event.button !== 0) return;
    if (isEditableTouchTarget(event.target)) {
      pointerStartRef.current = null;
      return;
    }
    pointerStartRef.current = {
      x: Number(event.clientX) || 0,
      y: Number(event.clientY) || 0,
      pointerId: event.pointerId ?? null,
      pointerType: event.pointerType,
    };
    touchStartRef.current = null;
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start) return;
    if (start.pointerId !== null && (event.pointerId ?? null) !== start.pointerId) return;
    pointerStartRef.current = null;
    const nextStep = evaluatePointerSwipe(
      start,
      { clientX: event.clientX, clientY: event.clientY, pointerId: event.pointerId ?? null, pointerType: event.pointerType },
      currentIndex,
      questionCount,
    );
    if (nextStep !== null) {
      suppressClickUntilRef.current = Date.now() + QUESTION_SWIPE_CLICK_SUPPRESS_MS;
      onJumpTo(nextStep);
    }
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start) return;
    if (start.pointerId !== null && (event.pointerId ?? null) !== start.pointerId) return;
    pointerStartRef.current = null;
  };

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (pointerStartRef.current || !isMobile || questionCount <= 1 || event.touches.length !== 1) return;
    if (isEditableTouchTarget(event.target)) {
      touchStartRef.current = null;
      return;
    }
    const t = event.touches[0];
    if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
  };

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    if (pointerStartRef.current || !isMobile || !touchStartRef.current || event.changedTouches.length !== 1) {
      touchStartRef.current = null;
      return;
    }
    const t = event.changedTouches[0];
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) >= QUESTION_SWIPE_MIN_DX_PX && Math.abs(dx) >= Math.abs(dy) * QUESTION_SWIPE_HORIZONTAL_RATIO) {
      suppressClickUntilRef.current = Date.now() + QUESTION_SWIPE_CLICK_SUPPRESS_MS;
      onJumpTo(currentIndex + (dx < 0 ? 1 : -1));
    }
  };

  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (suppressClickUntilRef.current && Date.now() <= suppressClickUntilRef.current) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return { handlePointerDown, handlePointerUp, handlePointerCancel, handleTouchStart, handleTouchEnd, handleClickCapture };
}

// 按 6072e9be6 恢复（LP-0241 / LP-0108）：旧位置 assets/harness/features/approvals.js:613 & 18-skills-effort-approval-deck.case.mjs:3673
// 禁用选项点击不修改选中态且不启动/重置自动跳题计时；单选题选预设项同步清空并收起折叠自由框。
export function applyQuestionOptionToggle(params: {
  readonly field: QuestionFieldItem;
  readonly optionId: string;
  readonly stepState: QuestionStepState;
  readonly customExpandedIds: Readonly<Record<string, boolean>>;
  readonly nowMs: number;
}): {
  readonly stepState: QuestionStepState;
  readonly customExpandedIds: Readonly<Record<string, boolean>>;
} {
  const { field, optionId, stepState, customExpandedIds, nowMs } = params;
  const targetOption = field.options?.find(opt => (opt.id || opt.label) === optionId || opt.id === optionId);
  if (targetOption?.disabled === true) {
    return { stepState, customExpandedIds };
  }
  const existing = stepState.answers[field.id] ?? [];
  const nextSelection = field.multiSelect
    ? existing.includes(optionId)
      ? existing.filter(id => id !== optionId)
      : [...existing, optionId]
    : existing.includes(optionId)
      ? []
      : [optionId];
  const shouldStartTimer = canStartQuestionAutoAdvance(stepState, nextSelection.length > 0);
  const shouldClearCustom = !field.multiSelect && nextSelection.length > 0;
  const nextCustomInputs = shouldClearCustom && stepState.customInputs[field.id] ? { ...stepState.customInputs, [field.id]: "" } : stepState.customInputs;
  const nextCustomExpandedIds = shouldClearCustom && customExpandedIds[field.id] ? { ...customExpandedIds, [field.id]: false } : customExpandedIds;
  return {
    stepState: {
      ...stepState,
      answers: { ...stepState.answers, [field.id]: nextSelection },
      customInputs: nextCustomInputs,
      autoAdvanceStartedAtMs: shouldStartTimer ? nowMs : null,
      autoAdvanceCancelled: !shouldStartTimer,
    },
    customExpandedIds: nextCustomExpandedIds,
  };
}

// 按 6072e9be6 恢复（LP-0077）：旧位置 assets/harness/features/approvals.js:370 & features/elicitation-form.js:55
// 统一经 protocol/elicitation-form.ts::questionLeadText 过滤 AGY 英文占位句与裸 RPC 方法名，保留自然语言引导说明。
export function resolveQuestionCardLeadText(request: { readonly intro?: string | null; readonly method?: string | null }): string {
  const lead = questionLeadText({ message: request.intro ?? "" }, request.method || "item/tool/requestUserInput");
  return typeof lead === "string" ? sanitizeQuestionIntro(lead) : "";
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

// 按 6072e9be6 恢复（LP-0236）：旧位置 assets/harness/features/approval-state.js:69-100 & 09-claude-codex-history-models.case.mjs:4180,4228
// 统一经 protocol/approval-state.ts 的 blockingApprovalDraftKey / blockingApprovalIdentity / blockingApprovalDraft 维护问答草稿身份：
// 同题补齐 multiSelect 或进入 submitted 确认态时保留已填草稿不清空，新问答或题干变化生成独立身份绝不串用旧草稿。
export function buildQuestionApprovalDescriptor(questionRequest: QuestionRequestItem) {
  return {
    id: questionRequest.id,
    method: questionRequest.isAsync === true ? "remote/requestUserInputAsync" : "item/tool/requestUserInput",
    params: {
      nativeQuestion: {
        id: questionRequest.id,
        state: questionRequest.nativeQuestionSubmitted === true ? "submitted" : "waiting",
      },
      questions: questionRequest.questions.map(field => ({
        id: field.id,
        header: field.header ?? "",
        question: field.question ?? field.prompt ?? "",
        multiSelect: field.multiSelect === true,
        options: (field.options ?? []).map(opt => ({ id: opt.id, label: opt.label })),
      })),
    },
  };
}

export function resolveQuestionDeckDraftKey(questionRequest: QuestionRequestItem, threadId = ""): string {
  return String(blockingApprovalDraftKey(threadId, buildQuestionApprovalDescriptor(questionRequest)));
}

export function resolveQuestionDeckIdentity(questionRequest: QuestionRequestItem, threadId = ""): string {
  return String(blockingApprovalIdentity(threadId, buildQuestionApprovalDescriptor(questionRequest)));
}

export function hydrateQuestionStepStateFromDraft(questionRequest: QuestionRequestItem, draftMap: Map<string, unknown> | null | undefined): QuestionStepState {
  const base = buildInitialQuestionStepState(questionRequest);
  if (!draftMap || draftMap.size === 0) return base;
  const answers: Record<string, readonly string[]> = { ...base.answers };
  const customInputs: Record<string, string> = { ...base.customInputs };
  for (const field of questionRequest.questions) {
    const raw = draftMap.get(field.id);
    if (Array.isArray(raw)) {
      answers[field.id] = raw.map(v => String(v));
    } else if (typeof raw === "string" && raw.length > 0) {
      const matchedOpt = field.options?.find(opt => opt.id === raw || opt.label === raw);
      if (matchedOpt) {
        answers[field.id] = [matchedOpt.id || matchedOpt.label];
      } else {
        customInputs[field.id] = raw;
      }
    } else if (raw && typeof raw === "object") {
      const rec = raw as { readonly answers?: unknown; readonly customInput?: unknown };
      if (Array.isArray(rec.answers)) {
        answers[field.id] = rec.answers.map(v => String(v));
      }
      if (typeof rec.customInput === "string") {
        customInputs[field.id] = rec.customInput;
      }
    }
  }
  return { ...base, answers, customInputs };
}

export function persistQuestionStepStateToDraft(
  questionRequest: QuestionRequestItem,
  stepState: QuestionStepState,
  draftMap: Map<string, unknown> | null | undefined,
): void {
  if (!draftMap) return;
  for (const field of questionRequest.questions) {
    const selected = stepState.answers[field.id] ?? [];
    const custom = stepState.customInputs[field.id] ?? "";
    if (selected.length === 0 && !custom) {
      draftMap.delete(field.id);
    } else if (selected.length > 0 && !custom) {
      draftMap.set(field.id, selected.length === 1 && !field.multiSelect ? selected[0] : [...selected]);
    } else if (selected.length === 0 && custom) {
      draftMap.set(field.id, custom);
    } else {
      draftMap.set(field.id, { answers: [...selected], customInput: custom });
    }
  }
}

/**
 * 三段式问答卡片（OPT-023）：
 * 用户要求（2026-12-07 / OPT-023）多题问答点击当前题目选项后，3 秒后自动进入下一题且从最后一次点击起重新计时；
 * 同时通过卡片级状态实时刷新顶部进度条已答态与末题左侧未作答提示；聚焦/展开/输入自由文本框、滚动选项区、取消至未选或手动操作立即取消计时。（LP-0444 按 6072e9be6 恢复）
 * - 顶部进度条与步进控制 / 中部独立纵向滚动区（带上下动态阴影与手机横滑切题）/ 底部吸底右对齐操作栏；
 * - 不提供独立暂停按钮。
 */
export function QuestionDeckCard({
  threadId = "",
  questionRequest,
  allQuestions,
  activeRequestIndex,
  onSelectRequest,
  deckEntries,
  activeDeckIndex,
  onSelectDeckRequest,
  hideMultiStrip = false,
  backgroundApprovalCount,
  onCollapse,
  onSubmit,
  onSkip,
  onCancel,
  onCheckAsyncReceipt,
  onUnlockAsyncReceipt,
  onProgressChange,
  isMobile,
  readOnly,
  backendOnline = true,
  reducedMotion,
}: QuestionDeckCardProps) {
  const draftKey = useMemo(() => resolveQuestionDeckDraftKey(questionRequest, threadId), [questionRequest, threadId]);
  const [stepState, setStepState] = useState<QuestionStepState>(() =>
    hydrateQuestionStepStateFromDraft(
      questionRequest,
      blockingApprovalDraft(threadId, buildQuestionApprovalDescriptor(questionRequest)) as Map<string, unknown>,
    ),
  );
  const [customExpandedIds, setCustomExpandedIds] = useState<Readonly<Record<string, boolean>>>({});
  const [hasScrollBottom, setHasScrollBottom] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const cardRef = useRef<HTMLElement | null>(null);
  const customInputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const latestRequestRef = useRef(questionRequest);
  latestRequestRef.current = questionRequest;
  const lastDraftKeyRef = useRef(draftKey);

  useEffect(() => {
    if (lastDraftKeyRef.current === draftKey) return;
    lastDraftKeyRef.current = draftKey;
    const req = latestRequestRef.current;
    const draftMap = blockingApprovalDraft(threadId, buildQuestionApprovalDescriptor(req)) as Map<string, unknown>;
    setStepState(hydrateQuestionStepStateFromDraft(req, draftMap));
    setCustomExpandedIds({});
  }, [draftKey, threadId]);

  const answeredCount = useMemo(
    () => questionRequest.questions.filter(q => isQuestionAnswered(q, stepState.answers, stepState.customInputs)).length,
    [questionRequest.questions, stepState.answers, stepState.customInputs],
  );

  useEffect(() => {
    onProgressChange?.(answeredCount, questionRequest.questions.length);
  }, [answeredCount, onProgressChange, questionRequest.questions.length]);

  // 按 6072e9be6 恢复（LP-0452/LP-0460）：只读、离线、提交/确认中、异步回执锁或 Claude submitted 均锁定控件。
  const locked =
    readOnly ||
    !backendOnline ||
    questionRequest.status === "submitting" ||
    questionRequest.status === "confirming" ||
    Boolean(questionRequest.submissionState) ||
    questionRequest.nativeQuestionSubmitted === true;
  const currentField = questionRequest.questions[stepState.currentIndex] ?? null;
  const autoAdvance = useMemo(() => computeQuestionAutoAdvanceProgress(stepState, nowMs, QUESTION_AUTO_ADVANCE_MS), [stepState, nowMs]);

  // 按 6072e9be6 恢复（LP-0108 / LP-0445）：旧位置 assets/harness/features/approval-deck-render.js:624-660
  // 计时窗口内通过 attachQuestionAutoAdvanceGuards 统一监听 dialog[open]、visibilitychange/document.hidden、祖先 hidden/inert、window.blur 与 cancelAllQuestionAutoAdvance 广播。
  useEffect(() => {
    if (locked || stepState.autoAdvanceStartedAtMs === null || stepState.autoAdvanceCancelled) return;
    let cancelled = false;
    const cancelNow = () => {
      if (cancelled) return;
      cancelled = true;
      setStepState(prev => cancelQuestionAutoAdvance(prev));
    };
    const detachGuards = attachQuestionAutoAdvanceGuards({
      getCardNode: () => cardRef.current,
      onCancel: cancelNow,
    });
    if (cancelled) return detachGuards;
    const tick = () => {
      const doc = typeof document !== "undefined" ? document : null;
      if (isQuestionAutoAdvanceBlockedByHost(doc, cardRef.current)) {
        cancelNow();
        return;
      }
      const activeEl = doc?.activeElement ?? null;
      if (activeEl && isEditableTouchTarget(activeEl) && cardRef.current?.contains(activeEl)) {
        cancelNow();
        return;
      }
      const currentNow = Date.now();
      setNowMs(currentNow);
      const progress = computeQuestionAutoAdvanceProgress(stepState, currentNow, QUESTION_AUTO_ADVANCE_MS);
      if (progress.shouldAdvance) {
        setStepState(prev => stepQuestionIndex(prev, prev.currentIndex + 1));
      }
    };
    const timer = setInterval(tick, 100);
    return () => {
      clearInterval(timer);
      detachGuards();
    };
  }, [locked, stepState]);

  const introText = resolveQuestionCardLeadText(questionRequest);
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
    const now = Date.now();
    setNowMs(now);
    const next = applyQuestionOptionToggle({
      field,
      optionId,
      stepState,
      customExpandedIds,
      nowMs: now,
    });
    setStepState(next.stepState);
    persistQuestionStepStateToDraft(
      questionRequest,
      next.stepState,
      blockingApprovalDraft(threadId, buildQuestionApprovalDescriptor(questionRequest)) as Map<string, unknown>,
    );
    if (next.customExpandedIds !== customExpandedIds) {
      setCustomExpandedIds(next.customExpandedIds);
    }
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
      const nextState: QuestionStepState = {
        ...cancelQuestionAutoAdvance(prev),
        answers: nextAnswers,
        customInputs: { ...prev.customInputs, [fieldId]: nextValue },
      };
      persistQuestionStepStateToDraft(
        questionRequest,
        nextState,
        blockingApprovalDraft(threadId, buildQuestionApprovalDescriptor(questionRequest)) as Map<string, unknown>,
      );
      return nextState;
    });
  };

  const handleJumpTo = (idx: number) => setStepState(prev => stepQuestionIndex(prev, idx));
  const handleCancelAutoAdvance = () => setStepState(prev => cancelQuestionAutoAdvance(prev));
  const handleCollapse = () => {
    handleCancelAutoAdvance();
    onCollapse();
  };
  const { handlePointerDown, handlePointerUp, handlePointerCancel, handleTouchStart, handleTouchEnd, handleClickCapture } = useQuestionSwipeNavigation({
    isMobile,
    questionCount: questionRequest.questions.length,
    currentIndex: stepState.currentIndex,
    onJumpTo: handleJumpTo,
  });

  const handlePrimaryAction = () => {
    if (!isLastQuestion) {
      handleJumpTo(stepState.currentIndex + 1);
      return;
    }
    if (locked) return;
    if (firstUnansweredRequiredIdx >= 0) {
      // 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:680-686，漏答时自动切回出错题并提示
      handleJumpTo(firstUnansweredRequiredIdx);
      showToast("请回答所有问题", { variant: "error" });
      return;
    }
    onSubmit?.({ requestId: questionRequest.id, answers: stepState.answers, customInputs: stepState.customInputs });
  };

  // 按 6072e9be6 恢复（LP-0455）：旧位置 assets/harness/features/approvals.js:312,320
  const deckTotal = deckEntries && deckEntries.length > 0 ? deckEntries.length : 1;
  const safeDeckIndex = deckEntries && deckEntries.length > 0 ? Math.max(0, Math.min(deckEntries.length - 1, activeDeckIndex ?? 0)) : 0;
  const cardAriaLabel = `第 ${safeDeckIndex + 1} 项待处理请求，共 ${deckTotal} 项`;

  const cardFallbackTitle = resolveQuestionCardTitle(questionRequest);

  return (
    <section
      ref={cardRef}
      data-role="approval-dock-card"
      data-dock-layer="question"
      data-mobile={isMobile ? "true" : "false"}
      aria-label={cardAriaLabel}
      className={cn(
        // 用户要求（6072e9be6:conversation.css & OPT-023）：三段式卡片采用 20px（手机 18px）圆角与 bg-side 语义表面色
        // 同步接入 --approval-available-height（与 ElicitationFormCard / ApprovalDock 对齐），避免手机软键盘 adjustResize 时卡片被压扁或推出可视区
        "approval-card question-card flex w-full min-w-0 flex-col overflow-hidden rounded-[20px] max-[760px]:rounded-[18px] border border-line bg-side text-fg",
        isMobile ? "max-h-[min(430px,60dvh,var(--approval-available-height,60dvh))]" : "max-h-[min(460px,56dvh,var(--approval-available-height,56dvh))]",
      )}
    >
      <QuestionDeckHeader
        deckEntries={deckEntries}
        activeDeckIndex={activeDeckIndex}
        onSelectDeckRequest={onSelectDeckRequest}
        hideMultiStrip={hideMultiStrip}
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
          isAsync={questionRequest.isAsync === true}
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
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onClickCapture={handleClickCapture}
          onScrollBottomChange={setHasScrollBottom}
          autoAdvanceActive={autoAdvance.active}
        />
      ) : cardFallbackTitle ? (
        /* 按 6072e9be6 恢复（LP-0453）：旧位置 assets/harness/features/approvals.js:201 & approval-deck-render.js:378-385，无题目字段时回退展示标题「Codex 需要你回答」 */
        <div className="question-card-header px-3 pt-1 pb-2 text-[0.92857rem] font-medium leading-[1.45] text-fg select-text">
          <strong className="question-card-title">{cardFallbackTitle}</strong>
        </div>
      ) : null}

      <QuestionDeckFooter
        questionRequest={questionRequest}
        currentIndex={stepState.currentIndex}
        isMobile={isMobile}
        locked={locked}
        readOnly={readOnly}
        backendOnline={backendOnline}
        hasScrollBottom={hasScrollBottom}
        isLastQuestion={isLastQuestion}
        firstUnansweredRequiredIdx={firstUnansweredRequiredIdx}
        autoAdvance={autoAdvance}
        reducedMotion={reducedMotion}
        onSkip={onSkip}
        onCancel={onCancel}
        onCheckAsyncReceipt={onCheckAsyncReceipt}
        onUnlockAsyncReceipt={onUnlockAsyncReceipt}
        onPrimaryAction={handlePrimaryAction}
      />
    </section>
  );
}
