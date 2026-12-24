import type { ApprovalDecision, ApprovalRequestItem, ApprovalStructuredOption } from "./approvalElicitationModel";

/** OPT-020 双轨语义拆分单条操作项（用于 PC 左侧「拒绝 ▾」/ 右侧「允许 ▾」及手机端分组操作表）。 */
export interface ApprovalTrackOption {
  readonly id: string;
  readonly decision: ApprovalDecision;
  readonly track: "allow" | "deny";
  readonly scope: "once" | "session" | "persist" | "cancel";
  readonly label: string;
  readonly title?: string;
  readonly description?: string;
  readonly optionId?: string;
  readonly danger?: boolean;
}

export interface ApprovalDecisionPlan {
  /** 右侧正向主按钮：优先单次允许；无单次允许边界态自动升格最安全范围的首选正向项（如「本会话允许」）。 */
  readonly primaryAllow: ApprovalTrackOption | null;
  /** 右侧「允许 ▾」下的「本次会话」分组项。 */
  readonly secondaryAllowSession: readonly ApprovalTrackOption[];
  /** 右侧「允许 ▾」下的「持久生效」分组项。 */
  readonly secondaryAllowPersist: readonly ApprovalTrackOption[];
  /** 左侧负向主按钮（常规拒绝）。 */
  readonly primaryDeny: ApprovalTrackOption | null;
  /** 左侧「拒绝 ▾」下的扩展项（始终拒绝 / 永久拦截域名 / 取消本轮）。 */
  readonly secondaryDeny: readonly ApprovalTrackOption[];
  /** 至少存在任意可用动作。 */
  readonly hasAnyAction: boolean;
}

function truncateApprovalScopeLabel(text: string, max = 48): string {
  const chars = Array.from(text.trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

function isGenericAlwaysName(name: string): boolean {
  return /^(?:always\s+allow|allow\s+always|allow\s+for\s+(?:this\s+)?session|本会话允许|始终允许)$/i.test(name.trim());
}

function isGenericRejectAlwaysName(name: string): boolean {
  return /^(?:always\s+deny|reject\s+always|always\s+reject|始终拒绝)$/i.test(name.trim());
}

function structuredOptionToDecision(opt: ApprovalStructuredOption): ApprovalDecision {
  if (opt.track === "allow") {
    return opt.scope === "once" ? "allow_once" : "allow_always";
  }
  if (opt.scope === "cancel") return "cancel_turn";
  if (opt.scope === "persist") return "deny_always";
  return "deny";
}

function buildPlanFromStructuredOptions(rawOptions: readonly ApprovalStructuredOption[]): ApprovalDecisionPlan {
  const allowItems: ApprovalTrackOption[] = [];
  const denyItems: ApprovalTrackOption[] = [];
  for (const opt of rawOptions) {
    const item: ApprovalTrackOption = {
      id: opt.optionId,
      decision: structuredOptionToDecision(opt),
      track: opt.track,
      scope: opt.scope,
      label: opt.label,
      title: opt.title,
      description: opt.description,
      optionId: opt.optionId,
      danger: opt.danger,
    };
    if (opt.track === "allow") allowItems.push(item);
    else denyItems.push(item);
  }

  // 用户定稿（OPT-020）：无单次允许时自动将最安全范围的首选正向项（once -> session -> persist）升格为主按钮，不塌陷为灰色「更多审批选项」。
  const primaryAllow =
    allowItems.find(item => rawOptions.find(raw => raw.optionId === item.id)?.primary) ??
    allowItems.find(item => item.scope === "once") ??
    allowItems.find(item => item.scope === "session") ??
    allowItems[0] ??
    null;
  const secondaryAllows = allowItems.filter(item => item.id !== primaryAllow?.id);
  const secondaryAllowSession = secondaryAllows.filter(item => item.scope === "session" || item.scope === "once");
  const secondaryAllowPersist = secondaryAllows.filter(item => item.scope === "persist");

  const primaryDeny =
    denyItems.find(item => rawOptions.find(raw => raw.optionId === item.id)?.primary) ?? denyItems.find(item => item.scope === "once") ?? denyItems[0] ?? null;
  const secondaryDeny = denyItems.filter(item => item.id !== primaryDeny?.id);

  return {
    primaryAllow,
    secondaryAllowSession,
    secondaryAllowPersist,
    primaryDeny,
    secondaryDeny,
    hasAnyAction: allowItems.length > 0 || denyItems.length > 0,
  };
}

/**
 * OPT-020 双轨语义拆分选项计划解析器：
 * - 优先消费后端三实例统一白名单 `approvalOptions`；
 * - 兼容未携带 `approvalOptions` 的旧请求或单测夹具（`availableDecisions` / `nativeOptions` / `mcpToolApproval`），
 *   同样按「左侧拒绝/始终拒绝/取消本轮、右侧允许/本次会话/持久生效」双轨严格分离，绝不把「取消本轮」放进允许下拉菜单。
 */
export function resolveApprovalDecisionPlan(approval: ApprovalRequestItem): ApprovalDecisionPlan {
  if (Array.isArray(approval.approvalOptions) && approval.approvalOptions.length > 0) {
    return buildPlanFromStructuredOptions(approval.approvalOptions);
  }

  // 兼容未投影 approvalOptions 的旧结构（Codex MCP / 权限 / Antigravity nativeOptions / 单元测试夹具）。
  const allowItems: ApprovalTrackOption[] = [];
  const denyItems: ApprovalTrackOption[] = [];

  if (approval.kind === "mcp" && approval.mcpToolApproval) {
    if (approval.mcpToolApproval.unsupported) {
      return {
        primaryAllow: null,
        secondaryAllowSession: [],
        secondaryAllowPersist: [],
        primaryDeny: null,
        secondaryDeny: [],
        hasAnyAction: false,
      };
    }
    allowItems.push({
      id: "accept",
      decision: "allow_once",
      track: "allow",
      scope: "once",
      label: "允许一次",
      description: "仅本次生效",
    });
    if (approval.mcpToolApproval.persist.includes("session")) {
      allowItems.push({
        id: "mcp-session",
        decision: "allow_always",
        track: "allow",
        scope: "session",
        label: "本会话允许",
        description: "后续不再询问",
        optionId: "session",
      });
    }
    if (approval.mcpToolApproval.persist.includes("always")) {
      allowItems.push({
        id: "mcp-always",
        decision: "allow_always",
        track: "allow",
        scope: "persist",
        label: "始终允许",
        description: "写入持久放行规则",
        optionId: "always",
      });
    }
    denyItems.push({
      id: "decline",
      decision: "deny",
      track: "deny",
      scope: "once",
      label: "拒绝",
      description: "仅拒绝本次，继续当前轮次",
    });
    denyItems.push({
      id: "cancel-turn",
      decision: "cancel_turn",
      track: "deny",
      scope: "cancel",
      label: "取消本轮",
      description: "中止当前轮次",
      danger: true,
    });
  } else if (approval.kind === "permission" || approval.method === "item/permissions/requestApproval") {
    allowItems.push({
      id: "grant-turn",
      decision: "allow_once",
      track: "allow",
      scope: "once",
      label: "允许一次",
      description: "仅本轮授予所请求的权限",
    });
    allowItems.push({
      id: "grant-session",
      decision: "allow_always",
      track: "allow",
      scope: "session",
      label: "本会话授予",
      description: "当前会话内自动授予该权限",
    });
    denyItems.push({
      id: "decline",
      decision: "deny",
      track: "deny",
      scope: "once",
      label: "拒绝",
      description: "仅拒绝本次，继续当前轮次",
    });
  } else {
    const allowedSet = Array.isArray(approval.availableDecisions) ? new Set(approval.availableDecisions) : null;
    const allowOnce = !allowedSet || allowedSet.has("accept");
    const allowAlways = approval.allowAlways !== false && (!allowedSet || allowedSet.has("acceptForSession"));
    const allowDeny = !allowedSet || allowedSet.has("decline");
    const allowCancel = !allowedSet || allowedSet.has("cancel");

    const nativeOptions = approval.nativeOptions ?? [];
    const allowOnceNative =
      nativeOptions.find(opt => opt.kind === "allow_once") ?? nativeOptions.find(opt => opt.decision === "accept" && opt.kind !== "allow_always") ?? null;
    const denyNative =
      nativeOptions.find(opt => opt.kind === "reject_once") ?? nativeOptions.find(opt => opt.decision === "decline" && opt.kind !== "reject_always") ?? null;
    const allowAlwaysOptions = nativeOptions.filter(opt => opt.kind === "allow_always");
    const rejectAlwaysOptions = nativeOptions.filter(opt => opt.kind === "reject_always");

    if (allowOnce) {
      allowItems.push({
        id: allowOnceNative ? `allow-once-${allowOnceNative.optionId}` : "allow-once",
        decision: "allow_once",
        track: "allow",
        scope: "once",
        label: "允许一次",
        description: "仅本次生效",
        optionId: allowOnceNative?.optionId,
      });
    }
    if (allowAlways) {
      if (allowAlwaysOptions.length > 0) {
        for (const opt of allowAlwaysOptions) {
          const scopeName = (opt.name ?? "").trim();
          const useCustom = Boolean(scopeName && !isGenericAlwaysName(scopeName));
          const label = useCustom ? truncateApprovalScopeLabel(scopeName) : "始终允许同类操作";
          allowItems.push({
            id: `allow-always-${opt.optionId}`,
            decision: "allow_always",
            track: "allow",
            scope: "persist",
            label,
            title: useCustom && label !== scopeName ? scopeName : undefined,
            description: "写入持久放行规则",
            optionId: opt.optionId,
          });
        }
      } else {
        allowItems.push({
          id: "allow-session",
          decision: "allow_always",
          track: "allow",
          scope: "session",
          label: approval.kind === "file" ? "允许后续文件修改" : "允许同类命令",
          description: approval.kind === "file" ? "不再逐次询问文件变更" : "后续匹配命令不再询问",
        });
      }
    }

    if (allowDeny) {
      denyItems.push({
        id: denyNative ? `deny-${denyNative.optionId}` : "deny",
        decision: "deny",
        track: "deny",
        scope: "once",
        label: "拒绝",
        description: "仅拒绝本次，继续当前轮次",
        optionId: denyNative?.optionId,
      });
    }
    for (const opt of rejectAlwaysOptions) {
      const scopeName = (opt.name ?? "").trim();
      const useCustom = Boolean(scopeName && !isGenericRejectAlwaysName(scopeName));
      const label = useCustom ? truncateApprovalScopeLabel(scopeName) : "始终拒绝同类操作";
      denyItems.push({
        id: `reject-always-${opt.optionId}`,
        decision: "deny_always",
        track: "deny",
        scope: "persist",
        label,
        title: useCustom && label !== scopeName ? scopeName : undefined,
        description: "后续自动拦截",
        optionId: opt.optionId,
        danger: true,
      });
    }
    if (allowCancel) {
      denyItems.push({
        id: "cancel-turn",
        decision: "cancel_turn",
        track: "deny",
        scope: "cancel",
        label: "取消本轮",
        description: "中止当前轮次",
        danger: true,
      });
    }
  }

  const primaryAllow = allowItems.find(item => item.scope === "once") ?? allowItems.find(item => item.scope === "session") ?? allowItems[0] ?? null;
  const secondaryAllows = allowItems.filter(item => item.id !== primaryAllow?.id);
  const secondaryAllowSession = secondaryAllows.filter(item => item.scope === "session" || item.scope === "once");
  const secondaryAllowPersist = secondaryAllows.filter(item => item.scope === "persist");

  const primaryDeny = denyItems.find(item => item.scope === "once") ?? denyItems[0] ?? null;
  const secondaryDeny = denyItems.filter(item => item.id !== primaryDeny?.id);

  return {
    primaryAllow,
    secondaryAllowSession,
    secondaryAllowPersist,
    primaryDeny,
    secondaryDeny,
    hasAnyAction: allowItems.length > 0 || denyItems.length > 0,
  };
}
