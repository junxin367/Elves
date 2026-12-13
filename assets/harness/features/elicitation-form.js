// 三实例统一问答卡片组件（单一实现）与 AGY 官方 ACP 表单协议适配器：
// Codex 异步、Codex 同步、Claude 实时、AGY 表单与 AGY 选项提问全部共用同一套题目字段与卡片装配逻辑，
// 选项统一为 <button class="question-option">，消除 <label><input type="radio"> 与 <form> 历史双轨。
import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { createActionInput, createTextarea, createTextInput } from "../ui/input.js";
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
  const position = display && typeof display === "object" && display.recommended ? (display.recommendedPosition === "prefix" ? "prefix" : "suffix") : null;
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
// OPT-023：三实例共用的折叠式自由回答原语。
// 存在预设选项且自由回答为空时收合为虚线轻量触发行，点击展开并聚焦真实 <textarea>（常驻 DOM 以兼容草稿/校验/禁用同步），
// 右侧附一键清空收起 × 按钮，空值失焦自动收合。
export function createSecretQuestionControl({ ariaLabel = "", value = "", placeholder = "输入内容…", disabled = false, onInput = null } = {}) {
  let visible = false;
  const toggle = element("button", "ui-input-action-btn");
  toggle.type = "button";
  toggle.disabled = Boolean(disabled);
  toggle.setAttribute("aria-label", "显示内容");
  toggle.setAttribute("aria-pressed", "false");
  toggle.title = "显示内容";
  toggle.append(icon("eye"));
  const { wrap, input } = createActionInput({
    type: "password",
    ariaLabel,
    value,
    placeholder,
    disabled: Boolean(disabled),
    autocomplete: "off",
    spellcheck: false,
    className: "question-secret-wrap",
    inputClassName: "question-input",
    actions: [toggle],
  });
  const flip = () => {
    if (input.disabled) return;
    visible = !visible;
    input.type = visible ? "text" : "password";
    const label = visible ? "隐藏内容" : "显示内容";
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("aria-pressed", String(visible));
    toggle.title = label;
    if (typeof toggle.replaceChildren === "function") toggle.replaceChildren(icon(visible ? "eyeOff" : "eye"));
  };
  if (typeof toggle.addEventListener === "function") toggle.addEventListener("click", flip);
  else toggle.onclick = flip;
  input.oninput = onInput;
  return { control: wrap, input };
}

// 统一问答单题渲染器（三实例 5 条协议路径共用唯一实现）：
// 统一输出 .question-field > .question-field-head + 可选 .question-field-desc + .question-options(.question-option button) + 自由输入/提示。
export function renderQuestionField({
  title = "",
  tag = "",
  multi = false,
  required = false,
  description = "",
  inlinePair = false,
  disabled = false,
  options = [],
  isSelected = () => false,
  onSelectOption = null,
  inputMode = "none",
  limitHint = "",
  inputValue = "",
  inputAriaLabel = "",
  inputPlaceholder = "",
  triggerLabel = "输入其他回答…",
  inputClassName = "question-other-input",
  inputRequired = false,
  onInput = null,
  onChange = null,
} = {}) {
  const field = element("div", "question-label question-field");
  field.setAttribute("role", "group");
  if (title) field.setAttribute("aria-label", title);
  if (required) field.setAttribute("aria-required", "true");
  field.append(createQuestionFieldHead({ tag, multi, required, text: title }));
  if (description) field.append(element("p", "question-field-desc muted", description));

  const optionRows = [];
  let input = null;
  let otherControl = null;

  const syncOptions = () => {
    for (const [node, optionValue] of optionRows) {
      syncQuestionOptionState(node, isSelected(optionValue), { multi, disabled: node.disabled });
    }
  };
  const clearInput = () => {
    if (input) input.value = "";
    otherControl?.syncExpanded(false);
  };

  if (Array.isArray(options) && options.length) {
    const choices = element("div", `question-options question-options--list${inlinePair ? " question-options--inline-pair" : ""}`);
    for (const [optionIndex, option] of options.entries()) {
      const choice = createQuestionOptionRow({
        index: optionIndex,
        label: option.label,
        description: option.description || "",
        multi,
        checked: isSelected(option.value),
        disabled,
        optionValue: option.optionAttrValue !== undefined ? option.optionAttrValue : option.value,
        onClick: () => {
          onSelectOption?.(option.value, { clearInput, syncOptions });
          syncOptions();
          onChange?.();
        },
      });
      optionRows.push([choice, option.value]);
      choices.append(choice);
    }
    field.append(choices);
  }

  const handleTextInput = () => {
    onInput?.(input ? input.value : "", { syncOptions });
    syncOptions();
    onChange?.();
  };

  if (inputMode === "none") {
    if (limitHint) field.append(element("p", "question-limit-hint muted", limitHint));
  } else if (inputMode === "secret") {
    const secret = createSecretQuestionControl({
      ariaLabel: inputAriaLabel || title,
      value: inputValue,
      placeholder: inputPlaceholder || "输入内容…",
      disabled,
      onInput: handleTextInput,
    });
    input = secret.input;
    field.append(secret.control);
  } else if (inputMode === "collapsible-other") {
    otherControl = createCollapsibleOtherInput({
      ariaLabel: inputAriaLabel || `${title}：其他回答`,
      value: inputValue,
      triggerLabel,
      placeholder: inputPlaceholder || triggerLabel,
      disabled,
      className: inputClassName || "question-other-input",
      onInput: handleTextInput,
    });
    input = otherControl.input;
    field.append(otherControl.container);
  } else if (inputMode === "number" || inputMode === "integer") {
    input = createTextInput({
      type: "text",
      ariaLabel: inputAriaLabel || title,
      value: inputValue,
      placeholder: inputPlaceholder || (required ? "填写回答…" : "可留空"),
      disabled,
      // 用文本保留未完成数字，提交时严格解析；避免 number 控件把无效内容变成空值后静默省略。
      inputMode: inputMode === "integer" ? "numeric" : "decimal",
      className: inputClassName || "question-input",
    });
    if (inputRequired) input.setAttribute("aria-required", "true");
    else if (required) input.setAttribute("aria-required", "true");
    else input.setAttribute("aria-required", "false");
    input.oninput = handleTextInput;
    field.append(input);
  } else if (inputMode === "textarea") {
    input = createTextarea({
      rows: 1,
      ariaLabel: inputAriaLabel || title,
      value: inputValue,
      placeholder: inputPlaceholder || "输入你的回答…",
      disabled,
      className: inputClassName || "question-other-input",
    });
    if (inputRequired) input.setAttribute("aria-required", "true");
    input.oninput = handleTextInput;
    field.append(input);
  }

  return { field, input, otherControl, syncOptions, clearInput };
}

// 统一问答卡片装配器：三实例异步与阻塞问答共用同一头部、题组列表与底栏结构。
export function renderQuestionCard(
  card,
  { title = "", count = 0, leadText = "", fields = [], statusText = "", actions = null, actionsHidden = false, wrapActions = false, disabled = false } = {},
) {
  if (title) appendQuestionHeader(card, title, count, leadText);
  const renderedFields = [];
  for (const spec of fields) {
    const rendered = renderQuestionField({ ...spec, disabled: Boolean(disabled || spec.disabled) });
    renderedFields.push(rendered);
    card.append(rendered.field);
  }
  const footer = element("div", "question-footer");
  const status = element("p", "question-status muted");
  status.setAttribute("role", "status");
  if (statusText) status.textContent = statusText;
  const actionsNode = actions || element("div", "approval-actions question-actions");
  if (wrapActions) actionsNode.classList.add("question-actions--wrap");
  if (actionsHidden) actionsNode.hidden = true;
  footer.append(status, actionsNode);
  card.append(footer);
  return { footer, status, actions: actionsNode, renderedFields };
}

export function createCollapsibleOtherInput({
  value = "",
  ariaLabel = "",
  triggerLabel = "输入其他回答…",
  placeholder = "输入自定义回答…",
  disabled = false,
  className = "question-other-input",
  onInput = null,
} = {}) {
  const initialValue = String(value ?? "");
  const container = element("div", `question-other-collapsible${initialValue.trim() ? "" : " is-collapsed"}`);
  const trigger = element("button", "question-other-trigger");
  trigger.type = "button";
  trigger.disabled = Boolean(disabled);
  trigger.setAttribute("aria-label", ariaLabel || triggerLabel);
  trigger.append(icon("edit"), element("span", "question-other-trigger-label", triggerLabel));

  const editorWrap = element("div", "question-other-editor-wrap");
  const input = createTextarea({
    rows: 1,
    ariaLabel,
    value: initialValue,
    placeholder,
    disabled: Boolean(disabled),
    className,
  });
  const clearBtn = element("button", "question-other-clear");
  clearBtn.type = "button";
  clearBtn.disabled = Boolean(disabled);
  clearBtn.title = "收起并清空";
  clearBtn.setAttribute("aria-label", "收起并清空");
  clearBtn.append(icon("close"));
  editorWrap.append(input, clearBtn);
  container.append(trigger, editorWrap);

  const syncExpanded = expanded => {
    const open = Boolean(expanded || String(input.value ?? "").trim().length > 0);
    toggleQuestionClass(container, "is-collapsed", !open);
  };

  trigger.onclick = () => {
    if (trigger.disabled || input.disabled) return;
    syncExpanded(true);
    input.focus?.({ preventScroll: false });
    input.scrollIntoView?.({ block: "nearest" });
  };
  clearBtn.onclick = () => {
    if (clearBtn.disabled || input.disabled) return;
    input.value = "";
    toggleQuestionClass(container, "is-collapsed", true);
    onInput?.();
  };
  input.oninput = () => {
    if (String(input.value ?? "").trim().length > 0) toggleQuestionClass(container, "is-collapsed", false);
    onInput?.();
  };
  input.onblur = () => {
    if (String(input.value ?? "").trim().length > 0) return;
    setTimeout(() => {
      const focused = typeof document !== "undefined" && document.activeElement === input;
      if (!focused && !String(input.value ?? "").trim()) {
        toggleQuestionClass(container, "is-collapsed", true);
      }
    }, 120);
  };

  return { container, input, trigger, clearBtn, syncExpanded };
}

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
      if ((question.minItems != null && value.length < question.minItems) || (question.maxItems != null && value.length > question.maxItems)) fail();
      value = [...value];
    } else if (question.kind === "boolean") {
      if (typeof value !== "boolean") fail();
    } else if (question.kind === "integer" || question.kind === "number") {
      if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))) fail();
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
      if ((question.minLength != null && length < question.minLength) || (question.maxLength != null && length > question.maxLength)) fail();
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
    if (otherQuestion && !draft.has(otherQuestion.id) && Object.hasOwn(otherQuestion, "default")) draft.set(otherQuestion.id, otherQuestion.default);
    const title = question.question || question.id;
    const multi = question.kind === "multiSelect";
    const isChoice = ["singleSelect", "multiSelect", "boolean"].includes(question.kind);
    // 仅对非必填单选与 qN_other 做互斥清空；若主单选字段 required===true，清空会触发前后校验死锁，须保持共存。
    const exclusiveWithOther = !multi && question.required !== true;
    const requiresChoice = question.required === true || (multi && Number(question.minItems) >= 1);
    const selected = value => (multi ? (draft.get(question.id) || []).includes(value) : draft.get(question.id) === value);
    const promptLabel = requiresChoice ? "补充其他说明（选填）…" : multi ? "补充其他说明…（可与多选共存）" : "输入其他回答…";
    const numeric = question.kind === "number" || question.kind === "integer";

    const rendered = renderQuestionField({
      title,
      multi,
      required: question.required === true,
      description: question.description || "",
      inlinePair: question.kind === "boolean",
      options: isChoice
        ? (question.options || []).map(option => ({
            value: question.kind === "boolean" ? option.value === "true" : option.value,
            optionAttrValue: option.value,
            label: option.label,
            description: option.description || "",
          }))
        : [],
      isSelected: selected,
      onSelectOption: (value, { clearInput }) => {
        if (multi) {
          const values = new Set(draft.get(question.id) || []);
          values.has(value) ? values.delete(value) : values.add(value);
          draft.set(question.id, [...values]);
        } else if (selected(value)) {
          draft.set(question.id, undefined);
        } else {
          draft.set(question.id, value);
          // 非必填单选与内嵌 qN_other 保持互斥，避免同时发出互相矛盾的答案。
          if (exclusiveWithOther && otherQuestion) {
            clearInput();
            draft.set(otherQuestion.id, "");
          }
        }
      },
      inputMode: isChoice ? (otherQuestion ? "collapsible-other" : "none") : numeric ? question.kind : "textarea",
      inputValue: isChoice ? (otherQuestion ? String(draft.get(otherQuestion.id) ?? "") : "") : String(draft.get(question.id) ?? ""),
      inputAriaLabel: isChoice && otherQuestion ? `${title}：其他回答` : title,
      triggerLabel: promptLabel,
      inputPlaceholder: isChoice ? promptLabel : question.required ? "填写回答…" : "可留空",
      inputClassName: isChoice ? "elicitation-text-input question-other-input" : numeric ? "question-input" : "elicitation-text-input",
      inputRequired: !isChoice && question.required === true,
      onInput: rawValue => {
        if (isChoice && otherQuestion) {
          draft.set(otherQuestion.id, rawValue);
          if (exclusiveWithOther && rawValue.trim()) draft.set(question.id, undefined);
        } else {
          draft.set(question.id, rawValue);
        }
      },
    });
    if (!isChoice && rendered.input) rendered.input.setAttribute("aria-required", String(question.required === true));
    card.append(rendered.field);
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
          const badIdx = pairedEntries.findIndex(entry => entry.question?.id === error.questionId || entry.otherQuestion?.id === error.questionId);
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
