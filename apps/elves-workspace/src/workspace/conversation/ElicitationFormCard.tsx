import { Badge, Button, DateTimePicker, Icon, cn, showToast } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { BlockingReplyStatusRow, DockMultiRequestStrip } from "./ApprovalActionParts";
import {
  type DockDeckEntry,
  type ElicitationFieldSpec,
  type ElicitationRequestItem,
  type ElicitationSubmissionPayload,
  type PairedElicitationEntry,
  type QuestionRequestItem,
  type QuestionStepState,
  buildInitialElicitationDraft,
  pairElicitationFields,
  parseRawElicitationJson,
  resolveElicitationFields,
  validateElicitationDraft,
} from "./approvalElicitationModel";
import { QuestionDeckHeader } from "./QuestionDeckParts";
import { QuestionOptionLabelContent, focusInvalidElicitationField, formatQuestionOptionAriaLabel } from "./ConversationDockStage";

export { DockMultiRequestStrip, type DockMultiRequestStripProps, summarizeDockRequestShortLabel } from "./ApprovalActionParts";
export {
  type QuestionOptionDisplay,
  QuestionOptionLabelContent,
  focusInvalidElicitationField,
  formatQuestionOptionAriaLabel,
  splitQuestionOptionDisplay,
} from "./ConversationDockStage";

export interface ElicitationFormCardProps {
  readonly request: ElicitationRequestItem;
  readonly allRequests?: readonly ElicitationRequestItem[];
  readonly activeRequestIndex?: number;
  readonly onSelectRequest?: (requestId: string) => void;
  readonly deckEntries?: readonly DockDeckEntry[];
  readonly activeDeckIndex?: number;
  readonly onSelectDeckRequest?: (requestId: string) => void;
  readonly backgroundApprovalCount?: number;
  readonly onCollapse: () => void;
  readonly onSubmit?: (payload: ElicitationSubmissionPayload) => void;
  readonly isMobile?: boolean;
  readonly readOnly?: boolean;
  readonly backendOnline?: boolean;
}

function ElicitationChoiceOptions({
  field,
  isMulti,
  disabled,
  isSelected,
  onToggle,
}: {
  readonly field: ElicitationFieldSpec;
  readonly isMulti: boolean;
  readonly disabled: boolean;
  readonly isSelected: (optionValue: string) => boolean;
  readonly onToggle: (optionValue: string) => void;
}) {
  if (!field.options || field.options.length === 0) return null;
  return (
    <div className={cn("question-options flex gap-1", field.kind === "boolean" ? "question-options--inline-pair flex-row" : "flex-col")}>
      {field.options.map((opt, idx) => {
        const selected = isSelected(opt.value);
        // 按 6072e9be6 恢复（LP-0316）：旧位置 assets/harness/features/elicitation-form.js:437-445
        const accessibleName = formatQuestionOptionAriaLabel(opt.label, opt.description ?? "");
        return (
          <button
            key={opt.value}
            type="button"
            disabled={disabled}
            aria-label={accessibleName || undefined}
            aria-pressed={selected}
            data-option-value={opt.value}
            onClick={() => onToggle(opt.value)}
            className={cn(
              // 用户要求（T-D6 / conversation.css:1305）：等待回答时整行可点击选项禁止文字拖选（三实例统一为 button.question-option）；
              // 问题正文、说明及选项之外的自定义回答输入框继续保留原生选择与编辑能力。
              "question-option elves-focus-ring flex items-start gap-2 rounded-[10px] border px-2.5 py-2 text-left text-[length:var(--control-font-size-md,13px)] cursor-pointer select-none [-webkit-user-select:none]",
              field.kind === "boolean" ? "flex-1 justify-center" : "w-full",
              selected
                ? "border-[color-mix(in_srgb,var(--accent-solid)_42%,transparent)] bg-[color-mix(in_srgb,var(--text)_10.5%,transparent)] text-fg"
                : "border-transparent bg-[color-mix(in_srgb,var(--text)_3.2%,transparent)] text-fg hover:bg-[color-mix(in_srgb,var(--text)_7%,transparent)]",
              disabled && "cursor-not-allowed opacity-45",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "mt-0.5 inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center border text-[0.78571rem] font-medium tabular-nums",
                isMulti ? "rounded-[5px]" : "rounded-full",
                selected ? "border-accent-solid bg-accent-solid text-on-accent" : "border-line bg-bg text-muted",
              )}
            >
              {selected ? <Icon name="check" size={11} /> : isMulti ? null : idx + 1}
            </span>
            <QuestionOptionLabelContent label={opt.label} description={opt.description} />
          </button>
        );
      })}
    </div>
  );
}

function ElicitationOtherInput({
  questionLabel,
  otherValue,
  otherExpanded,
  disabled,
  exclusiveWithOther,
  triggerLabel,
  onClearMainChoice,
  onOtherChange,
  setOtherExpanded,
}: {
  readonly questionLabel: string;
  readonly otherValue: string;
  readonly otherExpanded: boolean;
  readonly disabled: boolean;
  readonly exclusiveWithOther: boolean;
  readonly triggerLabel: string;
  readonly onClearMainChoice: () => void;
  readonly onOtherChange?: (nextOther: string) => void;
  readonly setOtherExpanded: (expanded: boolean) => void;
}) {
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const clearCollapseTimer = () => {
    if (collapseTimerRef.current !== null) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  };

  useEffect(() => clearCollapseTimer, []);

  if (otherExpanded || otherValue.trim().length > 0) {
    return (
      <div className="question-other-collapsible flex items-start gap-1.5">
        <textarea
          ref={textareaRef}
          rows={1}
          disabled={disabled}
          value={otherValue}
          placeholder={triggerLabel}
          aria-label={`${questionLabel}：其他回答`}
          onFocus={clearCollapseTimer}
          onChange={event => {
            const raw = event.target.value;
            onOtherChange?.(raw);
            if (exclusiveWithOther && raw.trim()) onClearMainChoice();
          }}
          onBlur={() => {
            if (!otherValue.trim()) {
              collapseTimerRef.current = setTimeout(() => {
                collapseTimerRef.current = null;
                setOtherExpanded(false);
              }, 120);
            }
          }}
          className="question-other-input elves-focus-ring min-h-[34px] max-h-[120px] min-w-0 flex-1 resize-y rounded-[8px] border border-line bg-bg px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg outline-none select-text placeholder:text-muted"
        />
        {/* 按 6072e9be6 恢复（LP-0594）：旧位置 assets/harness/features/elicitation-form.js:387-388 */}
        <button
          type="button"
          disabled={disabled}
          title="收起并清空"
          aria-label="收起并清空"
          onClick={() => {
            clearCollapseTimer();
            onOtherChange?.("");
            setOtherExpanded(false);
          }}
          className="question-other-clear elves-focus-ring mt-0.5 inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted select-none hover:bg-hover hover:text-fg"
        >
          {/* 对齐 6072e9be6 conversation.css:1533：自定义回答清除按钮 × 图标固定 13px。 */}
          <Icon name="close" size={13} />
        </button>
      </div>
    );
  }
  return (
    <div className="question-other-collapsible is-collapsed">
      <button
        type="button"
        disabled={disabled}
        aria-label={`${questionLabel}：其他回答`}
        onClick={() => {
          setOtherExpanded(true);
          requestAnimationFrame(() => {
            textareaRef.current?.focus?.({ preventScroll: false });
            textareaRef.current?.scrollIntoView?.({ block: "nearest" });
          });
        }}
        className="question-other-trigger elves-focus-ring flex h-8 w-full cursor-pointer items-center rounded-[8px] border border-dashed border-line bg-transparent px-2.5 text-left text-[length:var(--control-font-size-sm,12px)] text-muted select-none [-webkit-user-select:none] hover:border-muted hover:text-fg"
      >
        {triggerLabel}
      </button>
    </div>
  );
}

function ElicitationFieldControl({
  field,
  otherField,
  value,
  otherValue,
  errorText,
  disabled,
  onChange,
  onOtherChange,
}: {
  readonly field: ElicitationFieldSpec;
  readonly otherField: ElicitationFieldSpec | null;
  readonly value: unknown;
  readonly otherValue: string;
  readonly errorText?: string;
  readonly disabled: boolean;
  readonly onChange: (nextValue: unknown) => void;
  readonly onOtherChange?: (nextOther: string) => void;
}) {
  const [secretVisible, setSecretVisible] = useState(false);
  const [otherExpanded, setOtherExpanded] = useState(() => otherValue.trim().length > 0);
  const normalizedFormat = field.format?.toLowerCase() ?? "";
  const isSecret = normalizedFormat === "password";
  const isDateOnly = normalizedFormat === "date";
  const isDateTime = normalizedFormat === "date-time";
  const isChoice = field.kind === "singleSelect" || field.kind === "multiSelect" || field.kind === "boolean";
  const isMulti = field.kind === "multiSelect";
  const exclusiveWithOther = !isMulti && !field.required;
  const requiresChoice = field.required || (isMulti && Number(field.minItems) >= 1);
  const otherTriggerLabel = requiresChoice ? "补充其他说明（选填）…" : isMulti ? "补充其他说明…（可与多选共存）" : "输入其他回答…";

  const isSelected = (optionValue: string): boolean => {
    if (field.kind === "boolean") {
      return value === (optionValue === "true");
    }
    if (isMulti) {
      return Array.isArray(value) && value.includes(optionValue);
    }
    return value === optionValue;
  };

  const handleToggleOption = (optionValue: string) => {
    if (disabled) return;
    if (field.kind === "boolean") {
      const boolVal = optionValue === "true";
      onChange(value === boolVal ? undefined : boolVal);
      return;
    }
    if (isMulti) {
      const existing = Array.isArray(value) ? [...value] : [];
      const next = existing.includes(optionValue) ? existing.filter(v => v !== optionValue) : [...existing, optionValue];
      onChange(next);
      return;
    }
    if (value === optionValue) {
      onChange(undefined);
    } else {
      onChange(optionValue);
      if (exclusiveWithOther && otherField) {
        onOtherChange?.("");
        setOtherExpanded(false);
      }
    }
  };

  // 用户要求（W-28，workspace-architecture-and-components.md）：
  // 工作区日期/时间表单控件统一复用公共组件 @elves/ui DateTimePicker（mode="date" / "datetime"），
  // 严禁在业务模块内使用原生 <input type="date"> 或 <input type="datetime-local">。
  const htmlInputType =
    normalizedFormat === "email"
      ? "email"
      : normalizedFormat === "uri" || normalizedFormat === "url"
        ? "url"
        : isSecret
          ? secretVisible
            ? "text"
            : "password"
          : "text";
  const stringValue = value === undefined || value === null ? "" : String(value);

  return (
    /* 按 6072e9be6 恢复（LP-0316）：旧位置 assets/harness/features/elicitation-form.js:230，必填字段组设置 aria-required="true" */
    <div
      role="group"
      aria-label={field.question}
      aria-required={field.required ? "true" : undefined}
      data-elicitation-field={field.id}
      className="flex flex-col gap-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--control-font-size-md,13px)] leading-[1.45] text-fg select-text">
        {isMulti ? (
          <Badge variant="info" size="sm" className="question-tag question-tag--multi">
            多选
          </Badge>
        ) : null}
        {field.required ? (
          <Badge variant="warning" size="sm" className="question-tag question-tag--required">
            必填
          </Badge>
        ) : null}
        <span className="font-medium">{field.question}</span>
      </div>

      {field.description ? (
        <p className="m-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted select-text">{field.description}</p>
      ) : null}

      {isChoice ? <ElicitationChoiceOptions field={field} isMulti={isMulti} disabled={disabled} isSelected={isSelected} onToggle={handleToggleOption} /> : null}

      {isChoice && otherField ? (
        <ElicitationOtherInput
          questionLabel={field.question}
          otherValue={otherValue}
          otherExpanded={otherExpanded}
          disabled={disabled}
          exclusiveWithOther={exclusiveWithOther}
          triggerLabel={otherTriggerLabel}
          onClearMainChoice={() => onChange(undefined)}
          onOtherChange={onOtherChange}
          setOtherExpanded={setOtherExpanded}
        />
      ) : null}

      {!isChoice && (isDateOnly || isDateTime) ? (
        <div data-role="elicitation-datetime-field" data-format={normalizedFormat} className="w-full">
          <DateTimePicker
            mode={isDateOnly ? "date" : "datetime"}
            size="sm"
            value={stringValue || null}
            disabled={disabled}
            invalid={Boolean(errorText)}
            ariaLabel={field.question}
            placeholder={isDateOnly ? (field.required ? "YYYY-MM-DD" : "选择日期（可留空）") : field.required ? "YYYY-MM-DD HH:mm" : "选择日期时间（可留空）"}
            onChange={(ms, formatted) => {
              if (isDateOnly) {
                onChange(formatted || "");
                return;
              }
              if (ms != null && Number.isFinite(ms)) {
                onChange(new Date(ms).toISOString());
              } else {
                onChange(formatted || "");
              }
            }}
            className="w-full"
          />
        </div>
      ) : !isChoice ? (
        <div className="relative flex items-center">
          <input
            type={htmlInputType}
            inputMode={field.kind === "integer" ? "numeric" : field.kind === "number" ? "decimal" : undefined}
            disabled={disabled}
            aria-label={field.question}
            aria-required={field.required || undefined}
            aria-invalid={Boolean(errorText) || undefined}
            value={stringValue}
            placeholder={field.required ? "填写回答…" : "可留空"}
            onChange={event => onChange(event.target.value)}
            className={cn(
              "elves-focus-ring h-8 w-full rounded-[8px] border bg-bg px-2.5 text-[length:var(--control-font-size-sm,12px)] text-fg outline-none select-text placeholder:text-muted",
              isSecret && "pr-8",
              errorText ? "border-danger-solid" : "border-line",
            )}
          />
          {isSecret ? (
            <button
              type="button"
              disabled={disabled}
              aria-label={secretVisible ? "隐藏内容" : "显示内容"}
              aria-pressed={secretVisible}
              onClick={() => setSecretVisible(prev => !prev)}
              className="elves-focus-ring absolute right-1 inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-muted select-none hover:bg-hover hover:text-fg"
            >
              <Icon name={secretVisible ? "eyeOff" : "eye"} size={14} />
            </button>
          ) : null}
        </div>
      ) : null}

      {errorText ? (
        <span role="alert" className="text-[length:var(--menu-description-font-size,11px)] text-danger-text select-text">
          {errorText}
        </span>
      ) : null}
    </div>
  );
}

// 按 6072e9be6 恢复（LP-0241）：旧位置 assets/harness/features/approval-deck-render.js:68-73 & 756-875
// 将 AGY 原生多题表单草稿投影为 QuestionDeckHeader 所需的进度状态，复用统一进度条与步进顶栏。
function buildElicitationStepperBridge(
  request: ElicitationRequestItem,
  pairedEntries: readonly PairedElicitationEntry[],
  draft: ReadonlyMap<string, unknown>,
  stepIndex: number,
): { readonly questionRequest: QuestionRequestItem; readonly stepState: QuestionStepState } {
  const answers: Record<string, readonly string[]> = {};
  const customInputs: Record<string, string> = {};
  const questions = pairedEntries.map(entry => {
    const val = draft.get(entry.question.id);
    const mainAnswered =
      entry.question.kind === "boolean"
        ? typeof val === "boolean"
        : entry.question.kind === "multiSelect"
          ? Array.isArray(val) && val.length > 0
          : val !== undefined && val !== null && String(val).trim().length > 0;
    const otherVal = entry.otherQuestion ? String(draft.get(entry.otherQuestion.id) ?? "") : "";
    answers[entry.question.id] = mainAnswered ? ["answered"] : [];
    customInputs[entry.question.id] = otherVal;
    return { id: entry.question.id, prompt: entry.question.question };
  });
  return {
    questionRequest: { id: request.id, title: request.title, status: request.status, questions },
    stepState: {
      currentIndex: stepIndex,
      totalQuestions: questions.length,
      answers,
      customInputs,
      autoAdvanceStartedAtMs: null,
      autoAdvanceCancelled: true,
    },
  };
}

function renderElicitationStandardHeader(props: ElicitationFormCardProps, pairedCount: number) {
  const { request, allRequests = [], activeRequestIndex = 0, onSelectRequest, deckEntries, activeDeckIndex = 0, onSelectDeckRequest } = props;
  const hasUnifiedMultiDeck = Boolean(deckEntries && deckEntries.length > 1 && onSelectDeckRequest);
  return (
    <>
      {hasUnifiedMultiDeck ? (
        <DockMultiRequestStrip deckEntries={deckEntries!} activeDeckIndex={activeDeckIndex} onSelectDeckRequest={onSelectDeckRequest!} />
      ) : allRequests.length > 1 ? (
        <div role="tablist" aria-label="待处理请求列表" className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line px-3 py-1.5">
          {allRequests.map((req, idx) => (
            <button
              key={req.id}
              type="button"
              role="tab"
              aria-selected={idx === activeRequestIndex}
              onClick={() => onSelectRequest?.(req.id)}
              className={cn(
                "elves-focus-ring shrink-0 cursor-pointer rounded-full border px-2.5 py-0.5 text-[length:var(--menu-description-font-size,11px)] select-none [-webkit-user-select:none]",
                idx === activeRequestIndex ? "border-accent-solid bg-accent-solid/15 text-accent-text" : "border-line bg-transparent text-muted hover:bg-hover",
              )}
            >
              表单 {idx + 1}
            </button>
          ))}
        </div>
      ) : null}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Icon name="settings" size={14} className="shrink-0 text-info" />
          <strong className="truncate text-[length:var(--control-font-size-md,13px)] font-semibold text-fg select-text">
            {request.title || (request.serverName ? `${request.serverName} 请求补充信息` : "工具请求补充信息")}
          </strong>
          {pairedCount > 1 ? (
            <Badge variant="neutral" size="sm">
              共 {pairedCount} 项
            </Badge>
          ) : null}
          {(props.backgroundApprovalCount ?? 0) > 0 ? (
            <Badge variant="warning" size="sm">
              待审批 {props.backgroundApprovalCount}
            </Badge>
          ) : null}
        </div>
        {/* 按 6072e9be6 恢复（LP-0443）：旧位置 assets/harness/features/approval-deck-render.js:351，问答/表单卡片收起按钮无障碍标签为「收起问答」 */}
        <button
          type="button"
          title="收起问答"
          aria-label="收起问答"
          onClick={props.onCollapse}
          className="approval-deck-collapse-btn elves-focus-ring inline-grid h-6 w-6 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted select-none hover:bg-hover hover:text-fg"
        >
          <Icon name="chevronDown" size={14} />
        </button>
      </header>
    </>
  );
}

/**
 * MCP Elicitation 动态表单卡片（对齐 elicitation-form.js）：
 * - 按 JSON Schema 声明式渲染 string / number / integer / boolean / enum / array / format / required / default 字段；
 * - 日期与日期时间字段统一复用 @elves/ui DateTimePicker（W-28），严禁使用原生 date / datetime-local；
 * - AGY 原生表单（method === "item/tool/requestUserInput"）启用多题单步步进（顶部进度条 + 非末题 3 按钮：取消问答/拒绝回答/下一题）；
 * - 实时字段校验与错误定位，提供取消问答 / 拒绝回答 / 提交回答三态操作。
 */
export function ElicitationFormCard(props: ElicitationFormCardProps) {
  const {
    request,
    allRequests = [],
    activeRequestIndex = 0,
    onSelectRequest,
    deckEntries,
    activeDeckIndex = 0,
    onSelectDeckRequest,
    backgroundApprovalCount = 0,
    onCollapse,
    onSubmit,
    isMobile = false,
    readOnly = false,
    backendOnline = true,
  } = props;
  const fields = useMemo(() => resolveElicitationFields(request), [request]);
  const pairedEntries = useMemo(() => pairElicitationFields(fields), [fields]);
  const isRawJsonMode = request.rawJsonMode === true || (fields.length === 0 && (request.mode === "form" || request.mode === "openai/form"));
  const isNativeFormStepper = !isRawJsonMode && request.method === "item/tool/requestUserInput" && pairedEntries.length > 0;
  const [draft, setDraft] = useState<Map<string, unknown>>(() => buildInitialElicitationDraft(fields));
  const [rawJsonDrafts, setRawJsonDrafts] = useState<Readonly<Record<string, string>>>({});
  const [stepByRequestId, setStepByRequestId] = useState<Readonly<Record<string, number>>>({});
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const [formStatus, setFormStatus] = useState("");
  const cardRef = useRef<HTMLElement | null>(null);
  const rawJsonText = rawJsonDrafts[request.id] ?? "";
  const rawStepIndex = stepByRequestId[request.id] ?? 0;
  const safeStepIndex = pairedEntries.length > 0 ? Math.max(0, Math.min(pairedEntries.length - 1, rawStepIndex)) : 0;

  const jumpToStep = (nextIndex: number) => {
    if (pairedEntries.length === 0) return;
    const clamped = Math.max(0, Math.min(pairedEntries.length - 1, nextIndex));
    setStepByRequestId(prev => (prev[request.id] === clamped ? prev : { ...prev, [request.id]: clamped }));
  };

  useEffect(() => {
    setDraft(buildInitialElicitationDraft(fields));
    setFieldErrors({});
    setFormStatus("");
  }, [request.id, fields]);

  const isSubmittingOrConfirming = request.status === "submitting" || request.status === "confirming";
  const locked = readOnly || !backendOnline || isSubmittingOrConfirming;
  const isMultiStepNonLast = isNativeFormStepper && pairedEntries.length > 1 && safeStepIndex < pairedEntries.length - 1 && !isSubmittingOrConfirming;

  const updateFieldValue = (fieldId: string, nextValue: unknown) => {
    setDraft(prev => {
      const next = new Map(prev);
      next.set(fieldId, nextValue);
      return next;
    });
    if (fieldErrors[fieldId]) {
      setFieldErrors(prev => {
        const next = { ...prev };
        delete next[fieldId];
        return next;
      });
    }
    if (formStatus) setFormStatus("");
  };

  const handleAccept = () => {
    if (locked) return;
    // 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:741-763
    if (isRawJsonMode) {
      const parsed = parseRawElicitationJson(rawJsonText);
      if (!parsed.ok) {
        setFormStatus(parsed.error);
        showToast(parsed.error, { variant: "error" });
        return;
      }
      setFormStatus("");
      onSubmit?.({ requestId: request.id, action: "accept", content: parsed.content });
      return;
    }
    const validation = validateElicitationDraft(fields, draft);
    if (!validation.ok) {
      setFieldErrors(validation.errors);
      setFormStatus(validation.firstErrorMessage);
      // 按 6072e9be6 恢复（LP-0594 / LP-0241）：旧位置 assets/harness/features/elicitation-form.js:597-601 & approval-deck-render.js:791-803
      // 多题 AGY 表单校验失败时先切回首个出错题，再定位聚焦出错字段并弹 toast 提示。
      const focusErr = () => focusInvalidElicitationField(cardRef.current, pairedEntries, validation.firstErrorFieldId);
      const badIdx =
        isNativeFormStepper && validation.firstErrorFieldId
          ? pairedEntries.findIndex(entry => entry.question.id === validation.firstErrorFieldId || entry.otherQuestion?.id === validation.firstErrorFieldId)
          : -1;
      if (badIdx >= 0 && badIdx !== safeStepIndex) {
        jumpToStep(badIdx);
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusErr);
        else focusErr();
      } else {
        focusErr();
      }
      if (validation.firstErrorMessage) showToast(validation.firstErrorMessage, { variant: "error" });
      return;
    }
    setFieldErrors({});
    setFormStatus("");
    onSubmit?.({ requestId: request.id, action: "accept", content: validation.content });
  };

  const deckTotal = deckEntries && deckEntries.length > 0 ? deckEntries.length : 1;
  const safeDeckIdx = deckEntries && deckEntries.length > 0 ? Math.max(0, Math.min(deckEntries.length - 1, activeDeckIndex)) : 0;
  const cardAriaLabel = `第 ${safeDeckIdx + 1} 项待处理请求，共 ${deckTotal} 项`;
  const effectiveStatusText = readOnly ? "此设备没有问答回复权限，请使用有权限的远程设备处理。" : !backendOnline ? "连接恢复后可以提交回答。" : formStatus;
  const stepperBridge = isNativeFormStepper ? buildElicitationStepperBridge(request, pairedEntries, draft, safeStepIndex) : null;

  return (
    <section
      ref={cardRef}
      data-role="approval-dock-card"
      data-dock-layer="elicitation"
      aria-label={cardAriaLabel}
      className={cn(
        "approval-card elicitation-card flex w-full min-w-0 flex-col overflow-hidden rounded-[20px] max-[760px]:rounded-[18px] border border-line bg-side text-fg",
        isNativeFormStepper && "question-card",
        isNativeFormStepper && (pairedEntries.length > 1 ? "is-multi-question" : "is-single-question"),
        isMobile ? "max-h-[min(430px,60dvh,var(--approval-available-height,60dvh))]" : "max-h-[min(460px,56dvh,var(--approval-available-height,56dvh))]",
      )}
    >
      {stepperBridge ? (
        <QuestionDeckHeader
          deckEntries={deckEntries}
          activeDeckIndex={activeDeckIndex}
          onSelectDeckRequest={onSelectDeckRequest}
          allQuestions={allRequests.map(req => ({ id: req.id, questions: [] }))}
          activeRequestIndex={activeRequestIndex}
          questionRequest={stepperBridge.questionRequest}
          stepState={stepperBridge.stepState}
          backgroundApprovalCount={backgroundApprovalCount}
          isMobile={isMobile}
          onSelectRequest={id => onSelectRequest?.(id)}
          onJumpTo={jumpToStep}
          onCollapse={onCollapse}
        />
      ) : (
        renderElicitationStandardHeader(props, pairedEntries.length)
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-2.5">
        {request.message ? <p className="m-0 text-[length:var(--control-font-size-sm,12px)] text-muted select-text">{request.message}</p> : null}

        {isRawJsonMode ? (
          /* 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:741-750 */
          <textarea
            rows={4}
            disabled={locked}
            value={rawJsonText}
            placeholder="按请求的 JSON 格式填写回答"
            aria-label="工具询问回答"
            onChange={event => {
              const nextVal = event.target.value;
              setRawJsonDrafts(prev => ({ ...prev, [request.id]: nextVal }));
              if (formStatus) setFormStatus("");
            }}
            className="elves-focus-ring min-h-[84px] w-full resize-y rounded-[8px] border border-line bg-bg px-2.5 py-2 font-mono text-[length:var(--code-font-size,12px)] leading-[1.5] text-fg outline-none select-text placeholder:text-muted"
          />
        ) : (
          pairedEntries.map(({ question, otherQuestion }, idx) => {
            const stepHidden = isNativeFormStepper && idx !== safeStepIndex;
            return (
              <div key={question.id} hidden={stepHidden} className={cn("question-field", stepHidden && "is-step-hidden hidden")}>
                <ElicitationFieldControl
                  field={question}
                  otherField={otherQuestion}
                  value={draft.get(question.id)}
                  otherValue={otherQuestion ? String(draft.get(otherQuestion.id) ?? "") : ""}
                  errorText={fieldErrors[question.id] || (otherQuestion ? fieldErrors[otherQuestion.id] : undefined)}
                  disabled={locked}
                  onChange={nextVal => updateFieldValue(question.id, nextVal)}
                  onOtherChange={otherQuestion ? nextOther => updateFieldValue(otherQuestion.id, nextOther) : undefined}
                />
              </div>
            );
          })
        )}
      </div>

      {/* 用户确认三实例问答底部统一右对齐：次操作（取消问答、拒绝回答）在左，唯一主按钮（提交回答/下一题）固定在最右，均为 32px（sm）等高（elicitation-form.js:607）。 */}
      <footer className="question-footer flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line px-3 py-2">
        <div className="min-w-0 flex-1">
          {!readOnly && request.status === "confirming" ? (
            <BlockingReplyStatusRow backendOnline={backendOnline} inline />
          ) : effectiveStatusText ? (
            <span
              role="status"
              className={cn(
                "question-status text-[length:var(--control-font-size-sm,12px)] select-text",
                formStatus && !readOnly && backendOnline ? "text-danger-text" : "text-muted",
              )}
            >
              {effectiveStatusText}
            </span>
          ) : null}
        </div>
        {!readOnly ? (
          <div className="question-actions flex shrink-0 items-center gap-1.5">
            {!isRawJsonMode && request.allowCancel !== false ? (
              <Button
                variant="secondary"
                size="sm"
                aria-label="取消本次问题表单"
                disabled={locked}
                onClick={() => onSubmit?.({ requestId: request.id, action: "cancel" })}
              >
                取消问答
              </Button>
            ) : null}
            {isRawJsonMode || request.allowDeny !== false ? (
              <Button
                variant="secondary"
                size="sm"
                aria-label={isRawJsonMode ? "拒绝工具询问" : "拒绝本次问题表单"}
                disabled={locked}
                onClick={() => onSubmit?.({ requestId: request.id, action: "decline" })}
              >
                {isRawJsonMode ? "拒绝" : "拒绝回答"}
              </Button>
            ) : null}
            {isMultiStepNonLast ? (
              /* 按 6072e9be6 恢复（LP-0241）：旧位置 assets/harness/features/approval-deck-render.js:825-845，非末题底部主按钮为「下一题」（本地只读翻题不因断线禁用） */
              <Button
                variant="primary"
                size="sm"
                aria-label={`进入下一题（第 ${safeStepIndex + 2} / ${pairedEntries.length} 题）`}
                onClick={() => jumpToStep(safeStepIndex + 1)}
                className="approval-step-next-btn"
              >
                下一题
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                aria-label={isRawJsonMode ? "提交工具询问" : "按每个问题提交回答"}
                disabled={locked}
                loading={request.status === "submitting"}
                onClick={handleAccept}
              >
                {isRawJsonMode ? "提交" : "提交回答"}
              </Button>
            )}
          </div>
        ) : null}
      </footer>
    </section>
  );
}
