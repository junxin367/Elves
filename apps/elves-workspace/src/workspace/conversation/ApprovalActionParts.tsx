// 审批卡片通用展示区与特殊请求类型（Claude nativeDialog / permission / mcp / unknown）操作子组件：
// 从 ApprovalDock.tsx 按职责拆分，保持每模块 <= 750 行并完整保留 6072e9be6 恢复逻辑与用户要求注释。

import { Button, ConfirmDialog, Icon, cn, showToast } from "@elves/ui";
import { type ReactNode, type RefObject, useEffect, useState } from "react";
import { MarkdownView } from "../../engines/markdown";
import { reloadThread } from "../../protocol/core/actions";
import {
  APPROVAL_DOCK_MOBILE_BREAKPOINT_PX,
  type ApprovalDecision,
  type ApprovalNativeDialogInfo,
  type ApprovalRequestItem,
  type DockDeckEntry,
  type ElicitationRequestItem,
  type QuestionRequestItem,
  claudePlanOptionLabel,
  claudeRewindDialogText,
  pairElicitationFields,
  resolveElicitationFields,
  resolveNativeDialogTargetLabel,
  resolveQuestionCardTitle,
  resolveQuestionFieldPrompt,
  resolveRewindCloseConfirmCopy,
} from "./approvalElicitationModel";
import { formatReasoningEffortLabel } from "./conversationModel";

export interface ApprovalDecisionExtra {
  readonly optionId?: string;
  readonly optionIndex?: number;
  readonly feedback?: string;
}

export interface PendingApprovalConfirm {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly tone?: "info" | "warning" | "danger";
  readonly onConfirm: () => void;
}

export function useIsMobileViewport(override?: boolean): boolean {
  const [detected, setDetected] = useState(() => {
    if (override !== undefined) return override;
    if (typeof window === "undefined") return false;
    return window.innerWidth <= APPROVAL_DOCK_MOBILE_BREAKPOINT_PX;
  });

  useEffect(() => {
    if (override !== undefined || typeof window === "undefined") return;
    const update = () => setDetected(window.innerWidth <= APPROVAL_DOCK_MOBILE_BREAKPOINT_PX);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [override]);

  return override !== undefined ? override : detected;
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

export function resolveApprovalIdentity(kind: ApprovalRequestItem["kind"]): {
  readonly icon: "terminal" | "file" | "settings" | "shield";
  readonly label: string;
  readonly ariaLabel: string;
} {
  if (kind === "command") return { icon: "terminal", label: "终端", ariaLabel: "终端命令审批" };
  if (kind === "file") return { icon: "file", label: "文件修改", ariaLabel: "文件修改审批" };
  if (kind === "mcp") return { icon: "settings", label: "MCP", ariaLabel: "MCP 工具审批" };
  if (kind === "plan") return { icon: "file", label: "执行计划", ariaLabel: "执行计划审批" };
  if (kind === "native_dialog") return { icon: "shield", label: "原生确认", ariaLabel: "原生确认审批" };
  if (kind === "unknown") return { icon: "shield", label: "等待授权", ariaLabel: "待处理请求" };
  return { icon: "shield", label: "权限", ariaLabel: "权限审批" };
}

export function isTriggerVisibleInCard(trigger: HTMLElement | null): boolean {
  if (!trigger || !trigger.isConnected) return false;
  if (typeof trigger.getBoundingClientRect !== "function") return true;
  const rect = trigger.getBoundingClientRect();
  if ((rect.width || 0) <= 0 || (rect.height || 0) <= 0) return false;
  const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) return false;
  // 按 6072e9be6 恢复（LP-0446）：旧位置 assets/harness/features/approval-deck-render.js:859-867
  const card = trigger.closest?.(".approval-card");
  if (card && typeof card.getBoundingClientRect === "function") {
    const cRect = card.getBoundingClientRect();
    if ((cRect.width || 0) <= 0 || (cRect.height || 0) <= 0) return false;
    if (rect.bottom <= cRect.top || rect.top >= cRect.bottom || rect.right <= cRect.left || rect.left >= cRect.right) {
      return false;
    }
  }
  return true;
}

/** 按 6072e9be6 恢复（LP-0442）：旧位置 assets/harness/features/approval-deck-render.js:75-85，并发多请求切换胶囊短标签（品牌+题数或审核身份）。 */
export function summarizeDockRequestShortLabel(entry: DockDeckEntry, fallbackIndex = 0): string {
  if (entry.kind === "question") {
    const rawTitle = resolveQuestionCardTitle(entry.item);
    const brand = rawTitle.replace(/\s*需要你回答.*$/, "").trim();
    const count = entry.item.questions.length;
    return `${brand || "Codex"}${count > 1 ? ` · ${count}题` : ""}`;
  }
  if (entry.kind === "elicitation") {
    const rawTitle = (entry.item.title || entry.item.serverName || "").trim();
    const brand = rawTitle.replace(/\s*(?:需要你回答|请求补充信息).*$/, "").trim();
    const count = pairElicitationFields(resolveElicitationFields(entry.item)).length;
    return `${brand || "问答"}${count > 1 ? ` · ${count}题` : ""}`;
  }
  const identity = resolveApprovalIdentity(entry.item.kind).label;
  return identity || `请求 ${fallbackIndex + 1}`;
}

export interface DockMultiRequestStripProps {
  readonly deckEntries: readonly DockDeckEntry[];
  readonly activeDeckIndex: number;
  readonly onSelectDeckRequest: (requestId: string) => void;
  readonly className?: string;
}

/** 统一多请求 1/N 到达顺序切换条（对齐 6072e9be6:approval-deck-render.js:270-300，问答/表单/审批三类卡片共用唯一实现）。 */
export function DockMultiRequestStrip({ deckEntries, activeDeckIndex, onSelectDeckRequest, className }: DockMultiRequestStripProps) {
  if (deckEntries.length <= 1) return null;
  const safeIndex = Math.max(0, Math.min(deckEntries.length - 1, activeDeckIndex));
  return (
    <div
      data-role="approval-deck-req-strip"
      className={cn(
        "approval-deck-req-strip flex shrink-0 items-center justify-between gap-2 border-b border-line px-3.5 py-1.5 text-[length:var(--menu-description-font-size,11px)] select-none [-webkit-user-select:none]",
        className,
      )}
    >
      {/* 按 6072e9be6 恢复（LP-0442）：旧位置 assets/harness/features/approval-deck-render.js:275-297 */}
      <span className="approval-deck-req-label shrink-0 tabular-nums text-muted">
        待处理 {safeIndex + 1}/{deckEntries.length}
      </span>
      <div role="tablist" aria-label="待处理请求列表" className="approval-deck-req-pills flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
        {deckEntries.map((entry, idx) => {
          const active = idx === safeIndex;
          return (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSelectDeckRequest(entry.id)}
              className={cn(
                "approval-deck-req-pill elves-focus-ring shrink-0 cursor-pointer rounded-full border px-2.5 py-0.5 select-none [-webkit-user-select:none]",
                active ? "is-active border-accent-solid bg-accent-solid/15 text-accent-text" : "border-line bg-transparent text-muted hover:bg-hover",
              )}
            >
              {idx + 1}. {summarizeDockRequestShortLabel(entry, idx)}
            </button>
          );
        })}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 tabular-nums text-muted">
        <button
          type="button"
          aria-label="上一项待处理请求"
          disabled={safeIndex <= 0}
          onClick={() => {
            const prev = deckEntries[safeIndex - 1];
            if (prev) onSelectDeckRequest(prev.id);
          }}
          className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon name="chevronLeft" size={13} />
        </button>
        <span className="px-1">
          {safeIndex + 1}/{deckEntries.length}
        </span>
        <button
          type="button"
          aria-label="下一项待处理请求"
          disabled={safeIndex >= deckEntries.length - 1}
          onClick={() => {
            const next = deckEntries[safeIndex + 1];
            if (next) onSelectDeckRequest(next.id);
          }}
          className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon name="chevronRight" size={13} />
        </button>
      </div>
    </div>
  );
}

/** 按 6072e9be6 恢复（LP-0446）：旧位置 assets/harness/features/approval-deck-render.js:978-994，PC 拆分菜单在卡片滚动裁切或跨断点时自动关闭。 */
export function useSplitMenuViewportDismiss(
  splitMenuOpen: boolean,
  isMobile: boolean,
  caretBtnRef: RefObject<HTMLButtonElement | null>,
  setSplitMenuOpen: (open: boolean) => void,
): void {
  useEffect(() => {
    if (!splitMenuOpen || typeof window === "undefined") return;
    const onViewportShift = () => {
      if (isMobile || !isTriggerVisibleInCard(caretBtnRef.current)) {
        setSplitMenuOpen(false);
      }
    };
    window.addEventListener("resize", onViewportShift);
    window.addEventListener("scroll", onViewportShift, true);
    return () => {
      window.removeEventListener("resize", onViewportShift);
      window.removeEventListener("scroll", onViewportShift, true);
    };
  }, [caretBtnRef, isMobile, setSplitMenuOpen, splitMenuOpen]);
}

export function ApprovalPendingConfirmDialog({
  pendingConfirm,
  onClear,
}: {
  readonly pendingConfirm: PendingApprovalConfirm | null;
  readonly onClear: () => void;
}) {
  return (
    <ConfirmDialog
      open={pendingConfirm !== null}
      onOpenChange={open => {
        if (!open) onClear();
      }}
      title={pendingConfirm?.title ?? ""}
      description={pendingConfirm?.description}
      confirmLabel={pendingConfirm?.confirmLabel}
      tone={pendingConfirm?.tone ?? "warning"}
      onConfirm={() => {
        const action = pendingConfirm?.onConfirm;
        onClear();
        action?.();
      }}
    />
  );
}

/** 按 6072e9be6 恢复（LP-0442）：旧位置 assets/harness/features/approval-deck-render.js:93-125 & product-behavior.md:130，计算收起态胶囊摘要与计数徽章。 */
export function summarizeCollapsedDockPill(params: {
  readonly layer: "question" | "elicitation" | "approval";
  readonly activeQuestion: QuestionRequestItem | null;
  readonly activeElicitation: ElicitationRequestItem | null;
  readonly activeApproval: ApprovalRequestItem | null;
  readonly questionAnswered: number;
  readonly questionTotal: number;
  readonly activeIndex: number;
  readonly deckLength: number;
}): {
  readonly prefix: string;
  readonly ariaPrefix: string;
  readonly title: string;
  readonly countBadge: string;
  readonly metaBadge: string;
} {
  if (params.layer === "question") {
    const countBadge =
      params.questionTotal > 1
        ? `已答 ${params.questionAnswered}/${params.questionTotal}`
        : params.deckLength > 1
          ? `项 ${params.activeIndex + 1}/${params.deckLength}`
          : "";
    return {
      prefix: "",
      ariaPrefix: "待回答：",
      title: resolveQuestionFieldPrompt(params.activeQuestion?.questions[0]) || resolveQuestionCardTitle(params.activeQuestion) || "请回答当前问题",
      countBadge,
      metaBadge: "",
    };
  }
  if (params.layer === "elicitation") {
    return {
      prefix: "",
      ariaPrefix: "待回答：",
      title: params.activeElicitation?.title || "请回答当前问题",
      countBadge: params.deckLength > 1 ? `项 ${params.activeIndex + 1}/${params.deckLength}` : "",
      metaBadge: "",
    };
  }
  const identityLabel = params.activeApproval ? resolveApprovalIdentity(params.activeApproval.kind).label : "";
  const prefix = identityLabel ? `待审核 · ${identityLabel}：` : "待审核：";
  return {
    prefix,
    ariaPrefix: prefix,
    title: params.activeApproval?.title || "等待你的审核确认",
    countBadge: "",
    metaBadge: params.deckLength > 1 ? `${params.activeIndex + 1}/${params.deckLength}` : "",
  };
}

/** 按 6072e9be6 恢复（LP-0451）：旧位置 assets/harness/features/approval-state.js:331，核对阻塞审批状态时重新读取原生待处理状态。 */
export function recheckBlockingApprovalStatus(): Promise<unknown> {
  return Promise.resolve(reloadThread()).catch((error: unknown) => {
    const message = error instanceof Error && error.message ? error.message : String(error || "核对状态失败");
    showToast(message, { variant: "error" });
  });
}

/** 按 6072e9be6 恢复（LP-0451）：旧位置 assets/harness/features/approval-state.js:320-342，阻塞审批/问答 confirming 态展示状态提示与「核对状态」按钮。 */
export function BlockingReplyStatusRow({ backendOnline, inline = false }: { readonly backendOnline: boolean; readonly inline?: boolean }) {
  return (
    <div data-role="blocking-approval-status" className={cn("remote-approval-reply-status flex items-center gap-2", !inline && "mt-1.5")}>
      <small className="muted text-[0.78571rem] text-muted select-text">正在确认操作结果。</small>
      <Button
        variant="text"
        size="sm"
        aria-label="重新读取原生待处理状态"
        disabled={!backendOnline}
        onClick={() => {
          void recheckBlockingApprovalStatus();
        }}
      >
        核对状态
      </Button>
    </div>
  );
}

export function ApprovalCardHeaderRow({
  approval,
  identity,
  deckEntries,
  safeDeckIdx,
  totalApprovalCount,
  onSelectDeckRequest,
  onCollapse,
}: {
  readonly approval: ApprovalRequestItem;
  readonly identity: ReturnType<typeof resolveApprovalIdentity>;
  readonly deckEntries: readonly DockDeckEntry[];
  readonly safeDeckIdx: number;
  readonly totalApprovalCount: number;
  readonly onSelectDeckRequest: (requestId: string) => void;
  readonly onCollapse: () => void;
}) {
  const hasMultiDeck = deckEntries.length > 1;
  return (
    /* 对齐 6072e9be6 approval-deck-render.js:394-425 & conversation.css:826,1460-1470：
       审批卡顶部单行左侧展示精简类型图标+文字，右侧直接内联多请求 1/N 翻页控制与收起按钮，不再叠加独立多请求顶条 */
    <div className="approval-deck-top-row approval-deck-identity-row mb-1 flex min-w-0 items-center justify-between gap-2">
      <div className="approval-identity flex min-w-0 items-center gap-[7px] text-[0.78571rem] leading-[20px] text-muted select-none [-webkit-user-select:none]">
        <Icon name={identity.icon} size={14} className="shrink-0" />
        <span className="truncate">{identity.label}</span>
        {approval.riskLevel === "high" ? <span className="approval-risk-label shrink-0 font-semibold text-warning-text">较高风险</span> : null}
        {!hasMultiDeck && totalApprovalCount > 1 ? <span className="shrink-0 tabular-nums">· 共 {totalApprovalCount} 项</span> : null}
      </div>

      <div className="approval-deck-controls ml-auto flex shrink-0 items-center gap-[2px] text-[0.78571rem] tabular-nums text-muted select-none [-webkit-user-select:none]">
        {hasMultiDeck ? (
          <>
            <button
              type="button"
              aria-label="上一项待处理"
              disabled={safeDeckIdx <= 0}
              onClick={() => {
                const prev = deckEntries[safeDeckIdx - 1];
                if (prev) onSelectDeckRequest(prev.id);
              }}
              className="approval-deck-icon-btn elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-[0.32]"
            >
              <Icon name="chevronLeft" size={14} />
            </button>
            <span className="approval-deck-counter px-[3px] whitespace-nowrap">
              {safeDeckIdx + 1}/{deckEntries.length}
            </span>
            <button
              type="button"
              aria-label="下一项待处理"
              disabled={safeDeckIdx >= deckEntries.length - 1}
              onClick={() => {
                const next = deckEntries[safeDeckIdx + 1];
                if (next) onSelectDeckRequest(next.id);
              }}
              className="approval-deck-icon-btn elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-[0.32]"
            >
              <Icon name="chevronRight" size={14} />
            </button>
            <span aria-hidden="true" className="approval-deck-sep mx-[3px] h-3 w-px bg-line" />
          </>
        ) : null}

        {/* 按 6072e9be6 恢复（LP-0443）：旧位置 assets/harness/features/approval-deck-render.js:408，审核卡片收起按钮无障碍标签为「收起审核」 */}
        <button
          type="button"
          title="收起审核"
          aria-label="收起审核"
          onClick={onCollapse}
          className="approval-deck-collapse-btn elves-focus-ring inline-grid h-[26px] w-[26px] max-[760px]:h-7 max-[760px]:w-7 shrink-0 cursor-pointer place-items-center rounded-[7px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
        >
          <Icon name="chevronDown" size={14} />
        </button>
      </div>
    </div>
  );
}

export function ApprovalCardBodyDetails({ approval }: { readonly approval: ApprovalRequestItem }) {
  const [commandExpanded, setCommandExpanded] = useState(false);
  const nativeDialog = approval.nativeDialog;
  const isNativeDialog = approval.kind === "native_dialog" && Boolean(nativeDialog);
  const isPlanApproval = approval.kind === "plan" || nativeDialog?.kind === "plan";
  const isRewindDialog = isNativeDialog && nativeDialog?.kind === "rewind";
  const isUnknownRequest = approval.kind === "unknown";
  const nativeTargetLine = nativeDialog ? resolveNativeDialogTargetLabel(nativeDialog, formatReasoningEffortLabel) : null;
  const rewindLines = isRewindDialog && nativeDialog ? claudeRewindDialogText(nativeDialog) : null;
  const detailText = approval.planMarkdown || approval.description || approval.reason || "";
  const showDetailText = !isRewindDialog && Boolean(detailText) && (isPlanApproval || detailText.trim() !== approval.title.trim());

  return (
    <>
      {/* T-D6 & 6072e9be6 conversation.css:1458-1459：审批标题 0.92857rem font-medium、说明 0.78571rem 且与标题重复时去重，正文与命令摘要保持可选复制（select-text） */}
      <strong className="approval-title mb-1 block text-[0.92857rem] font-medium leading-[1.45] text-fg select-text">{approval.title}</strong>

      {nativeTargetLine ? (
        <p className="approval-reason mb-1.5 text-[0.78571rem] font-normal leading-[1.45] text-muted select-text">{nativeTargetLine}</p>
      ) : null}

      {rewindLines
        ? rewindLines.map(line => (
            <p key={line} className="approval-reason mb-1 text-[0.78571rem] font-normal leading-[1.45] text-muted select-text">
              {line}
            </p>
          ))
        : null}

      {showDetailText ? (
        isPlanApproval ? (
          <div
            data-role="approval-plan-markdown"
            className="approval-plan-body mb-1.5 max-h-[min(240px,26dvh)] overflow-y-auto rounded-[8px] border border-line bg-bg px-3 py-1.5 text-[0.85714rem] leading-[1.7] text-fg select-text"
          >
            <MarkdownView text={detailText} />
          </div>
        ) : isUnknownRequest ? (
          <pre className="approval-description m-0 mb-1.5 max-h-40 overflow-auto rounded-[8px] bg-code p-2 font-mono text-[0.78571rem] leading-[1.5] text-fg select-text whitespace-pre-wrap break-words">
            {detailText}
          </pre>
        ) : (
          <p className="approval-reason mb-1.5 text-[0.78571rem] font-normal leading-[1.45] text-muted select-text">{detailText}</p>
        )
      ) : null}

      {isNativeDialog && nativeDialog && (!nativeDialog.remoteSupported || nativeDialog.kind === "unknown") ? (
        <small className="muted mb-1 block text-[0.78571rem] text-muted select-text">请在该会话的原版 Claude CLI 中处理，完成后这里会自动同步。</small>
      ) : null}

      {approval.command ? (
        <div className="approval-command-preview mb-1.5 min-w-0 overflow-hidden rounded-[8px] bg-code">
          <pre
            className={cn(
              "approval-command-code m-0 overflow-auto p-2 font-mono text-[0.78571rem] leading-[1.6] text-fg select-text whitespace-pre-wrap break-words",
              !commandExpanded && "max-h-[calc(4.8em+16px)] overflow-y-hidden",
            )}
          >
            <code>{approval.command}</code>
          </pre>
          {approval.command.length > 120 || approval.command.includes("\n") ? (
            /* 按 6072e9be6 恢复（LP-0451）：旧位置 assets/harness/features/approval-state.js:163-175 */
            <button
              type="button"
              title={commandExpanded ? "收起完整命令" : "展开完整命令"}
              aria-label={commandExpanded ? "收起完整命令" : "展开完整命令"}
              aria-expanded={commandExpanded}
              onClick={() => setCommandExpanded(prev => !prev)}
              className="approval-command-toggle elves-focus-ring mr-1 mb-1 ml-auto block cursor-pointer border-0 bg-transparent px-2 py-1 text-[0.78571rem] text-muted select-none [-webkit-user-select:none] hover:text-fg"
            >
              {commandExpanded ? "收起" : "展开"}
            </button>
          ) : null}
        </div>
      ) : null}

      {approval.parameters && approval.parameters.length > 0 ? (
        <details className="approval-tool-details mb-1.5 rounded-[8px] border border-line bg-code px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)]">
          {/* T-D6：仅折叠标题 <summary> 禁选，展开的参数名称与取值正文保持 select-text 可复制 */}
          <summary className="cursor-pointer select-none [-webkit-user-select:none] font-medium text-fg-secondary">查看工具参数</summary>
          <div data-role="approval-tool-params" className="mt-1.5 flex flex-col gap-1.5 select-text">
            {approval.parameters.map(param => (
              <div key={param.name} className="flex flex-col gap-0.5">
                <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-muted select-text">
                  {param.displayName || param.name}
                </span>
                <pre className="m-0 max-h-28 overflow-auto rounded-[6px] bg-bg px-2 py-1 font-mono text-[length:var(--code-font-size,12px)] text-fg select-text">
                  {formatEffortValueIfApplicable(param.name, param.value)}
                </pre>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </>
  );
}

interface SpecialApprovalActionContext {
  readonly approval: ApprovalRequestItem;
  readonly locked: boolean;
  readonly readOnly: boolean;
  readonly backendOnline: boolean;
  readonly planFeedbackValue: string;
  readonly onPlanFeedbackChange: (nextVal: string) => void;
  readonly onRequestConfirm: (confirm: PendingApprovalConfirm) => void;
  readonly onDecision?: (requestId: string, decision: ApprovalDecision, extra?: ApprovalDecisionExtra) => void;
}

const MCP_PERSIST_OPTIONS = [
  { optionId: "session", label: "本会话允许", ariaLabel: "按本次请求指定范围本会话允许" },
  { optionId: "always", label: "始终允许", ariaLabel: "按本次请求指定范围始终允许" },
] as const;

function renderApprovalDecisionActionBar({
  approval,
  locked,
  wrap = false,
  leading,
  denyLabel,
  denyAriaLabel,
  allowLabel,
  allowAriaLabel,
  onDecision,
}: {
  readonly approval: ApprovalRequestItem;
  readonly locked: boolean;
  readonly wrap?: boolean;
  readonly leading?: ReactNode;
  readonly denyLabel: string;
  readonly denyAriaLabel: string;
  readonly allowLabel: string;
  readonly allowAriaLabel: string;
  readonly onDecision?: (requestId: string, decision: ApprovalDecision, extra?: ApprovalDecisionExtra) => void;
}) {
  return (
    <div className={cn("approval-actions mt-1.5 flex items-center justify-end gap-[7px]", wrap && "flex-wrap")}>
      {leading}
      <Button variant="secondary" size="md" aria-label={denyAriaLabel} disabled={locked} onClick={() => onDecision?.(approval.id, "deny")}>
        {denyLabel}
      </Button>
      <Button
        variant="primary"
        size="md"
        aria-label={allowAriaLabel}
        disabled={locked}
        loading={approval.status === "submitting"}
        onClick={() => onDecision?.(approval.id, "allow_once")}
      >
        {allowLabel}
      </Button>
    </div>
  );
}

function ApprovalNativeDialogActions({ ctx, nativeDialog }: { readonly ctx: SpecialApprovalActionContext; readonly nativeDialog: ApprovalNativeDialogInfo }) {
  const { approval, locked, readOnly, backendOnline, planFeedbackValue, onPlanFeedbackChange, onRequestConfirm, onDecision } = ctx;
  if (!nativeDialog.remoteSupported || nativeDialog.state !== "waiting") return null;

  if (nativeDialog.kind === "model" || nativeDialog.kind === "effort") {
    // 按 6072e9be6 恢复（LP-0455/LP-0456）：旧位置 assets/harness/features/approvals.js:395-410
    const keepLabel = nativeDialog.kind === "model" ? "保留原模型" : "保留原思考深度";
    return renderApprovalDecisionActionBar({
      approval,
      locked,
      wrap: true,
      denyLabel: keepLabel,
      denyAriaLabel: keepLabel,
      allowLabel: "确认切换",
      allowAriaLabel: "确认原生模型或思考深度切换，并继续已经收到的消息",
      onDecision,
    });
  }

  if (nativeDialog.kind === "plan") {
    // 用户要求网页处理计划审批：每个批准项对应原生编号（会同时决定后续权限模式，按钮提示保留原生原文）；
    // 修改意见对应原生 “Tell Claude what to change”，提交后 Claude 继续规划。（LP-0456 按 6072e9be6 恢复）
    const options = Array.isArray(nativeDialog.options) ? nativeDialog.options : [];
    const approveOptions = options.filter(option => option.action === "approve");
    const hasFeedback = options.some(option => option.action === "feedback");
    return (
      <div className="mt-1.5 flex flex-col gap-2">
        {hasFeedback ? (
          <textarea
            rows={2}
            disabled={locked}
            value={planFeedbackValue}
            placeholder="告诉 Claude 需要修改什么"
            aria-label="计划修改意见"
            onChange={event => onPlanFeedbackChange(event.target.value)}
            className="plan-feedback elves-focus-ring min-h-[56px] w-full resize-y rounded-[8px] border border-line bg-bg px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg outline-none select-text placeholder:text-muted"
          />
        ) : null}
        <div className="approval-actions flex flex-wrap items-center justify-end gap-[7px]">
          {hasFeedback ? (
            <Button
              variant="secondary"
              size="md"
              aria-label="把修改意见交给 Claude，继续规划"
              disabled={locked}
              onClick={() => {
                const text = planFeedbackValue.trim();
                if (!text) {
                  showToast("请先填写修改意见", { variant: "error" });
                  return;
                }
                onDecision?.(approval.id, "deny", { feedback: text });
              }}
            >
              提交修改意见
            </Button>
          ) : null}
          {approveOptions.map(option => (
            <Button
              key={`${option.index}-${option.label}`}
              variant={option.index === 1 ? "primary" : "secondary"}
              size="md"
              aria-label={`原生选项：${option.label}`}
              disabled={locked}
              loading={option.index === 1 && approval.status === "submitting"}
              onClick={() => onDecision?.(approval.id, "allow_once", { optionIndex: option.index })}
            >
              {claudePlanOptionLabel(option.label)}
            </Button>
          ))}
        </div>
      </div>
    );
  }

  if (nativeDialog.kind === "rewind") {
    // 用户要求网页可关闭原版终端的回退菜单：只取消、不回退，确认回退只能在终端操作（连接端 answer_rewind）。（LP-0456/LP-0457 按 6072e9be6 恢复）
    return (
      <div className="approval-actions mt-1.5 flex items-center justify-end gap-[7px]">
        <Button
          variant="secondary"
          size="md"
          aria-label="等同在终端取消回退，不会回退任何内容"
          disabled={locked}
          onClick={() => {
            if (locked || readOnly || !backendOnline) return;
            const copy = resolveRewindCloseConfirmCopy();
            onRequestConfirm({
              title: copy.title,
              description: copy.description,
              confirmLabel: copy.confirmLabel,
              tone: "warning",
              onConfirm: () => {
                if (readOnly || !backendOnline) return;
                onDecision?.(approval.id, "deny");
              },
            });
          }}
        >
          关闭终端回退菜单
        </Button>
      </div>
    );
  }

  return null;
}

/** 渲染只读无权、nativeDialog、unknown、permission 与 MCP 工具审批底部操作；命令/文件审批返回 undefined 交由拆分按钮处理。 */
export function renderSpecialApprovalFooter(params: SpecialApprovalActionContext) {
  const { approval, locked, readOnly, onDecision } = params;
  // 按 6072e9be6 恢复（LP-0455）：旧位置 assets/harness/features/approvals.js:376-380
  if (readOnly) {
    return <small className="muted mt-1 block text-[0.78571rem] text-muted select-text">此设备没有远程审批权限。</small>;
  }
  if (approval.kind === "native_dialog" && approval.nativeDialog) {
    return <ApprovalNativeDialogActions ctx={params} nativeDialog={approval.nativeDialog} />;
  }
  // 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:771
  if (approval.kind === "unknown") {
    return <small className="muted mt-1 block text-[0.78571rem] text-muted select-text">当前服务暂不支持处理此类请求。</small>;
  }
  if (approval.kind === "permission" || approval.method === "item/permissions/requestApproval") {
    return renderApprovalDecisionActionBar({
      approval,
      locked,
      denyLabel: "拒绝",
      denyAriaLabel: "不授予权限",
      allowLabel: "仅本轮授予",
      allowAriaLabel: "仅本轮授予所列权限",
      onDecision,
    });
  }
  // 按 6072e9be6 恢复（LP-0459）：旧位置 assets/harness/features/approvals.js:709-740；
  // MCP 工具审批区分 persist: "session"（「本会话允许」）与 persist: "always"（「始终允许」）。
  if (approval.kind === "mcp" && approval.mcpToolApproval) {
    const mcpApproval = approval.mcpToolApproval;
    if (mcpApproval.unsupported) {
      // 用户要求（2026-12-23）：移除写死的“Codex 桌面”，统一表述为对应原生客户端。
      return <small className="muted mt-1 block text-[0.78571rem] text-muted select-text">此工具授权需要在对应原生客户端核对并处理。</small>;
    }
    const persistButtons = MCP_PERSIST_OPTIONS.filter(opt => mcpApproval.persist.includes(opt.optionId)).map(opt => (
      <Button
        key={opt.optionId}
        variant="secondary"
        size="md"
        aria-label={opt.ariaLabel}
        disabled={locked}
        onClick={() => onDecision?.(approval.id, "allow_always", { optionId: opt.optionId })}
      >
        {opt.label}
      </Button>
    ));
    return renderApprovalDecisionActionBar({
      approval,
      locked,
      wrap: true,
      leading: persistButtons,
      denyLabel: "拒绝",
      denyAriaLabel: "拒绝此工具操作",
      allowLabel: "允许一次",
      allowAriaLabel: "仅允许本次工具操作",
      onDecision,
    });
  }
  return undefined;
}
