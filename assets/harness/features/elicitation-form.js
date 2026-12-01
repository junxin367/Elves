// AGY 官方 ACP 表单：选项显示名称与原值分开，答案保留每题的字段身份和原生类型。
import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";
import { createTextarea, createTextInput } from "../ui/input.js";
import { notice } from "../ui/notice.js";

export function elicitationContent(questions, draft) {
  const entries = [];
  for (const question of questions) {
    let value = draft.get(question.id);
    const empty = value === undefined || value === null || typeof value === "string" && !value.trim()
      && (question.kind === "number" || question.kind === "integer" || question.kind === "string" && !question.required)
      || Array.isArray(value) && !value.length && !question.required;
    if (empty) {
      if (question.required) throw new Error(`请回答：${question.question}`);
      continue;
    }
    const fail = () => { throw new Error(`请检查「${question.question}」的回答`); };
    const values = (question.options || []).map(option => option.value);
    if (question.kind === "multiSelect") {
      if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(item => !values.includes(item))) fail();
      if (question.minItems != null && value.length < question.minItems
          || question.maxItems != null && value.length > question.maxItems) fail();
      value = [...value];
    } else if (question.kind === "boolean") {
      if (typeof value !== "boolean") fail();
    } else if (question.kind === "integer" || question.kind === "number") {
      if (typeof value !== "number" && (typeof value !== "string"
          || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))) fail();
      value = Number(value);
      if (!Number.isFinite(value) || question.kind === "integer" && !Number.isSafeInteger(value)
          || question.minimum != null && value < question.minimum
          || question.maximum != null && value > question.maximum) fail();
    } else if (question.kind === "string" || question.kind === "singleSelect") {
      if (typeof value !== "string" || question.kind === "singleSelect" && !values.includes(value)) fail();
      const length = Array.from(value).length;
      if (question.minLength != null && length < question.minLength
          || question.maxLength != null && length > question.maxLength) fail();
    } else fail();
    entries.push([question.id, value]);
  }
  // Object.fromEntries 保留 __proto__ 等原生字段为普通键，不能用对象赋值改变原型。
  return Object.fromEntries(entries);
}

export function renderElicitationForm(card, actions, request, draft, reply) {
  const questions = request.params.questions || [];
  for (const question of questions) {
    // 仅采用原生显式默认值；false、0 和空数组有效，不能自动选中第一项。
    if (!draft.has(question.id) && Object.hasOwn(question, "default"))
      draft.set(question.id, Array.isArray(question.default) ? [...question.default] : question.default);
    const title = question.question || question.id;
    const field = element("div", "question-label");
    field.setAttribute("role", "group"); field.setAttribute("aria-label", title);
    field.append(element("span", "", `${title}${question.required ? "（必填）" : "（可选）"}`));
    if (question.description) field.append(element("small", "muted", question.description));
    if (["singleSelect", "multiSelect", "boolean"].includes(question.kind)) {
      const choices = element("div", "question-options"), nodes = [];
      const selected = value => question.kind === "multiSelect"
        ? (draft.get(question.id) || []).includes(value) : draft.get(question.id) === value;
      for (const option of question.options || []) {
        const value = question.kind === "boolean" ? option.value === "true" : option.value;
        const choice = createButton({
          label: option.label, accessibleLabel: option.label, variant: "secondary", size: "sm",
          onClick: () => {
            if (choice.disabled) return;
            if (question.kind === "multiSelect") {
              const values = new Set(draft.get(question.id) || []);
              values.has(value) ? values.delete(value) : values.add(value);
              draft.set(question.id, [...values]);
            } else if (selected(value)) draft.set(question.id, undefined);
            else draft.set(question.id, value);
            for (const [node, optionValue] of nodes) node.setAttribute("aria-pressed", String(selected(optionValue)));
          },
        });
        choice.setAttribute("aria-pressed", String(selected(value)));
        nodes.push([choice, value]); choices.append(choice);
      }
      field.append(choices);
    } else {
      const numeric = question.kind === "number" || question.kind === "integer";
      const input = numeric
        ? createTextInput({
          type: "text",
          ariaLabel: title,
          value: String(draft.get(question.id) ?? ""),
          placeholder: question.required ? "填写回答…" : "可留空",
          // 用文本保留未完成数字，提交时严格解析；避免 number 控件把无效内容变成空值后静默省略。
          inputMode: question.kind === "integer" ? "numeric" : "decimal",
          className: "question-input",
        })
        : createTextarea({
          rows: 1,
          ariaLabel: title,
          value: String(draft.get(question.id) ?? ""),
          placeholder: question.required ? "填写回答…" : "可留空",
          // 单行问答文本框使用 36px 紧凑起高类，避免被 .ui-textarea 默认 84px 撑高。
          className: "elicitation-text-input",
        });
      input.setAttribute("aria-required", String(question.required));
      input.oninput = () => draft.set(question.id, input.value);
      field.append(input);
    }
    card.append(field);
  }
  const submit = createButton({
    label: "提交回答", accessibleLabel: "按每个问题提交回答", variant: "primary",
    onClick: () => {
      if (submit.disabled) return;
      let content;
      try { content = elicitationContent(questions, draft); }
      catch (error) { notice(error.message, true); return; }
      return reply("answer", { response: { action: "accept", content } });
    },
  });
  actions.append(
    submit,
    createButton({ label: "拒绝回答", accessibleLabel: "拒绝本次问题表单", variant: "secondary", onClick: () => reply("answer", { response: { action: "decline" } }) }),
    createButton({ label: "取消问答", accessibleLabel: "取消本次问题表单", variant: "secondary", onClick: () => reply("answer", { response: { action: "cancel" } }) })
  );
}
