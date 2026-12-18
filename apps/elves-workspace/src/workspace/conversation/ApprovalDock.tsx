import { Badge, Button, Icon, MobileScreen, PopoverMenu, type PopoverMenuItem, cn } from "@elves/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { MarkdownView } from "../../engines/markdown";
import { useThemeStore } from "../../stores/themeStore";
import { type ApprovalDecisionPlan, resolveApprovalDecisionPlan } from "./approvalDecisionPlan";
import {
  APPROVAL_DOCK_COLLAPSED_HEIGHT_PX,
  APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX,
  APPROVAL_DOCK_MOBILE_BREAKPOINT_PX,
  type ApprovalDecision,
  type ApprovalDockMode,
  type ApprovalRequestItem,
  type DockDeckEntry,
  type ElicitationRequestItem,
  type ElicitationSubmissionPayload,
  type QuestionRequestItem,
  resolveActiveDockLayer,
  resolveQuestionFieldPrompt,
} from "./approvalElicitationModel";
import { ElicitationFormCard } from "./ElicitationFormCard";
import { QuestionDeckCard, type QuestionSubmissionPayload } from "./QuestionDeckCard";
import { formatReasoningEffortLabel } from "./conversationModel";

export type { QuestionSubmissionPayload };

export interface ApprovalDockProps {
  readonly approvals: readonly ApprovalRequestItem[];
  readonly questions: readonly QuestionRequestItem[];
  readonly elicitations?: readonly ElicitationRequestItem[];
  readonly requestOrder?: readonly string[];
  readonly mode: ApprovalDockMode;
  readonly onModeChange: (nextMode: ApprovalDockMode) => void;
  readonly onApproveDecision?: (requestId: string, decision: ApprovalDecision, extra?: { readonly optionId?: string }) => void;
  readonly onSubmitQuestion?: (payload: QuestionSubmissionPayload) => void;
  readonly onSkipQuestion?: (requestId: string) => void;
  readonly onCancelQuestion?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onSubmitElicitation?: (payload: ElicitationSubmissionPayload) => void;
  /** 允许调用方在测试或移动端容器内显式覆写窄屏判定（默认监听 <= 760px） */
  readonly isMobileViewport?: boolean;
  readonly readOnly?: boolean;
  readonly className?: string;
}

function useIsMobileViewport(override?: boolean): boolean {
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

function stripRedundantQuestionPrefix(raw: string): string {
  return raw.replace(/^(?:待回答|需要你回答|提问)\s*[:：]\s*/u, "").trim() || raw;
}

function formatEffortValueIfApplicable(paramName: string, rawValue: unknown): string {
  const str = typeof rawValue === "string" ? rawValue : JSON.stringify(rawValue, null, 2);
  // 用户要求（UI-004，approvals.js:346）：思考深度确认卡同步复用共享中文与 Max/Ultra 显示映射，不暴露裸英文 low/xhigh。
  if (/effort|reasoning/i.test(paramName) && typeof rawValue === "string") {
    const mapped = formatReasoningEffortLabel(rawValue);
    if (mapped && mapped !== rawValue) return mapped;
  }
  return str;
}

function CollapsedDockCapsule({
  mode,
  layer,
  title,
  metaBadge,
  backgroundApprovalCount,
  onExpand,
}: {
  readonly mode: ApprovalDockMode;
  readonly layer: "question" | "elicitation" | "approval";
  readonly title: string;
  readonly metaBadge: string;
  readonly backgroundApprovalCount: number;
  readonly onExpand: () => void;
}) {
  const isPromptLike = layer === "question" || layer === "elicitation";
  const displayTitle = isPromptLike ? stripRedundantQuestionPrefix(title) : title;
  return (
    // 用户要求（T-D6 & OPT-023 3.7 节 & conversation.css:1424,1446）：
    // - 收起态固定高 38px，与下方编辑框/队列保持 3px 间距；
    // - 折叠胶囊入口仅禁选操作按钮标签（select-none），去除冗余“待回答：”前缀，
    //   展示状态圆点 + 题干摘要 + 已答进度/项数 + 右侧「展开」按钮；展开正文、命令摘要与参数保持可选。
    <button
      type="button"
      data-role="approval-dock-capsule"
      data-dock-mode={mode}
      data-dock-layer={layer}
      onClick={onExpand}
      style={{ height: `${APPROVAL_DOCK_COLLAPSED_HEIGHT_PX}px` }}
      className={cn(
        "elves-focus-ring flex w-full min-w-0 items-center justify-between gap-2 rounded-[10px] border border-line bg-composer px-3",
        "h-[38px] min-h-[38px] max-h-[38px] text-left text-[length:var(--control-font-size-md,13px)] text-fg",
        "cursor-pointer select-none [-webkit-user-select:none] transition-colors duration-150 hover:bg-composer-hover motion-reduce:transition-none",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full", isPromptLike ? "bg-info" : "bg-warning-text")} />
        {metaBadge ? (
          <Badge variant={isPromptLike ? "info" : "warning"} size="sm">
            {metaBadge}
          </Badge>
        ) : null}
        <span className="min-w-0 flex-1 truncate font-medium">{displayTitle}</span>
      </span>

      <span className="flex shrink-0 items-center gap-1.5">
        {isPromptLike && backgroundApprovalCount > 0 ? (
          <Badge variant="neutral" size="sm">
            另有 {backgroundApprovalCount} 项审批
          </Badge>
        ) : null}
        <span className="text-[length:var(--menu-description-font-size,11px)] font-medium text-accent-text">展开</span>
        {/* 对齐 6072e9be6 conversation.css:1555：收起态展开胶囊箭头固定 13px。 */}
        <Icon name="chevronDown" size={13} className="rotate-180 text-muted" />
      </span>
    </button>
  );
}

function resolveApprovalIdentity(kind: ApprovalRequestItem["kind"]): {
  readonly icon: "terminal" | "file" | "settings" | "shield";
  readonly label: string;
  readonly ariaLabel: string;
} {
  if (kind === "command") return { icon: "terminal", label: "终端", ariaLabel: "终端命令审批" };
  if (kind === "file") return { icon: "file", label: "文件修改", ariaLabel: "文件修改审批" };
  if (kind === "mcp") return { icon: "settings", label: "MCP", ariaLabel: "MCP 工具审批" };
  if (kind === "plan") return { icon: "file", label: "执行计划", ariaLabel: "执行计划审批" };
  return { icon: "shield", label: "权限", ariaLabel: "权限审批" };
}

function ApprovalActionFooter({
  approval,
  kindLabel,
  locked,
  isMobile,
  mobileSheetOpen,
  setMobileSheetOpen,
  splitMenuItems,
  decisionPlan,
  onDecision,
}: {
  readonly approval: ApprovalRequestItem;
  readonly kindLabel: string;
  readonly locked: boolean;
  readonly isMobile: boolean;
  readonly mobileSheetOpen: boolean;
  readonly setMobileSheetOpen: (open: boolean) => void;
  readonly splitMenuItems: PopoverMenuItem[];
  readonly decisionPlan: ApprovalDecisionPlan;
  readonly onDecision?: (requestId: string, decision: ApprovalDecision, extra?: { readonly optionId?: string }) => void;
}) {
  const triggerDecision = (decision: ApprovalDecision, optionId?: string) => {
    if (optionId) onDecision?.(approval.id, decision, { optionId });
    else onDecision?.(approval.id, decision);
  };

  if (isMobile) {
    return (
      <>
        <div
          data-role="approval-mobile-bar"
          style={{ height: `${APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX}px` }}
          className="approval-actions approval-actions--split mt-1.5 flex h-[34px] items-center gap-[7px]"
        >
          {splitMenuItems.length > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              aria-label="更多审批操作"
              disabled={locked}
              onClick={() => setMobileSheetOpen(true)}
              className="h-[34px] min-h-[34px] w-[34px] min-w-[34px] px-0 text-muted"
            >
              <Icon name="moreHorizontal" size={16} />
            </Button>
          ) : null}
          {decisionPlan.allowDeny ? (
            <Button
              variant="secondary"
              size="md"
              disabled={locked}
              onClick={() => triggerDecision("deny", decisionPlan.denyOptionId)}
              className="approval-split-decline h-[34px] min-h-[34px] min-w-0 flex-[1_1_0]"
            >
              拒绝
            </Button>
          ) : null}
          {/* 对齐 6072e9be6 conversation.css:1613-1615：手机端「拒绝」与「允许一次」按 1 : 1.35 弹性比例分布 */}
          {decisionPlan.allowOnce ? (
            <Button
              variant="primary"
              size="md"
              disabled={locked}
              loading={approval.status === "submitting"}
              onClick={() => triggerDecision("allow_once", decisionPlan.allowOnceOptionId)}
              className="approval-split-main h-[34px] min-h-[34px] min-w-0 flex-[1.35_1_0]"
            >
              允许一次
            </Button>
          ) : null}
        </div>

        <MobileScreen open={mobileSheetOpen} onClose={() => setMobileSheetOpen(false)} title={kindLabel} subtitle={approval.title} ariaLabel="审批操作面板">
          <div className="flex flex-col gap-3 p-4">
            {approval.description ? <p className="m-0 text-[0.92857rem] leading-[1.5] text-fg-secondary select-text">{approval.description}</p> : null}
            {approval.command ? (
              <pre className="m-0 max-h-48 overflow-auto rounded-[8px] border border-line bg-side p-3 font-mono text-[length:var(--code-font-size,12px)] text-fg select-text">
                <code>{approval.command}</code>
              </pre>
            ) : null}
            <div className="flex flex-col gap-2 pt-2">
              {decisionPlan.allowOnce ? (
                <Button
                  variant="primary"
                  size="md"
                  disabled={locked}
                  onClick={() => {
                    setMobileSheetOpen(false);
                    triggerDecision("allow_once", decisionPlan.allowOnceOptionId);
                  }}
                  className="w-full"
                >
                  允许一次
                </Button>
              ) : null}
              {decisionPlan.alwaysItems.map(item => (
                <Button
                  key={item.id}
                  variant="secondary"
                  size="md"
                  disabled={locked}
                  onClick={() => {
                    setMobileSheetOpen(false);
                    triggerDecision("allow_always", item.optionId);
                  }}
                  className="w-full"
                >
                  {item.label}
                </Button>
              ))}
              {decisionPlan.allowDeny ? (
                <Button
                  variant="secondary"
                  size="md"
                  disabled={locked}
                  onClick={() => {
                    setMobileSheetOpen(false);
                    triggerDecision("deny", decisionPlan.denyOptionId);
                  }}
                  className="w-full"
                >
                  拒绝
                </Button>
              ) : null}
              {decisionPlan.allowCancel ? (
                <Button
                  variant="danger"
                  size="md"
                  disabled={locked}
                  onClick={() => {
                    setMobileSheetOpen(false);
                    triggerDecision("cancel_turn");
                  }}
                  className="w-full"
                >
                  取消本轮执行
                </Button>
              ) : null}
            </div>
          </div>
        </MobileScreen>
      </>
    );
  }

  return (
    <div data-role="approval-desktop-actions" className="approval-actions approval-actions--split mt-1.5 flex items-center justify-end gap-[7px]">
      {/* 用户要求（D-Conv ⑦ & 6072e9be6 conversation.css:445,1558-1564）：PC 审批卡操作按钮统一 36px（size="md"）右对齐，
          更多按钮保持 54px 最小宽并与「拒绝」+「允许一次 | ∨（26px）」紧密排列 */}
      {splitMenuItems.length > 0 ? (
        <PopoverMenu
          items={splitMenuItems}
          side="top"
          menuLabel="更多审批操作"
          trigger={
            <Button variant="secondary" size="md" data-role="approval-more-button" disabled={locked} aria-label="更多审批操作" className="text-muted">
              <Icon name="moreHorizontal" size={16} />
            </Button>
          }
        />
      ) : null}

      {decisionPlan.allowDeny ? (
        <Button variant="secondary" size="md" disabled={locked} onClick={() => triggerDecision("deny", decisionPlan.denyOptionId)}>
          拒绝
        </Button>
      ) : null}
      {decisionPlan.allowOnce ? (
        <div data-role="approval-split-button" className="approval-split-wrap inline-flex items-stretch">
          <Button
            variant="primary"
            size="md"
            disabled={locked}
            loading={approval.status === "submitting"}
            onClick={() => triggerDecision("allow_once", decisionPlan.allowOnceOptionId)}
            className={cn(
              "approval-split-main",
              splitMenuItems.length > 0 && "rounded-r-none border-r border-r-[color-mix(in_srgb,var(--primary-text)_22%,transparent)]",
            )}
          >
            允许一次
          </Button>
          {splitMenuItems.length > 0 ? (
            <PopoverMenu
              items={splitMenuItems}
              side="top"
              menuLabel="更多审批选项"
              trigger={
                <Button
                  variant="primary"
                  size="md"
                  iconOnly
                  disabled={locked}
                  aria-label="展开更多审批选项"
                  className="approval-split-caret w-[26px] min-w-[26px] rounded-l-none border-l-0 px-0"
                >
                  {/* 对齐 6072e9be6 conversation.css:1563-1564：PC 审批拆分主按钮下拉区宽固定 26px、箭头固定 14px。 */}
                  <Icon name="chevronDown" size={14} />
                </Button>
              }
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ApprovalActionCard({
  approval,
  deckEntries,
  activeDeckIndex,
  onSelectDeckRequest,
  totalApprovalCount,
  onCollapse,
  onDecision,
  isMobile,
  readOnly,
}: {
  readonly approval: ApprovalRequestItem;
  readonly deckEntries: readonly DockDeckEntry[];
  readonly activeDeckIndex: number;
  readonly onSelectDeckRequest: (requestId: string) => void;
  readonly totalApprovalCount: number;
  readonly onCollapse: () => void;
  readonly onDecision?: (requestId: string, decision: ApprovalDecision, extra?: { readonly optionId?: string }) => void;
  readonly isMobile: boolean;
  readonly readOnly: boolean;
}) {
  const [commandExpanded, setCommandExpanded] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const locked = readOnly || approval.status === "submitting" || approval.status === "confirming";

  useEffect(() => {
    if (!isMobile && mobileSheetOpen) setMobileSheetOpen(false);
  }, [isMobile, mobileSheetOpen]);

  const decisionPlan = useMemo(() => resolveApprovalDecisionPlan(approval), [approval]);

  const splitMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const items: PopoverMenuItem[] = [];
    for (const item of decisionPlan.alwaysItems) {
      items.push({
        id: item.id,
        label: item.label,
        description: item.description,
        icon: <Icon name="shield" size={14} />,
        disabled: locked,
        onSelect: () => {
          if (item.optionId) onDecision?.(approval.id, "allow_always", { optionId: item.optionId });
          else onDecision?.(approval.id, "allow_always");
        },
      });
    }
    if (decisionPlan.allowCancel) {
      items.push({
        id: "cancel-turn",
        label: "取消本轮执行",
        description: "中断当前待审批轮次",
        icon: <Icon name="stop" size={14} />,
        danger: true,
        disabled: locked,
        onSelect: () => onDecision?.(approval.id, "cancel_turn"),
      });
    }
    return items;
  }, [approval.id, decisionPlan.allowCancel, decisionPlan.alwaysItems, locked, onDecision]);

  // 用户要求（approvals.js:412,451 & conversation.css:1336）：
  // - 网页处理 Claude 计划审批（kind === "plan"）：计划正文是 Markdown，使用界面字体与正常换行，
  //   正文最高 min(240px, 26dvh) 内部滚动，让操作按钮尽量留在 35dvh 审批区内；每个批准项对应原生编号并保留原生说明，
  //   修改意见对应原生 “Tell Claude what to change”；
  // - 网页可关闭原版终端回退菜单（只取消、不回退，确认回退只能在终端操作，关闭前二次确认避免打断终端选择）。
  const isPlanApproval = approval.kind === "plan";
  const detailText = approval.planMarkdown || approval.description || approval.reason || "";
  const showDetailText = Boolean(detailText) && (isPlanApproval || detailText.trim() !== approval.title.trim());
  const hasMultiDeck = deckEntries.length > 1;
  const safeDeckIdx = Math.max(0, Math.min(deckEntries.length - 1, activeDeckIndex));
  const identity = resolveApprovalIdentity(approval.kind);

  return (
    <section
      data-role="approval-dock-card"
      data-dock-layer="approval"
      data-approval-kind={approval.kind}
      aria-label={identity.ariaLabel}
      className="approval-card flex w-full min-w-0 flex-col overflow-hidden rounded-[20px] max-[760px]:rounded-[18px] border border-line bg-side px-3 py-2.5 max-[760px]:px-2.5 max-[760px]:py-[9px] text-fg"
    >
      {/* 对齐 6072e9be6 approval-deck-render.js:394-425 & conversation.css:826,1460-1470：
          审批卡顶部单行左侧展示精简类型图标+文字，右侧直接内联多请求 1/N 翻页控制与收起按钮，不再叠加独立多请求顶条 */}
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

          <button
            type="button"
            aria-label="收起审批卡片"
            onClick={onCollapse}
            className="approval-deck-collapse-btn elves-focus-ring inline-grid h-[26px] w-[26px] max-[760px]:h-7 max-[760px]:w-7 shrink-0 cursor-pointer place-items-center rounded-[7px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
          >
            <Icon name="chevronDown" size={14} />
          </button>
        </div>
      </div>

      {/* T-D6 & 6072e9be6 conversation.css:1458-1459：审批标题 0.92857rem font-medium、说明 0.78571rem 且与标题重复时去重，正文与命令摘要保持可选复制（select-text） */}
      <strong className="approval-title mb-1 block text-[0.92857rem] font-medium leading-[1.45] text-fg select-text">{approval.title}</strong>
      {showDetailText ? (
        isPlanApproval ? (
          <div
            data-role="approval-plan-markdown"
            className="approval-plan-body mb-1.5 max-h-[min(240px,26dvh)] overflow-y-auto rounded-[8px] border border-line bg-bg px-3 py-1.5 text-[0.85714rem] leading-[1.7] text-fg select-text"
          >
            <MarkdownView text={detailText} />
          </div>
        ) : (
          <p className="approval-reason mb-1.5 text-[0.78571rem] font-normal leading-[1.45] text-muted select-text">{detailText}</p>
        )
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
            <button
              type="button"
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

      <ApprovalActionFooter
        approval={approval}
        kindLabel={identity.ariaLabel}
        locked={locked}
        isMobile={isMobile}
        mobileSheetOpen={mobileSheetOpen}
        setMobileSheetOpen={setMobileSheetOpen}
        splitMenuItems={splitMenuItems}
        decisionPlan={decisionPlan}
        onDecision={onDecision}
      />
    </section>
  );
}

/**
 * 审批 / 提问 / MCP Elicitation 三态文档流停靠卡片（ApprovalDock）：
 * 用户确认（2026-12-06 / 2026-12-07，conversation.css:198,1424,1446 & approvals.js:214）：
 * 1) 审批/问答严格位于底部文档流 .composer-dock-stage，彻底消除悬空遮挡正文，与下方输入栏/队列保持 3px 间距；
 * 2) 问答与 MCP Elicitation 无论展开还是收起为 38px 胶囊均直接叠压在消息队列之上（零增高）；普通审核避让在消息队列上方；
 * 3) 弹窗展开时下方输入区收紧为紧凑态，点击输入框或点右上角收起按钮平滑恢复 80px 编辑区，点击输入框触发的收起在点击他处时自动恢复卡片；
 * 4) 所有降级与联动状态均通过显式属性/类名控制（不依赖 :has()，兼容旧版 Android WebView）；
 * 5) 请求出现和处理完成时由上层协议同步主侧栏与侧边标签状态（approvals.js:214），未打开主会话同样在侧栏更新提醒且不新增角标计数（approval-requests.js:37,85）。
 */
export function ApprovalDock({
  approvals,
  questions,
  elicitations = [],
  requestOrder,
  mode,
  onModeChange,
  onApproveDecision,
  onSubmitQuestion,
  onSkipQuestion,
  onCancelQuestion,
  onSubmitElicitation,
  isMobileViewport,
  readOnly = false,
  className,
}: ApprovalDockProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const isMobile = useIsMobileViewport(isMobileViewport);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [questionProgressMap, setQuestionProgressMap] = useState<Readonly<Record<string, { answered: number; total: number }>>>({});

  const resolved = useMemo(
    () => resolveActiveDockLayer(approvals, questions, null, null, elicitations, null, { selectedRequestId, requestOrder }),
    [approvals, questions, elicitations, selectedRequestId, requestOrder],
  );

  const activeQuestionId = resolved.activeQuestion?.id ?? null;
  const handleQuestionProgressChange = useCallback(
    (answered: number, total: number) => {
      if (!activeQuestionId) return;
      setQuestionProgressMap(prev => {
        const cur = prev[activeQuestionId];
        if (cur && cur.answered === answered && cur.total === total) return prev;
        return { ...prev, [activeQuestionId]: { answered, total } };
      });
    },
    [activeQuestionId],
  );

  if (resolved.layer === "none") return null;

  const isCollapsed = mode === "composer-focus" || mode === "manual-collapse";
  const activeQuestionIndex = resolved.activeQuestion
    ? Math.max(
        0,
        questions.findIndex(q => q.id === resolved.activeQuestion?.id),
      )
    : 0;
  const activeElicitationIndex = resolved.activeElicitation
    ? Math.max(
        0,
        elicitations.findIndex(e => e.id === resolved.activeElicitation?.id),
      )
    : 0;

  const questionProgress = activeQuestionId ? questionProgressMap[activeQuestionId] : undefined;
  const questionTotal = questionProgress?.total ?? resolved.activeQuestion?.questions.length ?? 0;
  const questionAnswered = questionProgress?.answered ?? 0;
  const questionCapsuleBadge =
    questionTotal > 1
      ? `已答 ${questionAnswered}/${questionTotal}`
      : resolved.deck.length > 1
        ? `${resolved.activeIndex + 1}/${resolved.deck.length}`
        : questionTotal === 1
          ? `已答 ${questionAnswered}/1`
          : "待回答";

  return (
    <div
      data-role="approval-dock"
      data-dock-mode={mode}
      data-dock-layer={resolved.layer}
      data-overlay-no-extra-height={resolved.overlaysWithoutExtraHeight ? "true" : "false"}
      className={cn("approval-area relative mb-[3px] w-full shrink-0", className)}
    >
      {isCollapsed ? (
        <CollapsedDockCapsule
          mode={mode}
          layer={resolved.layer}
          title={
            resolved.layer === "question"
              ? resolveQuestionFieldPrompt(resolved.activeQuestion?.questions[0]) || resolved.activeQuestion?.title || "需要你回答"
              : resolved.layer === "elicitation"
                ? resolved.activeElicitation?.title || "工具请求补充信息"
                : resolved.activeApproval?.title || "等待审批确认"
          }
          metaBadge={
            resolved.layer === "question"
              ? questionCapsuleBadge
              : resolved.layer === "elicitation"
                ? resolved.deck.length > 1
                  ? `${resolved.activeIndex + 1}/${resolved.deck.length}`
                  : "待填写"
                : resolved.deck.length > 1
                  ? `${resolved.activeIndex + 1}/${resolved.deck.length}`
                  : "待审批"
          }
          backgroundApprovalCount={resolved.backgroundApprovalCount}
          onExpand={() => onModeChange("card")}
        />
      ) : resolved.layer === "question" && resolved.activeQuestion ? (
        <QuestionDeckCard
          questionRequest={resolved.activeQuestion}
          allQuestions={questions}
          activeRequestIndex={activeQuestionIndex}
          onSelectRequest={setSelectedRequestId}
          deckEntries={resolved.deck}
          activeDeckIndex={resolved.activeIndex}
          onSelectDeckRequest={setSelectedRequestId}
          backgroundApprovalCount={resolved.backgroundApprovalCount}
          onCollapse={() => onModeChange("manual-collapse")}
          onSubmit={onSubmitQuestion}
          onSkip={onSkipQuestion}
          onCancel={onCancelQuestion}
          onProgressChange={handleQuestionProgressChange}
          isMobile={isMobile}
          readOnly={readOnly}
          reducedMotion={reducedMotion}
        />
      ) : resolved.layer === "elicitation" && resolved.activeElicitation ? (
        <ElicitationFormCard
          request={resolved.activeElicitation}
          allRequests={elicitations}
          activeRequestIndex={activeElicitationIndex}
          onSelectRequest={setSelectedRequestId}
          deckEntries={resolved.deck}
          activeDeckIndex={resolved.activeIndex}
          onSelectDeckRequest={setSelectedRequestId}
          backgroundApprovalCount={resolved.backgroundApprovalCount}
          onCollapse={() => onModeChange("manual-collapse")}
          onSubmit={onSubmitElicitation}
          isMobile={isMobile}
          readOnly={readOnly}
        />
      ) : resolved.layer === "approval" && resolved.activeApproval ? (
        <ApprovalActionCard
          approval={resolved.activeApproval}
          deckEntries={resolved.deck}
          activeDeckIndex={resolved.activeIndex}
          onSelectDeckRequest={setSelectedRequestId}
          totalApprovalCount={approvals.length}
          onCollapse={() => onModeChange("manual-collapse")}
          onDecision={onApproveDecision}
          isMobile={isMobile}
          readOnly={readOnly}
        />
      ) : null}
    </div>
  );
}
