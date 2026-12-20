import { Badge, Button, Icon, PopoverMenu, type PopoverMenuItem, cn, showToast } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useThemeStore } from "../../stores/themeStore";
import {
  ApprovalCardBodyDetails,
  ApprovalCardHeaderRow,
  type ApprovalDecisionExtra,
  ApprovalPendingConfirmDialog,
  BlockingReplyStatusRow,
  DockMultiRequestStrip,
  type PendingApprovalConfirm,
  renderSpecialApprovalFooter,
  resolveApprovalIdentity,
  stripRedundantQuestionPrefix,
  summarizeCollapsedDockPill,
  useIsMobileViewport,
  useSplitMenuViewportDismiss,
} from "./ApprovalActionParts";
import { type ApprovalDecisionPlan, resolveApprovalDecisionPlan } from "./approvalDecisionPlan";
import {
  APPROVAL_DOCK_COLLAPSED_HEIGHT_PX,
  APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX,
  type ApprovalDecision,
  type ApprovalDockMode,
  type ApprovalRequestItem,
  type DockDeckEntry,
  type ElicitationRequestItem,
  type ElicitationSubmissionPayload,
  type QuestionRequestItem,
  resolveAcceptForSessionConfirmCopy,
  resolveActiveDockLayer,
} from "./approvalElicitationModel";
import { ElicitationFormCard } from "./ElicitationFormCard";
import { QuestionDeckCard, type QuestionSubmissionPayload } from "./QuestionDeckCard";

export type { ApprovalDecisionExtra, QuestionSubmissionPayload };

type ApproveDecisionHandler = (requestId: string, decision: ApprovalDecision, extra?: ApprovalDecisionExtra) => void;

export interface ApprovalDockProps {
  readonly approvals: readonly ApprovalRequestItem[];
  readonly questions: readonly QuestionRequestItem[];
  readonly elicitations?: readonly ElicitationRequestItem[];
  readonly requestOrder?: readonly string[];
  readonly mode: ApprovalDockMode;
  readonly onModeChange: (nextMode: ApprovalDockMode) => void;
  readonly onApproveDecision?: ApproveDecisionHandler;
  readonly onSubmitQuestion?: (payload: QuestionSubmissionPayload) => void;
  readonly onSkipQuestion?: (requestId: string) => void;
  readonly onCancelQuestion?: (requestId: string, kind: "cancel" | "deny") => void;
  readonly onCheckAsyncReceipt?: (requestId: string) => void;
  readonly onUnlockAsyncReceipt?: (requestId: string) => void;
  readonly onSubmitElicitation?: (payload: ElicitationSubmissionPayload) => void;
  /** 按 6072e9be6 恢复（LP-0235）：阻塞审批未知态「核对状态」回调，缺省时复用主会话 reloadThread */
  readonly onCheckBlockingStatus?: () => void | Promise<void>;
  /** 允许调用方在测试或移动端容器内显式覆写窄屏判定（默认监听 <= 760px） */
  readonly isMobileViewport?: boolean;
  readonly readOnly?: boolean;
  readonly backendOnline?: boolean;
  readonly className?: string;
}

type CollapsedDockCapsuleProps = ReturnType<typeof summarizeCollapsedDockPill> & {
  readonly mode: ApprovalDockMode;
  readonly layer: "question" | "elicitation" | "approval";
  readonly backgroundApprovalCount: number;
  readonly onExpand: () => void;
};

function CollapsedDockCapsule({ mode, layer, prefix, ariaPrefix, title, countBadge, metaBadge, backgroundApprovalCount, onExpand }: CollapsedDockCapsuleProps) {
  const isPromptLike = layer === "question" || layer === "elicitation";
  const displayTitle = isPromptLike ? stripRedundantQuestionPrefix(title) : title;
  return (
    // 用户要求（T-D6 & OPT-023 3.7 节 & conversation.css:1424,1446）：
    // - 收起态固定高 38px，与下方编辑框/队列保持 3px 间距；
    // - 折叠胶囊入口仅禁选操作按钮标签（select-none），去除冗余“待回答：”前缀，
    //   展示状态圆点 + 题干摘要 + 已答进度/项数 + 右侧「展开」按钮；展开正文、命令摘要与参数保持可选。
    // 按 6072e9be6 恢复（LP-0442）：旧位置 assets/harness/features/approval-deck-render.js:93-162
    <div
      role="button"
      tabIndex={0}
      data-role="approval-dock-capsule"
      data-dock-mode={mode}
      data-dock-layer={layer}
      aria-label={`展开${ariaPrefix}${displayTitle}`}
      onClick={onExpand}
      onKeyDown={event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onExpand();
        }
      }}
      style={{ height: `${APPROVAL_DOCK_COLLAPSED_HEIGHT_PX}px` }}
      className={cn(
        "approval-collapsed-pill elves-focus-ring flex w-full min-w-0 items-center justify-between gap-2 rounded-[10px] border border-line bg-composer px-3",
        "h-[38px] min-h-[38px] max-h-[38px] text-left text-[length:var(--control-font-size-md,13px)] text-fg",
        "cursor-pointer select-none [-webkit-user-select:none] transition-colors duration-150 hover:bg-composer-hover motion-reduce:transition-none",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-full", isPromptLike ? "bg-info" : "bg-warning-text")} />
        {countBadge ? (
          <Badge variant="info" size="sm" className="approval-collapsed-count">
            {countBadge}
          </Badge>
        ) : null}
        <span className="approval-collapsed-text min-w-0 flex-1 truncate font-medium">{`${prefix}${displayTitle}`}</span>
        {metaBadge ? (
          <Badge variant="warning" size="sm" className="approval-collapsed-badge">
            {metaBadge}
          </Badge>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {isPromptLike && backgroundApprovalCount > 0 ? (
          <Badge variant="neutral" size="sm">
            另有 {backgroundApprovalCount} 项审批
          </Badge>
        ) : null}
        <button
          type="button"
          aria-label="展开卡片"
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            onExpand();
          }}
          className="approval-collapsed-expand inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[length:var(--menu-description-font-size,11px)] font-medium text-accent-text"
        >
          <span>展开</span>
          {/* 对齐 6072e9be6 conversation.css:1555：收起态展开胶囊箭头固定 13px。 */}
          <Icon name="chevronDown" size={13} className="rotate-180 text-muted" />
        </button>
      </span>
    </div>
  );
}

interface SecondaryApprovalOption {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly danger?: boolean;
  readonly onPick: () => void;
}

function ApprovalActionFooter({
  approval,
  locked,
  isMobile,
  mobileSheetOpen,
  setMobileSheetOpen,
  splitMenuOpen,
  setSplitMenuOpen,
  splitMenuItems,
  secondaryOptions,
  decisionPlan,
  onDecision,
}: {
  readonly approval: ApprovalRequestItem;
  readonly locked: boolean;
  readonly isMobile: boolean;
  readonly mobileSheetOpen: boolean;
  readonly setMobileSheetOpen: (open: boolean) => void;
  readonly splitMenuOpen: boolean;
  readonly setSplitMenuOpen: (open: boolean) => void;
  readonly splitMenuItems: PopoverMenuItem[];
  readonly secondaryOptions: readonly SecondaryApprovalOption[];
  readonly decisionPlan: ApprovalDecisionPlan;
  readonly onDecision?: ApproveDecisionHandler;
}) {
  const caretBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileMoreBtnRef = useRef<HTMLButtonElement | null>(null);

  const triggerDecision = (decision: ApprovalDecision, optionId?: string) => {
    if (optionId) onDecision?.(approval.id, decision, { optionId });
    else onDecision?.(approval.id, decision);
  };

  const closeMobileSheet = useCallback(
    (restoreFocus: boolean) => {
      setMobileSheetOpen(false);
      if (restoreFocus) {
        requestAnimationFrame(() => {
          const btn = mobileMoreBtnRef.current;
          if (btn?.isConnected && !btn.disabled) btn.focus({ preventScroll: true });
        });
      }
    },
    [setMobileSheetOpen],
  );

  // 按 6072e9be6 恢复（LP-0446）：旧位置 assets/harness/features/approval-deck-render.js:978-994,1056-1078
  // PC 拆分菜单在卡片滚动裁切触发器或跨 760px 断点时自动关闭；手机底部操作表兼容 Android elves-native-back 返回键关闭并回焦。
  useSplitMenuViewportDismiss(splitMenuOpen, isMobile, caretBtnRef, setSplitMenuOpen);

  useEffect(() => {
    if (!mobileSheetOpen || typeof window === "undefined") return;
    const onNativeBack = (event: Event) => {
      if (event.defaultPrevented) return;
      if (typeof document !== "undefined" && document.querySelector?.("dialog[open]")) return;
      event.preventDefault();
      event.stopImmediatePropagation?.();
      closeMobileSheet(true);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMobileSheet(true);
      }
    };
    window.addEventListener("elves-native-back", onNativeBack, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("elves-native-back", onNativeBack, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [closeMobileSheet, mobileSheetOpen]);

  // 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:557
  const hasAnyCommandDecision = decisionPlan.allowOnce || decisionPlan.allowDeny || decisionPlan.alwaysItems.length > 0 || decisionPlan.allowCancel;
  if (!hasAnyCommandDecision) {
    return <small className="muted mt-1 block text-[0.78571rem] text-muted select-text">当前服务暂不支持此请求的审批方式。</small>;
  }

  // 对齐 6072e9be6 conversation.css:1613-1615：手机端「拒绝」与「允许一次」按 1 : 1.35 弹性比例分布；PC 端拆分按钮在存在更多选项时取消右侧圆角。
  const denyButton = decisionPlan.allowDeny ? (
    <Button
      variant="secondary"
      size="md"
      disabled={locked}
      onClick={() => triggerDecision("deny", decisionPlan.denyOptionId)}
      className={isMobile ? "approval-split-decline h-[34px] min-h-[34px] min-w-0 flex-[1_1_0]" : undefined}
    >
      拒绝
    </Button>
  ) : null;

  const allowOnceButton = decisionPlan.allowOnce ? (
    <Button
      variant="primary"
      size="md"
      disabled={locked}
      loading={approval.status === "submitting"}
      onClick={() => triggerDecision("allow_once", decisionPlan.allowOnceOptionId)}
      className={
        isMobile
          ? "approval-split-main h-[34px] min-h-[34px] min-w-0 flex-[1.35_1_0]"
          : cn("approval-split-main", splitMenuItems.length > 0 && "rounded-r-none border-r border-r-[color-mix(in_srgb,var(--primary-text)_22%,transparent)]")
      }
    >
      允许一次
    </Button>
  ) : null;

  if (isMobile) {
    const mobileSheetContent =
      mobileSheetOpen && typeof document !== "undefined" && document.body
        ? createPortal(
            <div
              data-role="approval-mobile-sheet-backdrop"
              className="approval-mobile-sheet-backdrop fixed inset-0 z-[240] flex items-end bg-black/45 p-2"
              onClick={event => {
                if (event.target === event.currentTarget) closeMobileSheet(false);
              }}
            >
              <div
                role="dialog"
                aria-modal="true"
                aria-label="更多审批选项"
                className="approval-mobile-sheet flex w-full flex-col gap-2 rounded-[16px] border border-line bg-side p-3 text-fg shadow-xl"
              >
                <div className="approval-mobile-sheet-title px-1 text-[0.85714rem] font-semibold text-fg">更多审批选项</div>
                <div className="approval-mobile-sheet-list flex flex-col gap-1.5">
                  {secondaryOptions.map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitem"
                      disabled={locked}
                      onClick={() => {
                        setMobileSheetOpen(false);
                        opt.onPick();
                      }}
                      className={cn(
                        "approval-mobile-sheet-opt elves-focus-ring flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-[10px] border border-line bg-bg px-3 py-2 text-left transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50",
                        opt.danger && "is-danger text-danger-text",
                      )}
                    >
                      <span className="approval-split-item-title text-[0.89286rem] font-medium">{opt.label}</span>
                      {opt.description ? <span className="approval-split-item-desc text-[0.75rem] text-muted">{opt.description}</span> : null}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => closeMobileSheet(true)}
                  className="ui-button ui-button--secondary ui-button--md approval-mobile-sheet-cancel elves-focus-ring mt-1 h-9 w-full cursor-pointer rounded-[10px] border border-line bg-control text-[0.89286rem] font-medium text-fg hover:bg-hover"
                >
                  取消
                </button>
              </div>
            </div>,
            document.body,
          )
        : null;

    return (
      <>
        <div
          data-role="approval-mobile-bar"
          style={{ height: `${APPROVAL_DOCK_MOBILE_ACTION_HEIGHT_PX}px` }}
          className="approval-actions approval-actions--split mt-1.5 flex h-[34px] items-center gap-[7px]"
        >
          {secondaryOptions.length > 0 ? (
            <Button
              ref={mobileMoreBtnRef}
              variant="secondary"
              size="sm"
              compact
              aria-label="更多审批选项"
              disabled={locked}
              onClick={() => setMobileSheetOpen(true)}
              className="approval-mobile-more-btn h-[34px] min-h-[34px] w-[34px] min-w-[34px] px-0 text-muted"
            >
              <Icon name="moreHorizontal" size={16} />
            </Button>
          ) : null}
          {denyButton}
          {allowOnceButton}
        </div>
        {mobileSheetContent}
      </>
    );
  }

  return (
    <div data-role="approval-desktop-actions" className="approval-actions approval-actions--split mt-1.5 flex items-center justify-end gap-[7px]">
      {/* 按 6072e9be6 恢复（LP-0446）：旧位置 assets/harness/features/approval-deck-render.js:893-927
          PC 端仅渲染「拒绝」+「允许一次 | ▾」拆分主按钮，不重复渲染左侧「⋯」触发器。 */}
      {denyButton}
      {decisionPlan.allowOnce ? (
        <div data-role="approval-split-button" className="approval-split-wrap inline-flex items-stretch">
          {allowOnceButton}
          {splitMenuItems.length > 0 ? (
            <PopoverMenu
              items={splitMenuItems}
              side="top"
              open={splitMenuOpen}
              onOpenChange={setSplitMenuOpen}
              menuLabel="更多审批选项"
              trigger={
                <Button
                  ref={caretBtnRef}
                  variant="primary"
                  size="md"
                  iconOnly
                  disabled={locked}
                  aria-label="更多审批选项"
                  className="approval-split-caret primary w-[26px] min-w-[26px] rounded-l-none border-l-0 px-0"
                >
                  {/* 对齐 6072e9be6 conversation.css:1563-1564：PC 审批拆分主按钮下拉区宽固定 26px、箭头固定 14px。 */}
                  <Icon name="chevronDown" size={14} />
                </Button>
              }
            />
          ) : null}
        </div>
      ) : splitMenuItems.length > 0 ? (
        <PopoverMenu
          items={splitMenuItems}
          side="top"
          open={splitMenuOpen}
          onOpenChange={setSplitMenuOpen}
          menuLabel="更多审批选项"
          trigger={
            <Button ref={caretBtnRef} variant="secondary" size="md" disabled={locked} aria-label="更多审批选项">
              更多审批选项
            </Button>
          }
        />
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
  onCheckBlockingStatus,
  isMobile,
  readOnly,
  backendOnline,
}: {
  readonly approval: ApprovalRequestItem;
  readonly deckEntries: readonly DockDeckEntry[];
  readonly activeDeckIndex: number;
  readonly onSelectDeckRequest: (requestId: string) => void;
  readonly totalApprovalCount: number;
  readonly onCollapse: () => void;
  readonly onDecision?: ApproveDecisionHandler;
  readonly onCheckBlockingStatus?: () => void | Promise<void>;
  readonly isMobile: boolean;
  readonly readOnly: boolean;
  readonly backendOnline: boolean;
}) {
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  const [planFeedbackDrafts, setPlanFeedbackDrafts] = useState<Readonly<Record<string, string>>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingApprovalConfirm | null>(null);
  const locked = readOnly || !backendOnline || approval.status === "submitting" || approval.status === "confirming";

  useEffect(() => {
    if (!isMobile || locked) setMobileSheetOpen(false);
    if (isMobile || locked) setSplitMenuOpen(false);
  }, [isMobile, locked]);

  const decisionPlan = useMemo(() => resolveApprovalDecisionPlan(approval), [approval]);

  // 按 6072e9be6 恢复（LP-0458）：旧位置 assets/harness/features/approvals.js:514-525
  // 「本会话允许」提交前统一弹出二次确认，确认后复检非只读、在线与未锁定状态再提交。
  const requestAcceptForSession = useCallback(
    (optionId?: string, scopeHint?: string) => {
      if (locked || readOnly || !backendOnline) return;
      const copy = resolveAcceptForSessionConfirmCopy(scopeHint);
      setPendingConfirm({
        title: copy.title,
        description: copy.description,
        confirmLabel: copy.confirmLabel,
        tone: "warning",
        onConfirm: () => {
          if (readOnly || !backendOnline) return;
          if (optionId) onDecision?.(approval.id, "allow_always", { optionId });
          else onDecision?.(approval.id, "allow_always");
        },
      });
    },
    [approval.id, backendOnline, locked, onDecision, readOnly],
  );

  const secondaryOptions = useMemo<SecondaryApprovalOption[]>(() => {
    const list: SecondaryApprovalOption[] = [];
    for (const item of decisionPlan.alwaysItems) {
      const normalizedLabel = item.label === "始终允许（本会话）" ? "本会话允许" : item.label;
      const rawNativeScope = item.optionId && item.description && item.description !== "本次会话内同类操作自动通过" ? item.description : "";
      list.push({
        id: item.id,
        label: normalizedLabel,
        description: "允许此会话后续同类操作（提交前需二次确认）",
        onPick: () => requestAcceptForSession(item.optionId, rawNativeScope),
      });
    }
    if (decisionPlan.allowCancel) {
      list.push({
        id: "cancel-turn",
        label: "取消本轮",
        description: "拒绝并中止当前执行轮次",
        danger: true,
        onPick: () => onDecision?.(approval.id, "cancel_turn"),
      });
    }
    return list;
  }, [approval.id, decisionPlan.allowCancel, decisionPlan.alwaysItems, onDecision, requestAcceptForSession]);

  const splitMenuItems = useMemo<PopoverMenuItem[]>(() => {
    return secondaryOptions.map(opt => ({
      id: opt.id,
      label: opt.label,
      description: opt.description,
      icon: <Icon name={opt.danger ? "stop" : "shield"} size={14} />,
      danger: opt.danger,
      disabled: locked,
      onSelect: opt.onPick,
    }));
  }, [locked, secondaryOptions]);

  // 用户要求（approvals.js:412,451 & conversation.css:1336）：
  // - 网页处理 Claude 计划审批（kind === "plan"）：计划正文是 Markdown，使用界面字体与正常换行，
  //   正文最高 min(240px, 26dvh) 内部滚动，让操作按钮尽量留在 35dvh 审批区内；每个批准项对应原生编号并保留原生说明，
  //   修改意见对应原生 “Tell Claude what to change”；
  // - 网页可关闭原版终端回退菜单（只取消、不回退，确认回退只能在终端操作，关闭前二次确认避免打断终端选择）。
  const deckTotal = Math.max(1, deckEntries.length);
  const safeDeckIdx = Math.max(0, Math.min(deckTotal - 1, activeDeckIndex));
  const identity = resolveApprovalIdentity(approval.kind);
  // 按 6072e9be6 恢复（LP-0455）：旧位置 assets/harness/features/approvals.js:312,320
  const cardAriaLabel = `第 ${safeDeckIdx + 1} 项待处理请求，共 ${deckTotal} 项`;
  const planFeedbackValue = planFeedbackDrafts[approval.id] ?? "";
  const specialFooter = renderSpecialApprovalFooter({
    approval,
    locked,
    readOnly,
    backendOnline,
    planFeedbackValue,
    onPlanFeedbackChange: nextVal => setPlanFeedbackDrafts(prev => ({ ...prev, [approval.id]: nextVal })),
    onRequestConfirm: setPendingConfirm,
    onDecision,
  });

  return (
    <section
      data-role="approval-dock-card"
      data-dock-layer="approval"
      data-approval-kind={approval.kind}
      aria-label={cardAriaLabel}
      className="approval-card flex max-h-[min(360px,46dvh,var(--approval-available-height,46dvh))] w-full min-w-0 flex-col overflow-y-auto rounded-[20px] border border-line bg-side px-3 py-2.5 text-fg max-[760px]:max-h-[min(300px,44dvh,var(--approval-available-height,44dvh))] max-[760px]:rounded-[18px] max-[760px]:px-2.5 max-[760px]:py-[9px]"
    >
      <ApprovalCardHeaderRow
        approval={approval}
        identity={identity}
        deckEntries={deckEntries}
        safeDeckIdx={safeDeckIdx}
        totalApprovalCount={totalApprovalCount}
        onSelectDeckRequest={onSelectDeckRequest}
        onCollapse={onCollapse}
      />

      <ApprovalCardBodyDetails approval={approval} />

      {specialFooter !== undefined ? (
        specialFooter
      ) : (
        <ApprovalActionFooter
          approval={approval}
          locked={locked}
          isMobile={isMobile}
          mobileSheetOpen={mobileSheetOpen}
          setMobileSheetOpen={setMobileSheetOpen}
          splitMenuOpen={splitMenuOpen}
          setSplitMenuOpen={setSplitMenuOpen}
          splitMenuItems={splitMenuItems}
          secondaryOptions={secondaryOptions}
          decisionPlan={decisionPlan}
          onDecision={onDecision}
        />
      )}

      {/* 按 6072e9be6 恢复（LP-0235）：旧位置 assets/harness/features/approval-state.js:320-342，等待期仅锁控件不显状态条，确实未知（confirming）才增加核对入口 */}
      {approval.status === "confirming" ? (
        onCheckBlockingStatus ? (
          <div data-role="blocking-approval-status" className="remote-approval-reply-status mt-1.5 flex items-center gap-2">
            <small className="muted text-[0.78571rem] text-muted select-text">正在确认操作结果。</small>
            <Button
              variant="text"
              size="sm"
              aria-label="重新读取原生待处理状态"
              disabled={!backendOnline}
              onClick={() =>
                void Promise.resolve(onCheckBlockingStatus()).catch((err: unknown) =>
                  showToast(err instanceof Error && err.message ? err.message : String(err || "核对状态失败"), { variant: "error" }),
                )
              }
            >
              核对状态
            </Button>
          </div>
        ) : (
          <BlockingReplyStatusRow backendOnline={backendOnline} />
        )
      ) : null}

      {!readOnly && !backendOnline ? (
        /* 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:794 */
        <small className="muted mt-1 block text-[0.78571rem] text-muted select-text">连接恢复后可以处理此请求。</small>
      ) : null}

      <ApprovalPendingConfirmDialog pendingConfirm={pendingConfirm} onClear={() => setPendingConfirm(null)} />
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
  onCheckAsyncReceipt,
  onUnlockAsyncReceipt,
  onSubmitElicitation,
  onCheckBlockingStatus,
  isMobileViewport,
  readOnly = false,
  backendOnline = true,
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
  const collapsedSummary = summarizeCollapsedDockPill({
    layer: resolved.layer,
    activeQuestion: resolved.activeQuestion,
    activeElicitation: resolved.activeElicitation,
    activeApproval: resolved.activeApproval,
    questionAnswered,
    questionTotal,
    activeIndex: resolved.activeIndex,
    deckLength: resolved.deck.length,
  });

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
          prefix={collapsedSummary.prefix}
          ariaPrefix={collapsedSummary.ariaPrefix}
          title={collapsedSummary.title}
          countBadge={collapsedSummary.countBadge}
          metaBadge={collapsedSummary.metaBadge}
          backgroundApprovalCount={resolved.backgroundApprovalCount}
          onExpand={() => onModeChange("card")}
        />
      ) : (
        <>
          {/* 按 6072e9be6 恢复（LP-0442）：并发多请求切换条提升至展开态外层，问答/表单/审批三类卡片切换时保持 tablist 原位不卸载。 */}
          {resolved.deck.length > 1 ? (
            <DockMultiRequestStrip
              deckEntries={resolved.deck}
              activeDeckIndex={resolved.activeIndex}
              onSelectDeckRequest={setSelectedRequestId}
              className="mb-1 rounded-[12px] border border-line bg-side"
            />
          ) : null}
          {resolved.layer === "question" && resolved.activeQuestion ? (
            <QuestionDeckCard
              questionRequest={resolved.activeQuestion}
              allQuestions={questions}
              activeRequestIndex={activeQuestionIndex}
              onSelectRequest={setSelectedRequestId}
              deckEntries={resolved.deck}
              activeDeckIndex={resolved.activeIndex}
              onSelectDeckRequest={setSelectedRequestId}
              hideMultiStrip={resolved.deck.length > 1}
              backgroundApprovalCount={resolved.backgroundApprovalCount}
              onCollapse={() => onModeChange("manual-collapse")}
              onSubmit={onSubmitQuestion}
              onSkip={onSkipQuestion}
              onCancel={onCancelQuestion}
              onCheckAsyncReceipt={onCheckAsyncReceipt}
              onUnlockAsyncReceipt={onUnlockAsyncReceipt}
              onProgressChange={handleQuestionProgressChange}
              isMobile={isMobile}
              readOnly={readOnly}
              backendOnline={backendOnline}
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
              hideMultiStrip={resolved.deck.length > 1}
              backgroundApprovalCount={resolved.backgroundApprovalCount}
              onCollapse={() => onModeChange("manual-collapse")}
              onSubmit={onSubmitElicitation}
              isMobile={isMobile}
              readOnly={readOnly}
              backendOnline={backendOnline}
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
              onCheckBlockingStatus={onCheckBlockingStatus}
              isMobile={isMobile}
              readOnly={readOnly}
              backendOnline={backendOnline}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
