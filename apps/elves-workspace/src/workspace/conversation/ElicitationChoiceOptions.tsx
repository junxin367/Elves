import { Icon, cn } from "@elves/ui";
import type { ElicitationFieldSpec } from "./approvalElicitationModel";
import { QuestionOptionLabelContent, formatQuestionOptionAriaLabel } from "./ConversationDockStage";

export function ElicitationChoiceOptions({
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
