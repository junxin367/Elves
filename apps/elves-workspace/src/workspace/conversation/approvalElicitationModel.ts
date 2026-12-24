// 审批 / 提问三态停靠与 MCP Elicitation JSON Schema 动态表单校验纯 TS 模型（零 DOM/React 依赖）。
// 对齐 assets/harness/features/elicitation-form.js 与 docs/product-standards/core/product-behavior.md。

import { type ApprovalMcpToolPresentation, type ApprovalNativeDialogInfo, validateElicitationStringFormat } from "./approvalDialogHelpers";
export * from "./approvalDialogHelpers";

/* ---------- 1. 审批 / 提问三态停靠模型（ApprovalDock） ---------- */

// 用户要求（docs/product-standards/core/product-behavior.md 第 124-131 行）：
// - 文档流 .composer-dock-stage 停靠零遮挡，手动折叠或聚焦收窄胶囊条固定高 38px；
// - 移动端（<= 760px）底部触发条与按钮等高 34px；
// - 多问题提问在非末题选中选项后 3 秒（3000ms）自动推进下一题，可随时取消。
export const APPROVAL_DOCK_COLLAPSED_HEIGHT_PX = 38;
export const APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX = 34;
export const APPROVAL_DOCK_MOBILE_BREAKPOINT_PX = 760;
// 用户要求（2026-12-07 / OPT-023）多题问答点击当前题目选项后，从最后一次点击起计时 3 秒自动进入下一题；
// 重复点击或切换/增删多选项会重置计时，取消至未选、滚动选项区、进入自由输入、手动翻题/收起或到达末题时取消计时。（LP-0442 按 6072e9be6 恢复）
export const QUESTION_AUTO_ADVANCE_MS = 3000;
export const QUESTION_SEGMENT_MAX_COUNT = 6;
// 按 6072e9be6 恢复（LP-0108）：旧位置 assets/harness/features/approval-deck.js & protocol/session/session-lifecycle-hooks.ts:417
// 页面挂起、切后台或生命周期显式调用 cancelAllQuestionAutoAdvance() 时通过此事件立即取消全部活跃问答卡的 3 秒自动跳题计时。
export const QUESTION_AUTO_ADVANCE_CANCEL_EVENT = "elves:cancel-question-auto-advance";

export type ApprovalDockMode = "card" | "composer-focus" | "manual-collapse";
export type ApprovalDockEvent = "composer-focus" | "composer-blur-outside" | "escape" | "composer-submitted" | "manual-collapse" | "expand";
export type ApprovalDockLayer = "none" | "question" | "elicitation" | "approval";
export type ApprovalDecision = "allow_once" | "allow_always" | "deny" | "deny_always" | "cancel_turn";

export interface ApprovalToolParameter {
  readonly name: string;
  readonly displayName?: string;
  readonly value: unknown;
}

export interface ApprovalFileChangeItem {
  readonly path: string;
  readonly added?: number;
  readonly deleted?: number;
}

/** OPT-020 三实例统一后端审批选项契约（由后端白名单投影下发，前端只回传 optionId）。 */
export interface ApprovalStructuredOption {
  readonly optionId: string;
  readonly track: "allow" | "deny";
  readonly scope: "once" | "session" | "persist" | "cancel";
  readonly primary?: boolean;
  readonly danger?: boolean;
  readonly label: string;
  /** 可选完整未截断悬停提示（仅超长命令或规则前缀被截断时提供）。 */
  readonly title?: string;
  readonly description?: string;
}

export interface ApprovalNativeOption {
  readonly optionId: string;
  readonly kind?: string;
  readonly decision?: string;
  readonly name?: string;
}

export interface ApprovalRequestItem {
  readonly id: string;
  readonly kind: "command" | "file" | "network" | "mcp" | "plan" | "permission" | "native_dialog" | "unknown";
  readonly method?: string;
  readonly title: string;
  readonly description?: string;
  readonly reason?: string;
  readonly command?: string;
  readonly files?: readonly ApprovalFileChangeItem[];
  readonly cwd?: string;
  readonly planMarkdown?: string;
  readonly nativeDialog?: ApprovalNativeDialogInfo;
  readonly mcpToolApproval?: ApprovalMcpToolPresentation;
  readonly riskLevel?: "normal" | "high";
  /** Claude 高危默认拒绝保护（弱化允许按钮主色，轻边框提示拒绝，不做红横幅）。 */
  readonly defaultToNo?: boolean;
  readonly allowAlways?: boolean;
  readonly availableDecisions?: readonly string[];
  readonly nativeOptions?: readonly ApprovalNativeOption[];
  readonly approvalOptions?: readonly ApprovalStructuredOption[];
  readonly parameters?: readonly ApprovalToolParameter[];
  readonly status?: "pending" | "submitting" | "confirming";
  /** 请求入队顺序索引（对齐 6072e9be6:approval-deck.js，严禁按类型强行覆写到达顺序） */
  readonly arrivalIndex?: number;
  readonly createdAtMs?: number;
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
  /** 标准字段 prompt；同时兼容后端原始协议字段 question，避免未映射时显示空白 */
  readonly prompt?: string;
  readonly question?: string;
  readonly required?: boolean;
  readonly multiSelect?: boolean;
  readonly allowCustomInput?: boolean;
  /** 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:646，区分 Antigravity optionsOnly 边界提示 */
  readonly optionsOnly?: boolean;
  readonly isSecret?: boolean;
  readonly options?: readonly QuestionOptionItem[];
}

export interface QuestionRequestItem {
  readonly id: string;
  readonly title?: string;
  readonly intro?: string;
  readonly questions: readonly QuestionFieldItem[];
  /** 是否为 Codex 异步提问（remote/requestUserInputAsync）：对齐旧版默认预选首项且不展示 header 徽章 */
  readonly isAsync?: boolean;
  /** 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:567,661，全题 optionsOnly 时左侧按钮文案为「取消」 */
  readonly allOptionsOnly?: boolean;
  /** 按 6072e9be6 恢复（LP-0452）：旧位置 assets/harness/features/approvals.js:52,132-191，异步问答提交态（pending/unknown） */
  readonly submissionState?: "pending" | "unknown";
  /** 按 6072e9be6 恢复（LP-0452）：旧位置 assets/harness/features/approvals.js:134,190，异步问答本地回执是否为跳过 */
  readonly receiptSkip?: boolean;
  /** 按 6072e9be6 恢复（LP-0452）：旧位置 assets/harness/features/approvals.js:135，存在本地回执时展示「查回执 / 已人工确认」 */
  readonly hasLocalReceipt?: boolean;
  /** 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:381,776-780，Claude 原生提问已提交确认中 */
  readonly nativeQuestionSubmitted?: boolean;
  readonly allowSkip?: boolean;
  readonly allowCancel?: boolean;
  readonly allowDeny?: boolean;
  readonly status?: "pending" | "submitting" | "confirming";
  readonly arrivalIndex?: number;
  readonly createdAtMs?: number;
}

/** 兼容读取提问字段文案（优先 prompt，回退后端原始字段 question）。 */
export function resolveQuestionFieldPrompt(field: QuestionFieldItem | null | undefined): string {
  if (!field) return "";
  const prompt = typeof field.prompt === "string" ? field.prompt.trim() : "";
  if (prompt) return prompt;
  return typeof field.question === "string" ? field.question.trim() : "";
}

/** 按 6072e9be6 恢复（LP-0453）：旧位置 assets/harness/features/approvals.js:201，Codex 异步问答默认标题为「Codex 需要你回答」。 */
export function resolveQuestionCardTitle(request: QuestionRequestItem | null | undefined): string {
  if (!request) return "";
  const raw = typeof request.title === "string" ? request.title.trim() : "";
  if (raw) return raw;
  return request.isAsync === true ? "Codex 需要你回答" : "";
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
  /** 上游协议方法名（默认 mcpServer/elicitation/request；AGY nativeForm 保留 item/tool/requestUserInput） */
  readonly method?: string;
  readonly mode?: string;
  /** 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:741-770，无 requestedSchema 的 form/openai/form 走原始 JSON 回答模式 */
  readonly rawJsonMode?: boolean;
  readonly title?: string;
  readonly message?: string;
  readonly serverName?: string;
  readonly requestedSchema?: ElicitationJsonSchema;
  readonly fields?: readonly ElicitationFieldSpec[];
  readonly allowCancel?: boolean;
  readonly allowDeny?: boolean;
  readonly status?: "pending" | "submitting" | "confirming";
  readonly arrivalIndex?: number;
  readonly createdAtMs?: number;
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

export type DockDeckEntry =
  | { readonly kind: "question"; readonly id: string; readonly label: string; readonly item: QuestionRequestItem }
  | { readonly kind: "elicitation"; readonly id: string; readonly label: string; readonly item: ElicitationRequestItem }
  | { readonly kind: "approval"; readonly id: string; readonly label: string; readonly item: ApprovalRequestItem };

export interface ResolveActiveDockOptions {
  readonly selectedRequestId?: string | null;
  /** 上游原始请求到达顺序 ID 列表（对齐 6072e9be6:features/approval-deck.js，严禁按类型强行覆写队列顺序） */
  readonly requestOrder?: readonly string[];
}

export interface ActiveDockLayerResolution {
  readonly layer: ApprovalDockLayer;
  readonly activeQuestion: QuestionRequestItem | null;
  readonly activeElicitation: ElicitationRequestItem | null;
  readonly activeApproval: ApprovalRequestItem | null;
  readonly backgroundApprovalCount: number;
  readonly totalRequestCount: number;
  /** 严格按队列到达顺序排列的统一多请求 Deck（供 1/N 翻页控制使用） */
  readonly deck: readonly DockDeckEntry[];
  readonly activeIndex: number;
  readonly activeRequestId: string | null;
  /** 提问或 Elicitation 表单覆盖审批层时恒为 true，严格不叠加额外高度 */
  readonly overlaysWithoutExtraHeight: boolean;
}

/**
 * 构建统一 1/N 多请求 Deck 序列（对齐 6072e9be6:features/approval-deck.js）：
 * - 当上游提供 requestOrder 或请求携带 arrivalIndex / createdAtMs 时，严格按到达顺序排列，绝不按类型强行覆写顺序；
 * - 未提供显式顺序元数据且按类型分数组传入时，保持问答 -> 表单 -> 审批的确定性次序并全部纳入统一 Deck 支持 1/N 切换。
 */
export function buildOrderedDockDeck(
  approvals: readonly ApprovalRequestItem[],
  questions: readonly QuestionRequestItem[],
  elicitations: readonly ElicitationRequestItem[] = [],
  requestOrder?: readonly string[],
): readonly DockDeckEntry[] {
  const orderMap = new Map<string, number>();
  requestOrder?.forEach((id, idx) => {
    if (id && !orderMap.has(id)) orderMap.set(id, idx);
  });

  const ranked: Array<{ readonly entry: DockDeckEntry; readonly explicitRank: number | null; readonly fallbackRank: number }> = [];
  const push = (entry: DockDeckEntry, arrivalIndex?: number, createdAtMs?: number) => {
    const orderIdx = orderMap.get(entry.id);
    const explicitRank =
      orderIdx !== undefined
        ? orderIdx
        : typeof arrivalIndex === "number" && Number.isFinite(arrivalIndex)
          ? arrivalIndex
          : typeof createdAtMs === "number" && Number.isFinite(createdAtMs)
            ? createdAtMs
            : null;
    ranked.push({ entry, explicitRank, fallbackRank: ranked.length });
  };

  for (const q of questions)
    push({ kind: "question", id: q.id, label: resolveQuestionFieldPrompt(q.questions[0]) || q.title || "待回答", item: q }, q.arrivalIndex, q.createdAtMs);
  for (const e of elicitations) push({ kind: "elicitation", id: e.id, label: e.title || e.serverName || "待填写", item: e }, e.arrivalIndex, e.createdAtMs);
  for (const a of approvals) push({ kind: "approval", id: a.id, label: a.title || "待审批", item: a }, a.arrivalIndex, a.createdAtMs);

  if (ranked.some(item => item.explicitRank !== null)) {
    ranked.sort((l, r) => {
      if ((l.explicitRank !== null) !== (r.explicitRank !== null)) return l.explicitRank !== null ? -1 : 1;
      if (l.explicitRank !== null && r.explicitRank !== null && l.explicitRank !== r.explicitRank) return l.explicitRank - r.explicitRank;
      return l.fallbackRank - r.fallbackRank;
    });
  }
  return ranked.map(item => item.entry);
}

/**
 * 解析审批、提问与 MCP Elicitation 的当前顶层显示项：
 * - 对齐 6072e9be6:approval-deck.js，严格遵循统一多请求队列到达顺序（1/N Deck），不因类型强行覆盖已到达或用户选中的请求；
 * - 问答/表单呈现时与审批共享同一停靠槽位，不叠加额外高度。
 */
export function resolveActiveDockLayer(
  approvals: readonly ApprovalRequestItem[],
  questions: readonly QuestionRequestItem[],
  selectedQuestionId?: string | null,
  selectedApprovalId?: string | null,
  elicitations: readonly ElicitationRequestItem[] = [],
  selectedElicitationId?: string | null,
  options: ResolveActiveDockOptions = {},
): ActiveDockLayerResolution {
  const deck = buildOrderedDockDeck(approvals, questions, elicitations, options.requestOrder);
  if (deck.length === 0) {
    return {
      layer: "none",
      activeQuestion: null,
      activeElicitation: null,
      activeApproval: null,
      backgroundApprovalCount: 0,
      totalRequestCount: 0,
      deck,
      activeIndex: -1,
      activeRequestId: null,
      overlaysWithoutExtraHeight: false,
    };
  }

  let activeIndex = options.selectedRequestId ? deck.findIndex(e => e.id === options.selectedRequestId) : -1;
  if (activeIndex < 0 && selectedQuestionId) activeIndex = deck.findIndex(e => e.kind === "question" && e.id === selectedQuestionId);
  if (activeIndex < 0 && selectedElicitationId) activeIndex = deck.findIndex(e => e.kind === "elicitation" && e.id === selectedElicitationId);
  if (activeIndex < 0 && selectedApprovalId) activeIndex = deck.findIndex(e => e.kind === "approval" && e.id === selectedApprovalId);
  if (activeIndex < 0) activeIndex = 0;

  const activeEntry = deck[activeIndex]!;
  return {
    layer: activeEntry.kind,
    activeQuestion: activeEntry.kind === "question" ? activeEntry.item : null,
    activeElicitation: activeEntry.kind === "elicitation" ? activeEntry.item : null,
    activeApproval: activeEntry.kind === "approval" ? activeEntry.item : null,
    backgroundApprovalCount: activeEntry.kind === "approval" ? Math.max(0, approvals.length - 1) : approvals.length,
    totalRequestCount: deck.length,
    deck,
    activeIndex,
    activeRequestId: activeEntry.id,
    overlaysWithoutExtraHeight: activeEntry.kind !== "approval",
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

  // 按 6072e9be6 恢复（LP-0098）：旧位置 assets/harness/features/elicitation-form.js:473-520 & 09-claude-codex-history-models.case.mjs:4610-4658
  // 普通对象草稿须经 Object.hasOwn 读取以防 __proto__ 误读原型；允许 schema 显式声明的空字符串选项与无 minLength 必填空文本。
  const readDraft = (id: string): unknown =>
    draft instanceof Map ? draft.get(id) : Object.hasOwn(draft, id) ? (draft as Readonly<Record<string, unknown>>)[id] : undefined;

  for (const field of fields) {
    let value = readDraft(field.id);
    const isEmpty =
      value === undefined ||
      value === null ||
      (typeof value === "string" && !value.trim() && (field.kind === "number" || field.kind === "integer" || (field.kind === "string" && !field.required))) ||
      (Array.isArray(value) && value.length === 0 && !field.required);

    if (isEmpty) {
      if (field.required) recordError(field.id, `请回答：${field.question}`);
      continue;
    }

    const optionValues = (field.options ?? []).map(o => o.value);
    if (field.kind === "multiSelect") {
      if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(item => typeof item !== "string" || !optionValues.includes(item))) {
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
      if (field.kind === "singleSelect" && !optionValues.includes(value)) {
        recordError(field.id, `「${field.question}」选项不在允许范围内`);
        continue;
      }
      const codePointLen = Array.from(value).length;
      if ((field.minLength !== undefined && codePointLen < field.minLength) || (field.maxLength !== undefined && codePointLen > field.maxLength)) {
        recordError(field.id, `「${field.question}」文本长度超出限制`);
        continue;
      }
      const formatError = validateElicitationStringFormat(value, field.format);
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
