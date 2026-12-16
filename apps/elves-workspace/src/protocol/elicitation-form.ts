// 三实例统一问答卡片组件（单一实现）与 AGY 官方 ACP 表单协议适配器：
// Codex 异步、Codex 同步、Claude 实时、AGY 表单与 AGY 选项提问全部共用同一套题目字段与卡片装配逻辑，
// 选项统一为 <button class="question-option">，消除 <label><input type="radio"> 与 <form> 历史双轨。
export function splitQuestionOptionDisplay(rawLabel?: any, explicitDescription: any = ""): any {
  const prefixRecRe = /^(?:\(Recommended\)|（推荐）|\(推荐\))\s*/i;
  const suffixRecRe = /\s*(?:\(Recommended\)|（推荐）|\(推荐\))$/i;
  const original: any = String(rawLabel ?? "");
  let text: any = original.trim();
  let recommendedPosition: any = null;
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
  let description: any = typeof explicitDescription === "string" ? explicitDescription.trim() : "";
  // 先对与原文/主体完全相同的 description 去重（例如 AGY optionsOnly 同时把 name 写入 label 和 description），再按 “ — ” 拆分说明。
  if (description && (description === original.trim() || description === text.trim())) {
    description = "";
  }
  let label: any = text;
  if (!description) {
    const separator: any = text.indexOf(" — ");
    if (separator > 0) {
      label = text.slice(0, separator).trim();
      description = text.slice(separator + 3).trim();
      if (!recommendedPosition && suffixRecRe.test(label)) {
        const stripped: any = label.replace(suffixRecRe, "").trim();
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
export function questionLeadText(params?: any, method: any = ""): any {
  const raw: any = params?.reason || params?.message || "";
  if (typeof raw !== "string") return "";
  const trimmed: any = raw.trim();
  if (!trimmed || trimmed === method || trimmed === "item/tool/requestUserInput") return "";
  if (/^The agent has (?:a|\d+) questions?\.?$|^The agent has questions\.?$/i.test(trimmed)) return "";
  return trimmed;
}

// 识别 AGY 1.5.20 把每道选择题拆出的紧邻非必填 `*_other`（标题为 Other）字段，合并到所属题下方作为自由回答框；
// 表单校验与提交仍按完整原始 questions 数组与原字段 ID 分别提交，保持 ACP 协议 100% 兼容。
export function pairElicitationQuestions(questions: any = []): any {
  const list: any = Array.isArray(questions) ? questions : [];
  const entries: any = [];
  for (let index: any = 0; index < list.length; index++) {
    const question: any = list[index];
    const next: any = list[index + 1];
    const pairedOther: any =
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

export function effectiveQuestionCount(questions: any = [], nativeForm: any = false): any {
  return nativeForm ? pairElicitationQuestions(questions).length : Array.isArray(questions) ? questions.length : 0;
}

// 用户确认三实例问答卡片统一头部结构：左侧主标题 + 多题右侧“共 N 题”徽章 + 可选自然语言说明行。
export function elicitationContent(questions?: any, draft?: any): any {
  const entries: any = [];
  for (const question of questions) {
    let value: any = draft.get(question.id);
    const empty: any =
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
    const values: any = (question.options || []).map((option: any) => option.value);
    if (question.kind === "multiSelect") {
      if (!Array.isArray(value) || new Set<any>(value).size !== value.length || value.some((item: any) => !values.includes(item))) fail();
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
      const length: any = Array.from(value).length;
      if ((question.minLength != null && length < question.minLength) || (question.maxLength != null && length > question.maxLength)) fail();
    } else fail();
    entries.push([question.id, value]);
  }
  // Object.fromEntries 保留 __proto__ 等原生字段为普通键，不能用对象赋值改变原型。
  return Object.fromEntries(entries);
}
