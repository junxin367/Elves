import type { ApprovalRequestItem } from "./approvalElicitationModel";

export interface ApprovalAlwaysAllowAction {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly optionId?: string;
}

export interface ApprovalDecisionPlan {
  readonly allowOnce: boolean;
  readonly allowOnceOptionId?: string;
  readonly allowDeny: boolean;
  readonly denyOptionId?: string;
  readonly allowCancel: boolean;
  readonly alwaysItems: readonly ApprovalAlwaysAllowAction[];
}

function truncateApprovalScopeLabel(text: string, max = 36): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

function isGenericAlwaysAllowName(name: string): boolean {
  return /^(?:always\s+allow|allow\s+always|allow\s+for\s+(?:this\s+)?session|本会话允许)$/i.test(name);
}

/**
 * 按 v0.1.3 基线 approvals.js:438-515 解析审批决定约束与原生 nativeOptions：
 * - 严格尊重 availableDecisions，不展示协议禁止的决定按钮（防止提交触发 HTTP 400）；
 * - allow_once / reject_once / allow_always 按精确 kind 优先匹配并透传 optionId，避免永久拒绝/永久允许串档。
 */
export function resolveApprovalDecisionPlan(approval: ApprovalRequestItem): ApprovalDecisionPlan {
  const allowedSet = Array.isArray(approval.availableDecisions) ? new Set(approval.availableDecisions) : null;
  const allowOnce = !allowedSet || allowedSet.has("accept");
  const allowAlways = approval.allowAlways !== false && (!allowedSet || allowedSet.has("acceptForSession"));
  const allowDeny = !allowedSet || allowedSet.has("decline");
  const allowCancel = !allowedSet || allowedSet.has("cancel");

  const nativeOptions = approval.nativeOptions ?? [];
  const allowOnceNative =
    nativeOptions.find(opt => opt.kind === "allow_once") ?? nativeOptions.find(opt => opt.decision === "accept" && opt.kind !== "allow_always") ?? null;
  const denyNative =
    nativeOptions.find(opt => opt.kind === "reject_once") ??
    nativeOptions.find(opt => opt.decision === "decline" && opt.kind !== "reject_always") ??
    nativeOptions.find(opt => opt.decision === "decline") ??
    null;
  const allowAlwaysOptions = nativeOptions.filter(opt => opt.kind === "allow_always");

  const alwaysItems: ApprovalAlwaysAllowAction[] = [];
  if (allowAlways) {
    if (allowAlwaysOptions.length > 0) {
      for (const opt of allowAlwaysOptions) {
        const scopeName = (opt.name ?? "").trim();
        const showScope = Boolean(scopeName && (allowAlwaysOptions.length > 1 || !isGenericAlwaysAllowName(scopeName)));
        alwaysItems.push({
          id: `allow-always-${opt.optionId}`,
          label: showScope ? `本会话允许 · ${truncateApprovalScopeLabel(scopeName)}` : "始终允许（本会话）",
          description: scopeName || "本次会话内同类操作自动通过",
          optionId: opt.optionId,
        });
      }
    } else {
      alwaysItems.push({
        id: "allow-always",
        label: "始终允许（本会话）",
        description: "本次会话内同类操作自动通过",
      });
    }
  }

  return {
    allowOnce,
    allowOnceOptionId: allowOnceNative?.optionId,
    allowDeny,
    denyOptionId: denyNative?.optionId,
    allowCancel,
    alwaysItems,
  };
}
