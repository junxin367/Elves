// AGY 官方 ACP 表单与三实例统一问答卡片原语：选项显示名称与原值分开，答案保留每题字段身份和原生类型。
import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";
import { createTextarea, createTextInput } from "../ui/input.js";
import { notice } from "../ui/notice.js";

export function toggleQuestionClass(node, token, enabled) {
  if (!node) return;
  if (node.classList && typeof node.classList.toggle === "function") {
    node.classList.toggle(token, Boolean(enabled));
    return;
  }
  const parts = String(node.className || "")
    .split(/\s+/)
    .filter(Boolean);
  const exists = parts.includes(token);
  if (enabled && !exists) parts.push(token);
  else if (!enabled && exists) parts.splice(parts.indexOf(token), 1);
  node.className = parts.join(" ");
}

// 用户确认三实例问答的“推荐”标记须按对应实例原文位置展示（如 AGY 前置 `(Recommended) ` 显示在文案前，
// Claude / Codex 后置 `(Recommended)` / `（推荐）` 显示在文案后），且提问卡片与已回答用户气泡共用同一规则；
// 温和拆分推荐标记与无显式说明时的 “ — ” 说明，不改动原生提交值。
export function splitQuestionOptionDisplay(rawLabel, explicitDescription = "") {
  const prefixRecRe = /^(?:\(Recommended\)|（推荐）|\(推荐\))\s*/i;
  const suffixRecRe = /\s*(?:\(Recommended\)|（推荐）|\(推荐\))$/i;
  const original = String(rawLabel ?? "");
  let text = original.trim();
  let recommendedPosition = null;
  if (prefixRecRe.test(text)) {
    recommendedPosition = "prefix";
    text = text.replace(prefixRecRe, "").trim();
  } else if (suffixRecRe.test(text)) {
    recommendedPosition = "suffix";
    text = text.replace(suffixRecRe, "").trim();
  }
  if (!text) {
    // 若原文仅含推荐字样，取消徽标回退原文，避免正文与“推荐”徽章重复展示。
    recommendedPosition = null;
    text = original;
  }
  let description = typeof explicitDescription === "string" ? explicitDescription.trim() : "";
  // 先对与原文/主体完全相同的 description 去重（例如 AGY optionsOnly 同时把 name 写入 label 和 description），再按 “ — ” 拆分说明。
  if (description && (description === original.trim() || description === text.trim())) {
    description = "";
  }
  let label = text;
  if (!description) {
    const separator = text.indexOf(" — ");
    if (separator > 0) {
      label = text.slice(0, separator).trim();
      description = text.slice(separator + 3).trim();
      if (!recommendedPosition && suffixRecRe.test(label)) {
        const stripped = label.replace(suffixRecRe, "").trim();
        if (stripped) {
          recommendedPosition = "suffix";
          label = stripped;
        }
      }
    }
  }
  if (description && description === label) {
    description = "";
  }
  return {
    label: label || original,
    description,
    recommended: recommendedPosition !== null,
    recommendedPosition,
  };
}

// 提问卡片与已回答用户气泡共用的推荐徽标渲染：根据 recommendedPosition 决定前置或后置，
// 使用内联 span 节点包裹正文以同时兼容浏览器 DOM 与无 document.createTextNode 的单元测试环境。
export function appendQuestionOptionLabel(container, display) {
  const label = typeof display === "string" ? display : String(display?.label ?? "");
  const position =
    display && typeof display === "object" && display.recommended ? (display.recommendedPosition === "prefix" ? "prefix" : "suffix") : null;
  const textNode = element("span", "question-option-label-text", label);
  if (!position) {
    container.append(textNode);
    return;
  }
  const badge = element("span", position === "prefix" ? "question-rec-badge question-rec-badge--prefix" : "question-rec-badge", "推荐");
  if (position === "prefix") container.append(badge, textNode);
  else container.append(textNode, badge);
}

// 过滤裸露 RPC 方法名与 AGY 通用英文占位提示（含单数 "The agent has a question." 及题数模板），
// 仅展示有业务意义的自然语言说明，避免在问答第一行上方白占一行高度。
export function questionLeadText(params, method = "") {
  const raw = params?.reason || params?.message || "";
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === method || trimmed === "item/tool/requestUserInput") return "";
  if (/^The agent has (?:a|\d+) questions?\.?$|^The agent has questions\.?$/i.test(trimmed)) return "";
  return trimmed;
}

// 识别 AGY 1.5.20 把每道选择题拆出的紧邻非必填 `*_other`（标题为 Other）字段，合并到所属题下方作为自由回答框；
// 表单校验与提交仍按完整原始 questions 数组与原字段 ID 分别提交，保持 ACP 协议 100% 兼容。
export function pairElicitationQuestions(questions = []) {
  const list = Array.isArray(questions) ? questions : [];
  const entries = [];
  for (let index = 0; index < list.length; index++) {
    const question = list[index];
    const next = list[index + 1];
    const pairedOther =
      next &&
      ["singleSelect", "multiSelect"].includes(question?.kind) &&
      next.kind === "string" &&
      !next.required &&
      next.id === `${question.id}_other` &&
      /^other$/i.test(String(next.question || "").trim());
    if (pairedOther) {
      entries.push({ question, otherQuestion: next });
      index++;
    } else {
      entries.push({ question, otherQuestion: null });
    }
  }
  return entries;
}

export function effectiveQuestionCount(questions = [], nativeForm = false) {
  return nativeForm ? pairElicitationQuestions(questions).length : Array.isArray(questions) ? questions.length : 0;
}

// 用户确认三实例问答卡片统一头部结构：左侧主标题 + 多题右侧“共 N 题”徽章 + 可选自然语言说明行。
export function appendQuestionHeader(card, titleText, questionCount = 0, leadText = "") {
  const header = element("div", "question-card-header");
  header.append(element("strong", "question-card-title", titleText));
  if (questionCount > 1) header.append(element("span", "question-count-pill", `共 ${questionCount} 题`));
  card.append(header);
  if (leadText) card.append(element("p", "question-card-lead muted", leadText));
}

export function createQuestionFieldHead({ tag = "", multi = false, required = false, text = "" } = {}) {
  const head = element("div", "question-field-head");
  if (tag) head.append(element("span", "question-tag", tag));
  if (multi) head.append(element("span", "question-tag question-tag--multi", "多选"));
  if (required) head.append(element("span", "question-tag question-tag--required", "必填"));
  head.append(element("span", "question-field-title", text));
  return head;
}

export function syncQuestionOptionState(node, checked, { multi = false, disabled = false } = {}) {
  if (!node) return;
  const active = Boolean(checked);
  node.setAttribute("aria-pressed", String(active));
  toggleQuestionClass(node, "is-checked", active);
  toggleQuestionClass(node, "is-disabled", disabled);
  if (multi && node._indicatorNode) {
    node._indicatorNode.textContent = active ? "✓" : "";
  }
}

// 用户确认三实例问答统一使用纵向自然换行选项卡片，根治普通单行按钮（.ui-button--sm）导致的长选项左右爆框问题；
// 单选用圆形编号（1/2/3）、多选用圆角方形复选框（✓），兼容无 :has() 的 Android 内置浏览器。
export function createQuestionOptionRow({
  index = 0,
  label = "",
  description = "",
  multi = false,
  checked = false,
  disabled = false,
  optionValue = null,
  onClick = null,
} = {}) {
  const display = splitQuestionOptionDisplay(label, description);
  const row = element("button", "question-option");
  row.type = "button";
  row.disabled = Boolean(disabled);
  const accessibleName = `${display.label}${display.recommended ? "（推荐）" : ""}${display.description ? `，${display.description}` : ""}`;
  if (accessibleName) row.setAttribute("aria-label", accessibleName);
  if (optionValue !== null) {
    if (!row.dataset) row.dataset = {};
    row.dataset.optionValue = String(optionValue);
  }
  const indicator = element(
    "span",
    `question-option-indicator${multi ? " question-option-indicator--check" : ""}`,
    multi ? (checked ? "✓" : "") : String(index + 1),
  );
  indicator.setAttribute("aria-hidden", "true");
  const copy = element("span", "question-option-copy");
  const titleNode = element("span", "question-option-label");
  appendQuestionOptionLabel(titleNode, display);
  copy.append(titleNode);
  if (display.description) copy.append(element("span", "question-option-desc muted", display.description));
  row.append(indicator, copy);
  row._indicatorNode = indicator;
  syncQuestionOptionState(row, checked, { multi, disabled });
  if (typeof onClick === "function") {
    const handler = event => {
      if (row.disabled) return;
      onClick(event);
    };
    if (typeof row.addEventListener === "function") row.addEventListener("click", handler);
    else row.onclick = handler;
    row.action = handler;
  }
  return row;
}

export function elicitationContent(questions, draft) {
  const entries = [];
  for (const question of questions) {
    let value = draft.get(question.id);
    const empty =
      value === undefined ||
      value === null ||
      (typeof value === "string" &&
        !value.trim() &&
        (question.kind === "number" || question.kind === "integer" || (question.kind === "string" && !question.required))) ||
      (Array.isArray(value) && !value.length && !question.required);
    if (empty) {
      if (question.required) throw Object.assign(new Error(`请回答：${question.question}`), { questionId: question.id });
      continue;
    }
    const fail = () => {
      throw Object.assign(new Error(`请检查「${question.question}」的回答`), { questionId: question.id });
    };
    const values = (question.options || []).map(option => option.value);
    if (question.kind === "multiSelect") {
      if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(item => !values.includes(item))) fail();
      if (
        (question.minItems != null && value.length < question.minItems) ||
        (question.maxItems != null && value.length > question.maxItems)
      )
        fail();
      value = [...value];
    } else if (question.kind === "boolean") {
      if (typeof value !== "boolean") fail();
    } else if (question.kind === "integer" || question.kind === "number") {
      if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())))
        fail();
      value = Number(value);
      if (
        !Number.isFinite(value) ||
        (question.kind === "integer" && !Number.isSafeInteger(value)) ||
        (question.minimum != null && value < question.minimum) ||
        (question.maximum != null && value > question.maximum)
      )
        fail();
    } else if (question.kind === "string" || question.kind === "singleSelect") {
      if (typeof value !== "string" || (question.kind === "singleSelect" && !values.includes(value))) fail();
      const length = Array.from(value).length;
      if ((question.minLength != null && length < question.minLength) || (question.maxLength != null && length > question.maxLength))
        fail();
    } else fail();
    entries.push([question.id, value]);
  }
  // Object.fromEntries 保留 __proto__ 等原生字段为普通键，不能用对象赋值改变原型。
  return Object.fromEntries(entries);
}

export function renderElicitationForm(card, actions, request, draft, reply) {
  const questions = request.params.questions || [];
  const pairedEntries = pairElicitationQuestions(questions);
  for (const { question, otherQuestion } of pairedEntries) {
    // 仅采用原生显式默认值；false、0 和空数组有效，不能自动选中第一项。
    if (!draft.has(question.id) && Object.hasOwn(question, "default"))
      draft.set(question.id, Array.isArray(question.default) ? [...question.default] : question.default);
    if (otherQuestion && !draft.has(otherQuestion.id) && Object.hasOwn(otherQuestion, "default"))
      draft.set(otherQuestion.id, otherQuestion.default);
    const title = question.question || question.id;
    const field = element("div", "question-label question-field");
    field.setAttribute("role", "group");
    field.setAttribute("aria-label", title);
    if (question.required === true) field.setAttribute("aria-required", "true");
    const multi = question.kind === "multiSelect";
    field.append(
      createQuestionFieldHead({
        multi,
        required: question.required === true,
        text: title,
      }),
    );
    if (question.description) field.append(element("p", "question-field-desc muted", question.description));
    if (["singleSelect", "multiSelect", "boolean"].includes(question.kind)) {
      const choices = element(
        "div",
        `question-options question-options--list${question.kind === "boolean" ? " question-options--inline-pair" : ""}`,
      );
      const nodes = [];
      let otherInput = null;
      // 仅对非必填单选与 qN_other 做互斥清空；若主单选字段 required===true，清空会触发前后校验死锁，须保持共存。
      const exclusiveWithOther = !multi && question.required !== true;
      const requiresChoice = question.required === true || (multi && Number(question.minItems) >= 1);
      const selected = value => (multi ? (draft.get(question.id) || []).includes(value) : draft.get(question.id) === value);
      const syncNodes = () => {
        for (const [node, optionValue] of nodes) syncQuestionOptionState(node, selected(optionValue), { multi, disabled: node.disabled });
      };
      for (const [optionIndex, option] of (question.options || []).entries()) {
        const value = question.kind === "boolean" ? option.value === "true" : option.value;
        const choice = createQuestionOptionRow({
          index: optionIndex,
          label: option.label,
          description: option.description || "",
          multi,
          checked: selected(value),
          optionValue: option.value,
          onClick: () => {
            if (multi) {
              const values = new Set(draft.get(question.id) || []);
              values.has(value) ? values.delete(value) : values.add(value);
              draft.set(question.id, [...values]);
            } else if (selected(value)) {
              draft.set(question.id, undefined);
            } else {
              draft.set(question.id, value);
              // 非必填单选与内嵌 qN_other 保持互斥，避免同时发出互相矛盾的答案。
              if (exclusiveWithOther && otherQuestion && otherInput) {
                otherInput.value = "";
                draft.set(otherQuestion.id, "");
              }
            }
            syncNodes();
          },
        });
        nodes.push([choice, value]);
        choices.append(choice);
      }
      field.append(choices);
      if (otherQuestion) {
        otherInput = createTextarea({
          rows: 1,
          ariaLabel: `${title}：其他回答`,
          value: String(draft.get(otherQuestion.id) ?? ""),
          placeholder: requiresChoice ? "补充其他说明（选填）…" : multi ? "或补充其他说明…（可与上方多选同时提交）" : "或输入其他回答…",
          className: "elicitation-text-input question-other-input",
        });
        otherInput.oninput = () => {
          draft.set(otherQuestion.id, otherInput.value);
          if (exclusiveWithOther && otherInput.value.trim()) {
            draft.set(question.id, undefined);
            syncNodes();
          }
        };
        field.append(otherInput);
      }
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
      input.setAttribute("aria-required", String(question.required === true));
      input.oninput = () => draft.set(question.id, input.value);
      field.append(input);
    }
    card.append(field);
  }
  const submit = createButton({
    label: "提交回答",
    accessibleLabel: "按每个问题提交回答",
    variant: "primary",
    size: "sm",
    onClick: () => {
      let content;
      try {
        content = elicitationContent(questions, draft);
      } catch (error) {
        if (error?.questionId && typeof card._jumpToQuestionIndex === "function") {
          const badIdx = pairedEntries.findIndex(
            entry => entry.question?.id === error.questionId || entry.otherQuestion?.id === error.questionId,
          );
          if (badIdx >= 0) card._jumpToQuestionIndex(badIdx);
        }
        notice(error.message, true);
        return;
      }
      return reply("answer", { response: { action: "accept", content } });
    },
  });
  // 用户确认三实例问答底部统一右对齐：次操作（取消问答、拒绝回答）在左，唯一主按钮（提交回答）固定在最右，均为 32px（sm）等高。
  actions.append(
    createButton({
      label: "取消问答",
      accessibleLabel: "取消本次问题表单",
      variant: "secondary",
      size: "sm",
      onClick: () => reply("answer", { response: { action: "cancel" } }),
    }),
    createButton({
      label: "拒绝回答",
      accessibleLabel: "拒绝本次问题表单",
      variant: "secondary",
      size: "sm",
      onClick: () => reply("answer", { response: { action: "decline" } }),
    }),
    submit,
  );
}
