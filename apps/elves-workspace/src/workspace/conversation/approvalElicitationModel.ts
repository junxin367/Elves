// 审批 / 提问三态停靠与 MCP Elicitation JSON Schema 动态表单校验纯 TS 模型（零 DOM/React 依赖）。
// 对齐 assets/harness/features/elicitation-form.js 与 docs/product-standards/core/product-behavior.md。

/* ---------- 1. 审批 / 提问三态停靠模型（ApprovalDock） ---------- */

// 用户要求（docs/product-standards/core/product-behavior.md 第 124-131 行）：
// - 文档流 .composer-dock-stage 停靠零遮挡，手动折叠或聚焦收窄胶囊条固定高 38px；
// - 移动端（<= 760px）底部触发条与按钮等高 34px；
// - 多问题提问在非末题选中选项后 3 秒（3000ms）自动推进下一题，可随时取消。
export const APPROVAL_DOCK_COLLAPSED_HEIGHT_PX = 38;
export const APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX = 34;
export const APPROVAL_DOCK_MOBILE_BREAKPOINT_PX = 760;
export const QUESTION_AUTO_ADVANCE_MS = 3000;
export const QUESTION_SEGMENT_MAX_COUNT = 6;

export type ApprovalDockMode = "card" | "composer-focus" | "manual-collapse";
export type ApprovalDockEvent = "composer-focus" | "composer-blur-outside" | "escape" | "composer-submitted" | "manual-collapse" | "expand";
export type ApprovalDockLayer = "none" | "question" | "elicitation" | "approval";
export type ApprovalDecision = "allow_once" | "allow_always" | "deny" | "cancel_turn";

export interface ApprovalToolParameter {
  readonly name: string;
  readonly displayName?: string;
  readonly value: unknown;
}

export interface ApprovalRequestItem {
  readonly id: string;
  readonly kind: "command" | "file" | "mcp" | "plan" | "permission";
  readonly title: string;
  readonly description?: string;
  readonly command?: string;
  readonly riskLevel?: "normal" | "high";
  readonly allowAlways?: boolean;
  readonly parameters?: readonly ApprovalToolParameter[];
  readonly status?: "pending" | "submitting" | "confirming";
}

export interface QuestionOptionItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
}

export interface QuestionFieldItem {
  readonly id: string;
  readonly header?: string;
  readonly prompt: string;
  readonly required?: boolean;
  readonly multiSelect?: boolean;
  readonly allowCustomInput?: boolean;
  readonly isSecret?: boolean;
  readonly options?: readonly QuestionOptionItem[];
}

export interface QuestionRequestItem {
  readonly id: string;
  readonly title?: string;
  readonly intro?: string;
  readonly questions: readonly QuestionFieldItem[];
  readonly allowCancel?: boolean;
  readonly allowDeny?: boolean;
  readonly status?: "pending" | "submitting" | "confirming";
}

/* ---------- 2. MCP Elicitation JSON Schema 动态表单模型 ---------- */

export type ElicitationFieldKind = "string" | "number" | "integer" | "boolean" | "singleSelect" | "multiSelect";

export interface ElicitationOptionItem {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface ElicitationJsonSchemaProperty {
  readonly type?: string | readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean)[];
  readonly enumNames?: readonly string[];
  readonly oneOf?: readonly { readonly const: string | number | boolean; readonly title?: string; readonly description?: string }[];
  readonly items?: {
    readonly type?: string;
    readonly enum?: readonly (string | number | boolean)[];
    readonly enumNames?: readonly string[];
    readonly oneOf?: readonly { readonly const: string | number | boolean; readonly title?: string; readonly description?: string }[];
  };
  readonly format?: string;
  readonly default?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly pattern?: string;
}

export interface ElicitationJsonSchema {
  readonly type?: "object";
  readonly title?: string;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, ElicitationJsonSchemaProperty>>;
  readonly required?: readonly string[];
}

export interface ElicitationFieldSpec {
  readonly id: string;
  readonly kind: ElicitationFieldKind;
  readonly question: string;
  readonly description?: string;
  readonly required: boolean;
  readonly options?: readonly ElicitationOptionItem[];
  readonly format?: string;
  readonly hasDefault?: boolean;
  readonly defaultValue?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly pattern?: string;
}

export interface PairedElicitationEntry {
  readonly question: ElicitationFieldSpec;
  readonly otherQuestion: ElicitationFieldSpec | null;
}

export interface ElicitationRequestItem {
  readonly id: string;
  readonly title?: string;
  readonly message?: string;
  readonly serverName?: string;
  readonly requestedSchema?: ElicitationJsonSchema;
  readonly fields?: readonly ElicitationFieldSpec[];
  readonly allowCancel?: boolean;
  readonly allowDeny?: boolean;
  readonly status?: "pending" | "submitting" | "confirming";
}

export interface ElicitationSubmissionPayload {
  readonly requestId: string;
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Readonly<Record<string, unknown>>;
}

export interface ElicitationValidationResult {
  readonly ok: boolean;
  readonly content: Readonly<Record<string, unknown>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly firstErrorFieldId: string | null;
  readonly firstErrorMessage: string;
}

export interface ActiveDockLayerResolution {
  readonly layer: ApprovalDockLayer;
  readonly activeQuestion: QuestionRequestItem | null;
  readonly activeElicitation: ElicitationRequestItem | null;
  readonly activeApproval: ApprovalRequestItem | null;
  readonly backgroundApprovalCount: number;
  readonly totalRequestCount: number;
  /** 提问或 Elicitation 表单覆盖审批层时恒为 true，严格不叠加额外高度 */
  readonly overlaysWithoutExtraHeight: boolean;
}

const AGY_PLACEHOLDER_INTROS = new Set(["the agent has a question.", "the agent has a question", "agent has a question."]);

/** 过滤 Antigravity 通用英文占位导语，避免在卡片顶部占据无效空行。 */
export function sanitizeQuestionIntro(intro: string | null | undefined): string {
  const trimmed = typeof intro === "string" ? intro.trim() : "";
  if (!trimmed) return "";
  if (AGY_PLACEHOLDER_INTROS.has(trimmed.toLowerCase())) return "";
  if (/^The agent has (?:a|\d+) questions?\.?$|^The agent has questions\.?$/i.test(trimmed)) return "";
  return trimmed;
}

/**
 * 解析审批队列、提问队列与 MCP Elicitation 表单的当前顶层显示层：
 * 当同时存在待审批与待提问/Elicitation 时，问答/表单覆盖展示在审批之上且严格不叠加额外高度。
 */
export function resolveActiveDockLayer(
  approvals: readonly ApprovalRequestItem[],
  questions: readonly QuestionRequestItem[],
  selectedQuestionId?: string | null,
  selectedApprovalId?: string | null,
  elicitations: readonly ElicitationRequestItem[] = [],
  selectedElicitationId?: string | null,
): ActiveDockLayerResolution {
  const hasQuestions = questions.length > 0;
  const hasElicitations = elicitations.length > 0;
  const hasApprovals = approvals.length > 0;
  const totalRequestCount = approvals.length + questions.length + elicitations.length;

  if (hasQuestions) {
    const activeQuestion = (selectedQuestionId ? questions.find(q => q.id === selectedQuestionId) : undefined) ?? questions[0] ?? null;
    return {
      layer: "question",
      activeQuestion,
      activeElicitation: null,
      activeApproval: null,
      backgroundApprovalCount: approvals.length,
      totalRequestCount,
      overlaysWithoutExtraHeight: true,
    };
  }

  if (hasElicitations) {
    const activeElicitation = (selectedElicitationId ? elicitations.find(e => e.id === selectedElicitationId) : undefined) ?? elicitations[0] ?? null;
    return {
      layer: "elicitation",
      activeQuestion: null,
      activeElicitation,
      activeApproval: null,
      backgroundApprovalCount: approvals.length,
      totalRequestCount,
      overlaysWithoutExtraHeight: true,
    };
  }

  if (hasApprovals) {
    const activeApproval = (selectedApprovalId ? approvals.find(a => a.id === selectedApprovalId) : undefined) ?? approvals[0] ?? null;
    return {
      layer: "approval",
      activeQuestion: null,
      activeElicitation: null,
      activeApproval,
      backgroundApprovalCount: Math.max(0, approvals.length - 1),
      totalRequestCount,
      overlaysWithoutExtraHeight: false,
    };
  }

  return {
    layer: "none",
    activeQuestion: null,
    activeElicitation: null,
    activeApproval: null,
    backgroundApprovalCount: 0,
    totalRequestCount: 0,
    overlaysWithoutExtraHeight: false,
  };
}

/** 审批/提问三态停靠状态转移（card / composer-focus / manual-collapse）。 */
export function transitionApprovalDockMode(currentMode: ApprovalDockMode, event: ApprovalDockEvent): ApprovalDockMode {
  switch (event) {
    case "composer-focus":
      return currentMode === "manual-collapse" ? "manual-collapse" : "composer-focus";
    case "composer-blur-outside":
    case "escape":
    case "composer-submitted":
      return currentMode === "composer-focus" ? "card" : currentMode;
    case "manual-collapse":
      return "manual-collapse";
    case "expand":
      return "card";
  }
}

export function resolveApprovalDockCollapsedHeightPx(mode: ApprovalDockMode): number | null {
  return mode === "card" ? null : APPROVAL_DOCK_COLLAPSED_HEIGHT_PX;
}

export function isApprovalDockComposerCompact(mode: ApprovalDockMode, hasActiveDock: boolean): boolean {
  return hasActiveDock && mode === "card";
}

export interface QuestionStepState {
  readonly currentIndex: number;
  readonly totalQuestions: number;
  readonly answers: Readonly<Record<string, readonly string[]>>;
  readonly customInputs: Readonly<Record<string, string>>;
  readonly autoAdvanceStartedAtMs: number | null;
  readonly autoAdvanceCancelled: boolean;
}

export interface QuestionAutoAdvanceProgress {
  readonly active: boolean;
  readonly remainingMs: number;
  readonly remainingSeconds: number;
  readonly progressRatio: number;
  readonly shouldAdvance: boolean;
  readonly nextIndex: number;
}

export function createQuestionStepState(totalQuestions: number): QuestionStepState {
  return {
    currentIndex: 0,
    totalQuestions: Math.max(0, Math.floor(totalQuestions)),
    answers: {},
    customInputs: {},
    autoAdvanceStartedAtMs: null,
    autoAdvanceCancelled: false,
  };
}

export function isQuestionAnswered(
  field: QuestionFieldItem,
  answers: Readonly<Record<string, readonly string[]>>,
  customInputs: Readonly<Record<string, string>>,
): boolean {
  const selected = answers[field.id];
  if (Array.isArray(selected) && selected.length > 0) return true;
  const custom = customInputs[field.id];
  return typeof custom === "string" && custom.trim().length > 0;
}

export function findFirstUnansweredRequiredIndex(
  questions: readonly QuestionFieldItem[],
  answers: Readonly<Record<string, readonly string[]>>,
  customInputs: Readonly<Record<string, string>>,
): number {
  for (let i = 0; i < questions.length; i += 1) {
    const field = questions[i];
    if (!field || field.required === false) continue;
    if (!isQuestionAnswered(field, answers, customInputs)) return i;
  }
  return -1;
}

export function canStartQuestionAutoAdvance(state: QuestionStepState, hasSelectionInCurrentQuestion: boolean): boolean {
  if (!hasSelectionInCurrentQuestion || state.totalQuestions <= 1) return false;
  return state.currentIndex >= 0 && state.currentIndex < state.totalQuestions - 1;
}

export function computeQuestionAutoAdvanceProgress(
  state: QuestionStepState,
  nowMs: number,
  durationMs = QUESTION_AUTO_ADVANCE_MS,
): QuestionAutoAdvanceProgress {
  const safeDuration = durationMs > 0 ? durationMs : QUESTION_AUTO_ADVANCE_MS;
  const canAdvance = state.currentIndex >= 0 && state.currentIndex < state.totalQuestions - 1;
  if (!canAdvance || state.autoAdvanceCancelled || state.autoAdvanceStartedAtMs === null) {
    return { active: false, remainingMs: 0, remainingSeconds: 0, progressRatio: 0, shouldAdvance: false, nextIndex: state.currentIndex };
  }
  const elapsed = Math.max(0, nowMs - state.autoAdvanceStartedAtMs);
  const remainingMs = Math.max(0, safeDuration - elapsed);
  const shouldAdvance = remainingMs === 0;
  return {
    active: !shouldAdvance,
    remainingMs,
    remainingSeconds: shouldAdvance ? 0 : Math.max(1, Math.ceil(remainingMs / 1000)),
    progressRatio: Math.min(1, Math.max(0, remainingMs / safeDuration)),
    shouldAdvance,
    nextIndex: shouldAdvance ? state.currentIndex + 1 : state.currentIndex,
  };
}

export function stepQuestionIndex(state: QuestionStepState, nextIndex: number): QuestionStepState {
  if (state.totalQuestions <= 0) return state;
  const clamped = Math.min(state.totalQuestions - 1, Math.max(0, Math.floor(nextIndex)));
  return { ...state, currentIndex: clamped, autoAdvanceStartedAtMs: null, autoAdvanceCancelled: false };
}

export function cancelQuestionAutoAdvance(state: QuestionStepState): QuestionStepState {
  return { ...state, autoAdvanceStartedAtMs: null, autoAdvanceCancelled: true };
}

/* ---------- 3. MCP Elicitation JSON Schema 解析与校验引擎 ---------- */

function resolvePrimarySchemaType(rawType: string | readonly string[] | undefined): string {
  if (typeof rawType === "string") return rawType;
  if (Array.isArray(rawType)) {
    const nonNull = rawType.find(t => typeof t === "string" && t !== "null");
    if (nonNull) return nonNull;
  }
  return "string";
}

function extractEnumOptions(source: Pick<ElicitationJsonSchemaProperty, "enum" | "enumNames" | "oneOf"> | undefined): ElicitationOptionItem[] {
  if (!source) return [];
  if (Array.isArray(source.oneOf) && source.oneOf.length > 0) {
    return source.oneOf.map(entry => ({
      value: String(entry.const),
      label: entry.title ? String(entry.title) : String(entry.const),
      ...(entry.description ? { description: String(entry.description) } : {}),
    }));
  }
  if (Array.isArray(source.enum) && source.enum.length > 0) {
    return source.enum.map((val, idx) => ({
      value: String(val),
      label: typeof source.enumNames?.[idx] === "string" && source.enumNames[idx] ? source.enumNames[idx] : String(val),
    }));
  }
  return [];
}

/** 将 MCP Elicitation JSON Schema 解析为统一字段定义列表（兼容 string/number/integer/boolean/enum/array/format/required/default）。 */
export function parseElicitationSchemaFields(schema: ElicitationJsonSchema | null | undefined): ElicitationFieldSpec[] {
  if (!schema || typeof schema !== "object" || !schema.properties || typeof schema.properties !== "object") {
    return [];
  }
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : []);
  const fields: ElicitationFieldSpec[] = [];

  for (const [id, prop] of Object.entries(schema.properties)) {
    if (!prop || typeof prop !== "object") continue;
    const primaryType = resolvePrimarySchemaType(prop.type);
    const hasDefault = Object.hasOwn(prop, "default");
    const required = requiredSet.has(id);
    const question = (typeof prop.title === "string" && prop.title.trim()) || id;
    const description = typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;

    if (primaryType === "boolean") {
      fields.push({
        id,
        kind: "boolean",
        question,
        description,
        required,
        options: [
          { value: "true", label: "是" },
          { value: "false", label: "否" },
        ],
        hasDefault,
        defaultValue: prop.default,
      });
      continue;
    }

    if (primaryType === "array") {
      const options = extractEnumOptions(prop.items);
      fields.push({
        id,
        kind: "multiSelect",
        question,
        description,
        required,
        options,
        hasDefault,
        defaultValue: prop.default,
        minItems: typeof prop.minItems === "number" && Number.isInteger(prop.minItems) ? prop.minItems : undefined,
        maxItems: typeof prop.maxItems === "number" && Number.isInteger(prop.maxItems) ? prop.maxItems : undefined,
      });
      continue;
    }

    if (primaryType === "integer" || primaryType === "number") {
      fields.push({
        id,
        kind: primaryType,
        question,
        description,
        required,
        hasDefault,
        defaultValue: prop.default,
        minimum: typeof prop.minimum === "number" && Number.isFinite(prop.minimum) ? prop.minimum : undefined,
        maximum: typeof prop.maximum === "number" && Number.isFinite(prop.maximum) ? prop.maximum : undefined,
      });
      continue;
    }

    const enumOptions = extractEnumOptions(prop);
    fields.push({
      id,
      kind: enumOptions.length > 0 ? "singleSelect" : "string",
      question,
      description,
      required,
      ...(enumOptions.length > 0 ? { options: enumOptions } : {}),
      format: typeof prop.format === "string" && prop.format.trim() ? prop.format.trim() : undefined,
      hasDefault,
      defaultValue: prop.default,
      minLength: typeof prop.minLength === "number" && Number.isInteger(prop.minLength) ? prop.minLength : undefined,
      maxLength: typeof prop.maxLength === "number" && Number.isInteger(prop.maxLength) ? prop.maxLength : undefined,
      pattern: typeof prop.pattern === "string" && prop.pattern ? prop.pattern : undefined,
    });
  }

  return fields;
}

/** 解析 Elicitation 请求对应的字段定义（优先显式 fields，否则从 requestedSchema 解析）。 */
export function resolveElicitationFields(request: ElicitationRequestItem): ElicitationFieldSpec[] {
  if (Array.isArray(request.fields) && request.fields.length > 0) {
    return [...request.fields];
  }
  return parseElicitationSchemaFields(request.requestedSchema);
}

/** 识别 AGY 紧邻非必填 `*_other`（标题为 Other）字段，合并到所属选择题下方作为折叠自由回答框。 */
export function pairElicitationFields(fields: readonly ElicitationFieldSpec[]): PairedElicitationEntry[] {
  const entries: PairedElicitationEntry[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const question = fields[i];
    if (!question) continue;
    const next = fields[i + 1];
    const pairedOther =
      next &&
      (question.kind === "singleSelect" || question.kind === "multiSelect") &&
      next.kind === "string" &&
      !next.required &&
      next.id === `${question.id}_other` &&
      /^other$/i.test(next.question.trim());
    if (pairedOther) {
      entries.push({ question, otherQuestion: next });
      i += 1;
    } else {
      entries.push({ question, otherQuestion: null });
    }
  }
  return entries;
}

/** 构造初始草稿 Map：仅采纳显式默认值（false / 0 / "" / [] 均有效），绝不自动选中首项。 */
export function buildInitialElicitationDraft(fields: readonly ElicitationFieldSpec[]): Map<string, unknown> {
  const draft = new Map<string, unknown>();
  for (const field of fields) {
    if (field.hasDefault) {
      draft.set(field.id, Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue);
    }
  }
  return draft;
}

function validateStringFormat(value: string, format: string | undefined): string | null {
  if (!format || !value) return null;
  const lower = format.toLowerCase();
  if (lower === "email") {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value) ? null : "请输入有效的邮箱地址";
  }
  if (lower === "uri" || lower === "url") {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? null : "请输入以 http:// 或 https:// 开头的链接";
    } catch {
      return "请输入有效的链接地址";
    }
  }
  if (lower === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "请输入 YYYY-MM-DD 格式日期";
    const parsed = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(parsed) ? null : "日期无效";
  }
  if (lower === "date-time") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? null : "请输入有效的 ISO 日期时间";
  }
  return null;
}

/**
 * 校验并序列化 MCP Elicitation 表单草稿（对齐 elicitation-form.js::elicitationContent）：
 * - 严格按 JSON Schema 校验必填、数字/整数、范围、字符长度（按 Unicode 码点计数）、枚举、多选上下限、format 与 pattern；
 * - 使用 Object.fromEntries 生成纯键值字典，避免 __proto__ 污染。
 */
export function validateElicitationDraft(
  fields: readonly ElicitationFieldSpec[],
  draft: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>,
): ElicitationValidationResult {
  const entries: Array<[string, unknown]> = [];
  const errors: Record<string, string> = {};
  let firstErrorFieldId: string | null = null;
  let firstErrorMessage = "";

  const recordError = (fieldId: string, msg: string) => {
    if (!errors[fieldId]) errors[fieldId] = msg;
    if (!firstErrorFieldId) {
      firstErrorFieldId = fieldId;
      firstErrorMessage = msg;
    }
  };

  const readDraft = (id: string): unknown => (draft instanceof Map ? draft.get(id) : (draft as Readonly<Record<string, unknown>>)[id]);

  for (const field of fields) {
    let value = readDraft(field.id);
    const isEmpty =
      value === undefined ||
      value === null ||
      (typeof value === "string" && !value.trim() && (field.kind === "number" || field.kind === "integer" || (field.kind === "string" && !field.required))) ||
      (typeof value === "string" && value.length === 0 && field.kind === "singleSelect") ||
      (Array.isArray(value) && value.length === 0 && !field.required);

    if (isEmpty) {
      if (field.required) recordError(field.id, `请回答：${field.question}`);
      continue;
    }

    const optionValues = (field.options ?? []).map(o => o.value);
    if (field.kind === "multiSelect") {
      if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(item => !optionValues.includes(String(item)))) {
        recordError(field.id, `请检查「${field.question}」的选项`);
        continue;
      }
      if ((field.minItems !== undefined && value.length < field.minItems) || (field.maxItems !== undefined && value.length > field.maxItems)) {
        recordError(field.id, `「${field.question}」选择数量超出限制`);
        continue;
      }
      value = [...value];
    } else if (field.kind === "boolean") {
      if (typeof value !== "boolean") {
        recordError(field.id, `请选择「${field.question}」的布尔值`);
        continue;
      }
    } else if (field.kind === "integer" || field.kind === "number") {
      if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))) {
        recordError(field.id, `「${field.question}」须为有效${field.kind === "integer" ? "整数" : "数字"}`);
        continue;
      }
      const parsedNum = Number(value);
      if (
        !Number.isFinite(parsedNum) ||
        (field.kind === "integer" && !Number.isSafeInteger(parsedNum)) ||
        (field.minimum !== undefined && parsedNum < field.minimum) ||
        (field.maximum !== undefined && parsedNum > field.maximum)
      ) {
        recordError(field.id, `「${field.question}」数值不符合要求`);
        continue;
      }
      value = parsedNum;
    } else if (field.kind === "string" || field.kind === "singleSelect") {
      if (typeof value !== "string") {
        recordError(field.id, `请检查「${field.question}」的回答`);
        continue;
      }
      if (field.required && !value.trim()) {
        recordError(field.id, `请回答：${field.question}`);
        continue;
      }
      if (field.kind === "singleSelect" && !optionValues.includes(value)) {
        recordError(field.id, `「${field.question}」选项不在允许范围内`);
        continue;
      }
      const codePointLen = Array.from(value).length;
      if ((field.minLength !== undefined && codePointLen < field.minLength) || (field.maxLength !== undefined && codePointLen > field.maxLength)) {
        recordError(field.id, `「${field.question}」文本长度超出限制`);
        continue;
      }
      const formatError = validateStringFormat(value, field.format);
      if (formatError) {
        recordError(field.id, formatError);
        continue;
      }
      if (field.pattern) {
        try {
          if (!new RegExp(field.pattern, "u").test(value)) {
            recordError(field.id, `「${field.question}」格式不符合要求`);
            continue;
          }
        } catch {
          // 忽略无效外部正则，不阻塞合法提交
        }
      }
    }

    entries.push([field.id, value]);
  }

  return {
    ok: firstErrorFieldId === null,
    content: Object.fromEntries(entries),
    errors,
    firstErrorFieldId,
    firstErrorMessage,
  };
}
