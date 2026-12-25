// 审批与提问逻辑对齐纯辅助（零 DOM/React 依赖，按 6072e9be6 恢复）：
// 覆盖 pointer 横滑判定、自动跳题取消守卫、Claude nativeDialog 标题/选项/回退说明、二次确认文案、身份分类与裸 JSON 校验。

import { formatReasoningEffortLabel } from "./conversationModel";

export type ApprovalItemKind = "command" | "file" | "network" | "mcp" | "plan" | "permission" | "native_dialog" | "unknown";

export const QUESTION_SWIPE_MIN_DX_PX = 56;
export const QUESTION_SWIPE_HORIZONTAL_RATIO = 1.6;
export const QUESTION_SWIPE_CLICK_SUPPRESS_MS = 260;

// 按 6072e9be6 恢复（LP-0455/LP-0456/LP-0457）：旧位置 assets/harness/features/approvals.js:327-470
export interface ApprovalNativeDialogOption {
  readonly index: number;
  readonly label: string;
  readonly action: string;
}

export interface ApprovalNativeDialogInfo {
  readonly kind: "model" | "effort" | "plan" | "rewind" | "unknown";
  readonly state: "waiting" | "submitted";
  readonly target?: string;
  readonly description?: string;
  readonly step?: string;
  readonly remoteSupported: boolean;
  readonly options?: readonly ApprovalNativeDialogOption[];
}

export interface ApprovalMcpToolPresentation {
  readonly unsupported: boolean;
  readonly persist: readonly ("session" | "always")[];
}

export interface PointerSwipeStart {
  readonly x: number;
  readonly y: number;
  readonly pointerId: number | null;
  readonly pointerType?: string;
}

export interface PointerSwipeEnd {
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerId?: number | null;
  readonly pointerType?: string;
}

export interface ApprovalConfirmCopy {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
}

// 按 6072e9be6 恢复（LP-0445）：旧位置 assets/harness/features/approval-deck-render.js:209-237
export function evaluatePointerSwipe(start: PointerSwipeStart, end: PointerSwipeEnd, currentIndex: number, totalQuestions: number): number | null {
  if (totalQuestions <= 1) return null;
  if (start.pointerType === "mouse" || end.pointerType === "mouse") return null;
  if (start.pointerId !== null && (end.pointerId ?? null) !== start.pointerId) return null;
  const dx = (Number(end.clientX) || 0) - start.x;
  const dy = (Number(end.clientY) || 0) - start.y;
  if (Math.abs(dx) < QUESTION_SWIPE_MIN_DX_PX || Math.abs(dx) < Math.abs(dy) * QUESTION_SWIPE_HORIZONTAL_RATIO) return null;
  const nextStep = dx < 0 ? Math.min(totalQuestions - 1, currentIndex + 1) : Math.max(0, currentIndex - 1);
  return nextStep === currentIndex ? null : nextStep;
}

// 按 6072e9be6 恢复（LP-0445）：旧位置 assets/harness/features/approval-deck-render.js:624-648
export function shouldCancelQuestionAutoAdvance(env: {
  readonly hasActiveModal: boolean;
  readonly documentHidden: boolean;
  readonly ancestorHiddenOrInert: boolean;
}): boolean {
  return env.hasActiveModal || env.documentHidden || env.ancestorHiddenOrInert;
}

// 按 6072e9be6 恢复（LP-0456）：旧位置 assets/harness/features/claude-notices.js:22-30
export function claudePlanOptionLabel(label: string): string {
  const text = String(label || "").trim();
  if (/auto mode/i.test(text)) return "批准并使用自动模式";
  if (/auto-accept edits/i.test(text)) return "批准并自动接受编辑";
  if (/bypass permissions/i.test(text)) return "批准并跳过权限确认";
  if (/manually approve edits/i.test(text)) return "批准，编辑逐项确认";
  return `批准：${text}`;
}

// 用户要求网页能看出原版终端打开了回退菜单（/rewind，2.1.323 实测）：菜单打开期间网页消息只进入原生队列，
// 终端完成或取消回退后才执行；终端确认回退时，这些消息接在回退点之后执行。（LP-0456 按 6072e9be6 恢复）
export function claudeRewindDialogText(dialog: { readonly step?: string; readonly description?: string }): readonly [string, string] {
  const message = String(dialog?.description || "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .slice(0, 200);
  return [
    dialog?.step === "confirm" ? `终端正在确认回退到这条消息之前：${message || "（未读到消息原文）"}` : "终端正在选择要回退到哪条消息之前。",
    "此时发送的消息会先排队，等终端完成或取消回退后再执行；如果终端确认回退，这些消息会接在回退点之后执行。",
  ];
}

// 按 6072e9be6 恢复（LP-0455）：旧位置 assets/harness/features/approvals.js:328-344
export function resolveNativeDialogTitle(dialog: ApprovalNativeDialogInfo): string {
  const kindLabel = dialog.kind === "model" ? "模型" : "思考深度";
  if (dialog.kind === "unknown") return "Claude 正在等待本机确认";
  if (dialog.state === "submitted") return dialog.kind === "rewind" ? "正在关闭终端回退菜单" : "正在确认原生操作结果";
  if (dialog.kind === "plan") return "Claude 已写好计划，等待你确认";
  if (dialog.kind === "rewind") return "原版终端打开了回退菜单（/rewind）";
  return `切换${kindLabel}需要确认`;
}

// 用户要求（UI-004）：思考深度确认卡同步复用共享中文与 Max/Ultra 显示映射，不暴露裸英文 low/xhigh。（LP-0455 按 6072e9be6 恢复）
export function resolveNativeDialogTargetLabel(dialog: ApprovalNativeDialogInfo, formatEffort: (value: string) => string): string | null {
  if (!dialog.target) return null;
  const kindLabel = dialog.kind === "model" ? "模型" : "思考深度";
  const targetText = dialog.kind === "effort" ? formatEffort(dialog.target) : dialog.target;
  return `目标${kindLabel}：${targetText}`;
}

// 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:514-520
export function resolveAcceptForSessionConfirmCopy(scopeHint?: string): ApprovalConfirmCopy {
  const cleanScope = typeof scopeHint === "string" ? scopeHint.trim() : "";
  return {
    title: "本会话允许",
    description: cleanScope ? `原生授权范围：${cleanScope}\n请确认已了解该操作范围。` : "允许此会话后续同类操作，不再逐次询问。请确认已了解该操作范围。",
    confirmLabel: "允许本会话",
  };
}

// 按 6072e9be6 恢复（LP-0457）：旧位置 assets/harness/features/approvals.js:460-462
export function resolveRewindCloseConfirmCopy(): ApprovalConfirmCopy {
  return {
    title: "关闭终端回退菜单",
    description: "将取消原版终端里打开的回退菜单，不会回退任何内容。如果终端那边有人正在操作，会被打断。",
    confirmLabel: "关闭菜单",
  };
}

// 按 6072e9be6 恢复（LP-0452）：旧位置 assets/harness/features/approvals.js:160-164
export function resolveAsyncUnlockConfirmCopy(): ApprovalConfirmCopy {
  return {
    title: "解除问答提交锁定",
    description: "请先检查会话记录确认此问题是否已处理。解除锁定不会自动重发，但重新提交可能导致重复回答；仅在已核对结果后继续。",
    confirmLabel: "已核对，解除锁定",
  };
}

// 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:756-761
export function parseRawElicitationJson(
  rawText: string,
): { readonly ok: true; readonly content: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  try {
    const parsed = JSON.parse(rawText);
    return { ok: true, content: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "请输入有效 JSON" };
  }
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

/** 校验 MCP Elicitation 字符串字段的 JSON Schema format（email/uri/url/date/date-time）。 */
export function validateElicitationStringFormat(value: string, format: string | undefined): string | null {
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

export function stripRedundantQuestionPrefix(raw: string): string {
  return raw.replace(/^(?:待回答|需要你回答|提问)\s*[:：]\s*/u, "").trim() || raw;
}

export function formatEffortValueIfApplicable(paramName: string, rawValue: unknown): string {
  const str = typeof rawValue === "string" ? rawValue : JSON.stringify(rawValue, null, 2);
  // 用户要求（UI-004，approvals.js:346）：思考深度确认卡同步复用共享中文与 Max/Ultra 显示映射，不暴露裸英文 low/xhigh。
  if (/effort|reasoning/i.test(paramName) && typeof rawValue === "string") {
    const mapped = formatReasoningEffortLabel(rawValue);
    if (mapped && mapped !== rawValue) return mapped;
  }
  return str;
}

export function resolveApprovalIdentity(kind: ApprovalItemKind): {
  readonly icon: "terminal" | "file" | "globe" | "puzzle" | "shield";
  readonly label: string;
  readonly ariaLabel: string;
} {
  // OPT-020（2026-12-24 定稿）：三实例操作类型统一归为「终端 / 文件修改 / 互联网访问 / MCP 工具」四类，不拼单实例工具名。
  if (kind === "command") return { icon: "terminal", label: "终端", ariaLabel: "终端命令审批" };
  if (kind === "file") return { icon: "file", label: "文件修改", ariaLabel: "文件修改审批" };
  if (kind === "network") return { icon: "globe", label: "互联网访问", ariaLabel: "互联网访问审批" };
  if (kind === "mcp") return { icon: "puzzle", label: "MCP 工具", ariaLabel: "MCP 工具审批" };
  if (kind === "plan") return { icon: "file", label: "执行计划", ariaLabel: "执行计划审批" };
  if (kind === "native_dialog") return { icon: "shield", label: "原生确认", ariaLabel: "原生确认审批" };
  if (kind === "unknown") return { icon: "shield", label: "等待授权", ariaLabel: "待处理请求" };
  return { icon: "shield", label: "权限", ariaLabel: "权限审批" };
}

/** 兼容读取提问字段文案（优先 prompt，回退后端原始字段 question）。 */
export function resolveQuestionFieldPrompt(field: { readonly prompt?: string; readonly question?: string } | null | undefined): string {
  if (!field) return "";
  const prompt = typeof field.prompt === "string" ? field.prompt.trim() : "";
  if (prompt) return prompt;
  return typeof field.question === "string" ? field.question.trim() : "";
}

/** 按 6072e9be6 恢复（LP-0453）：旧位置 assets/harness/features/approvals.js:201，Codex 异步问答默认标题为「Codex 需要你回答」。 */
export function resolveQuestionCardTitle(request: { readonly title?: string; readonly isAsync?: boolean } | null | undefined): string {
  if (!request) return "";
  const raw = typeof request.title === "string" ? request.title.trim() : "";
  if (raw) return raw;
  return request.isAsync === true ? "Codex 需要你回答" : "";
}
