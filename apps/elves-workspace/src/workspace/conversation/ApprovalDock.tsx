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
import { type ApprovalDecisionPlan, type ApprovalTrackOption, resolveApprovalDecisionPlan } from "./approvalDecisionPlan";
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
  /** 允许调用方在测试或移动端容器内显式覆写窄屏判定（默认委托 deviceSurface.ts 单一真源） */
  readonly isMobileViewport?: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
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

function resolveTrackOptionIcon(opt: ApprovalTrackOption): "check" | "shield" | "pin" | "errorCircle" | "stop" {
  if (opt.track === "allow") {
    if (opt.scope === "persist") return "pin";
    if (opt.scope === "session") return "shield";
    return "check";
  }
  return opt.scope === "cancel" ? "stop" : "errorCircle";
}

function ApprovalActionFooter({
  approval,
  locked,
  isMobile,
  mobileSheetOpen,
  setMobileSheetOpen,
  allowMenuOpen,
  setAllowMenuOpen,
  denyMenuOpen,
  setDenyMenuOpen,
  decisionPlan,
  onDecision,
}: {
  readonly approval: ApprovalRequestItem;
  readonly locked: boolean;
  readonly isMobile: boolean;
  readonly mobileSheetOpen: boolean;
  readonly setMobileSheetOpen: (open: boolean) => void;
  readonly allowMenuOpen: boolean;
  readonly setAllowMenuOpen: (open: boolean) => void;
  readonly denyMenuOpen: boolean;
  readonly setDenyMenuOpen: (open: boolean) => void;
  readonly decisionPlan: ApprovalDecisionPlan;
  readonly onDecision?: ApproveDecisionHandler;
}) {
  const allowCaretBtnRef = useRef<HTMLButtonElement | null>(null);
  const denyCaretBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const sheetBackdropPointerDownRef = useRef(false);

  // OPT-020（2026-12-24 定稿）：全部允许（含会话与持久写盘）及拒绝/持久拒绝/取消本轮均免二次确认，点击一步直接提交。
  const pickOption = useCallback(
    (opt: ApprovalTrackOption) => {
      if (locked) return;
      if (opt.optionId) onDecision?.(approval.id, opt.decision, { optionId: opt.optionId });
      else onDecision?.(approval.id, opt.decision);
    },
    [approval.id, locked, onDecision],
  );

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

  // 按 6072e9be6 恢复（LP-0446）：PC 拆分菜单在卡片滚动裁切触发器或跨 760px 断点时自动关闭；
  // 手机底部操作表兼容 Android elves-native-back 返回键关闭并回焦。
  useSplitMenuViewportDismiss(allowMenuOpen, isMobile, allowCaretBtnRef, setAllowMenuOpen);
  useSplitMenuViewportDismiss(denyMenuOpen, isMobile, denyCaretBtnRef, setDenyMenuOpen);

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

  const resolveOptionTooltip = (opt: ApprovalTrackOption): string | undefined => opt.title ?? (opt.label.length > 28 ? opt.label : undefined);

  const allowMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const items: PopoverMenuItem[] = [];
    for (const opt of decisionPlan.secondaryAllowSession) {
      items.push({
        id: opt.id,
        label: opt.label,
        title: resolveOptionTooltip(opt),
        description: opt.description,
        group: "本次会话",
        icon: <Icon name={resolveTrackOptionIcon(opt)} size={14} />,
        disabled: locked,
        onSelect: () => pickOption(opt),
      });
    }
    for (const opt of decisionPlan.secondaryAllowPersist) {
      items.push({
        id: opt.id,
        label: opt.label,
        title: resolveOptionTooltip(opt),
        description: opt.description,
        group: "持久生效",
        icon: <Icon name={resolveTrackOptionIcon(opt)} size={14} />,
        disabled: locked,
        onSelect: () => pickOption(opt),
      });
    }
    return items;
  }, [decisionPlan.secondaryAllowPersist, decisionPlan.secondaryAllowSession, locked, pickOption]);

  const denyMenuItems = useMemo<PopoverMenuItem[]>(() => {
    return decisionPlan.secondaryDeny.map(opt => ({
      id: opt.id,
      label: opt.label,
      title: resolveOptionTooltip(opt),
      description: opt.description,
      icon: <Icon name={resolveTrackOptionIcon(opt)} size={14} />,
      danger: opt.danger,
      disabled: locked,
      onSelect: () => pickOption(opt),
    }));
  }, [decisionPlan.secondaryDeny, locked, pickOption]);

  const mobileSheetGroups = useMemo(() => {
    const groups: Array<{ readonly label: string; readonly items: readonly ApprovalTrackOption[] }> = [];
    if (decisionPlan.secondaryAllowSession.length > 0) {
      groups.push({ label: "本次会话", items: decisionPlan.secondaryAllowSession });
    }
    if (decisionPlan.secondaryAllowPersist.length > 0) {
      groups.push({ label: "持久生效", items: decisionPlan.secondaryAllowPersist });
    }
    if (decisionPlan.secondaryDeny.length > 0) {
      groups.push({ label: "拒绝与中止", items: decisionPlan.secondaryDeny });
    }
    return groups;
  }, [decisionPlan.secondaryAllowPersist, decisionPlan.secondaryAllowSession, decisionPlan.secondaryDeny]);

  if (!decisionPlan.hasAnyAction) {
    return <small className="muted mt-1 block text-[0.78571rem] text-muted select-text">当前服务暂不支持此请求的审批方式。</small>;
  }

  const defaultToNo = approval.defaultToNo === true;
  const allowVariant = defaultToNo ? "secondary" : "primary";
  const allowDividerCls = defaultToNo ? "border-r border-r-line" : "border-r border-r-[color-mix(in_srgb,var(--primary-text)_22%,transparent)]";
  const denyEmphasisCls = defaultToNo ? "border-[color-mix(in_srgb,var(--text)_42%,var(--line))]" : undefined;

  if (isMobile) {
    const mobileSheetContent =
      mobileSheetOpen && typeof document !== "undefined" && document.body
        ? createPortal(
            <div
              data-role="approval-mobile-sheet-backdrop"
              className="approval-mobile-sheet-backdrop fixed inset-0 z-[var(--z-modal,500)] flex items-end bg-black/45 p-0"
              onPointerDown={event => {
                // DESIGN.md 第 88 条：仅当指针按下与释放都落在遮罩自身且期间未进入操作表内容区时才允许关闭。
                sheetBackdropPointerDownRef.current = event.target === event.currentTarget;
              }}
              onPointerCancel={() => {
                sheetBackdropPointerDownRef.current = false;
              }}
              onClick={event => {
                const startedOnBackdrop = sheetBackdropPointerDownRef.current;
                sheetBackdropPointerDownRef.current = false;
                if (startedOnBackdrop && event.target === event.currentTarget) closeMobileSheet(false);
              }}
            >
              {/* OPT-020（2026-12-24 定稿）：手机端底部操作表采用顶部抓手条 + 按作用域分组圆角卡片（1px 细分割线、>=46px 触控行高、单层内滚） */}
              <div
                role="dialog"
                aria-modal="true"
                aria-label="更多审批选项"
                className="approval-mobile-sheet flex max-h-[78vh] max-h-[78dvh] w-full flex-col gap-2 rounded-t-[18px] border-t border-line bg-side px-3 pt-2 pb-3 text-fg shadow-xl"
              >
                <div aria-hidden="true" className="mx-auto h-1 w-[34px] shrink-0 rounded-full bg-muted/35" />
                <div className="approval-mobile-sheet-title shrink-0 px-0.5 text-[0.92857rem] font-semibold text-fg">更多审批选项</div>
                <div className="approval-mobile-sheet-list flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
                  {mobileSheetGroups.map(group => (
                    <div key={group.label} className="flex flex-col gap-1">
                      <div className="px-1 text-[0.78571rem] text-muted">{group.label}</div>
                      <div className="flex flex-col overflow-hidden rounded-[12px] border border-line bg-bg">
                        {group.items.map((opt, idx) => (
                          <button
                            key={opt.id}
                            type="button"
                            role="menuitem"
                            title={resolveOptionTooltip(opt)}
                            disabled={locked}
                            onClick={() => {
                              setMobileSheetOpen(false);
                              pickOption(opt);
                            }}
                            className={cn(
                              "approval-mobile-sheet-opt elves-focus-ring flex min-h-[46px] w-full cursor-pointer items-start gap-2.5 border-0 bg-transparent px-3 py-2 text-left transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50",
                              idx > 0 && "border-t border-line",
                              opt.danger && "is-danger text-danger-text",
                            )}
                          >
                            <span
                              className={cn(
                                "mt-0.5 inline-flex h-[18px] w-4 shrink-0 items-center justify-center",
                                opt.danger ? "text-danger-text" : "text-muted",
                              )}
                            >
                              <Icon name={resolveTrackOptionIcon(opt)} size={14} />
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="approval-split-item-title truncate text-[0.92857rem] font-medium leading-[1.35]">{opt.label}</span>
                              {opt.description ? (
                                <span className="approval-split-item-desc truncate text-[0.78571rem] leading-[1.35] text-muted">{opt.description}</span>
                              ) : null}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => closeMobileSheet(true)}
                  className="ui-button ui-button--secondary ui-button--md approval-mobile-sheet-cancel elves-focus-ring mt-0.5 h-9 w-full shrink-0 cursor-pointer rounded-[10px] border border-line bg-control text-[0.92857rem] font-medium text-fg hover:bg-hover"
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
          className="approval-actions approval-actions--split flex h-[34px] items-center gap-[7px]"
        >
          {mobileSheetGroups.length > 0 ? (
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
          {decisionPlan.primaryDeny ? (
            <Button
              variant="secondary"
              size="md"
              disabled={locked}
              onClick={() => pickOption(decisionPlan.primaryDeny!)}
              className={cn("approval-split-decline h-[34px] min-h-[34px] min-w-0 flex-[1_1_0]", denyEmphasisCls)}
            >
              {decisionPlan.primaryDeny.label}
            </Button>
          ) : null}
          {decisionPlan.primaryAllow ? (
            <Button
              variant={allowVariant}
              size="md"
              disabled={locked}
              loading={approval.status === "submitting"}
              onClick={() => pickOption(decisionPlan.primaryAllow!)}
              className="approval-split-main h-[34px] min-h-[34px] min-w-0 flex-[1.35_1_0]"
            >
              {decisionPlan.primaryAllow.label}
            </Button>
          ) : null}
        </div>
        {mobileSheetContent}
      </>
    );
  }

  // OPT-020（2026-12-24 定稿）：PC 端双轨语义拆分：
  // 左侧「拒绝 ▾」承接拒绝 / 始终拒绝 / 取消本轮，右侧「允许 ▾」按本次会话 / 持久生效分组；无扩展项自动隐藏箭头。
  return (
    <div data-role="approval-desktop-actions" className="approval-actions approval-actions--split flex items-center justify-end gap-[7px]">
      {decisionPlan.primaryDeny ? (
        denyMenuItems.length > 0 ? (
          <div data-role="approval-deny-split-button" className="approval-split-wrap inline-flex items-stretch">
            <Button
              variant="secondary"
              size="md"
              disabled={locked}
              onClick={() => pickOption(decisionPlan.primaryDeny!)}
              className={cn("approval-split-decline rounded-r-none border-r border-r-line", denyEmphasisCls)}
            >
              {decisionPlan.primaryDeny.label}
            </Button>
            <PopoverMenu
              items={denyMenuItems}
              side="top"
              popupAutoWidth
              menuMinWidth={230}
              menuMaxWidth={350}
              open={denyMenuOpen}
              onOpenChange={open => {
                setDenyMenuOpen(open);
                if (open) setAllowMenuOpen(false);
              }}
              menuLabel="更多拒绝选项"
              trigger={
                <Button
                  ref={denyCaretBtnRef}
                  variant="secondary"
                  size="md"
                  iconOnly
                  disabled={locked}
                  aria-label="更多拒绝选项"
                  className={cn("approval-split-caret w-[26px] min-w-[26px] rounded-l-none border-l-0 px-0", denyEmphasisCls)}
                >
                  <Icon name="chevronDown" size={14} />
                </Button>
              }
            />
          </div>
        ) : (
          <Button
            variant="secondary"
            size="md"
            disabled={locked}
            onClick={() => pickOption(decisionPlan.primaryDeny!)}
            className={cn("approval-split-decline", denyEmphasisCls)}
          >
            {decisionPlan.primaryDeny.label}
          </Button>
        )
      ) : null}

      {decisionPlan.primaryAllow ? (
        allowMenuItems.length > 0 ? (
          <div data-role="approval-split-button" className="approval-split-wrap inline-flex items-stretch">
            <Button
              variant={allowVariant}
              size="md"
              disabled={locked}
              loading={approval.status === "submitting"}
              onClick={() => pickOption(decisionPlan.primaryAllow!)}
              className={cn("approval-split-main rounded-r-none", allowDividerCls)}
            >
              {decisionPlan.primaryAllow.label}
            </Button>
            <PopoverMenu
              items={allowMenuItems}
              side="top"
              popupAutoWidth
              menuMinWidth={230}
              menuMaxWidth={350}
              open={allowMenuOpen}
              onOpenChange={open => {
                setAllowMenuOpen(open);
                if (open) setDenyMenuOpen(false);
              }}
              menuLabel="更多允许范围"
              trigger={
                <Button
                  ref={allowCaretBtnRef}
                  variant={allowVariant}
                  size="md"
                  iconOnly
                  disabled={locked}
                  aria-label="更多允许范围"
                  className={cn("approval-split-caret w-[26px] min-w-[26px] rounded-l-none border-l-0 px-0", !defaultToNo && "primary")}
                >
                  {/* 对齐 6072e9be6 conversation.css:1563-1564：PC 审批拆分主按钮下拉区宽固定 26px、箭头固定 14px。 */}
                  <Icon name="chevronDown" size={14} />
                </Button>
              }
            />
          </div>
        ) : (
          <Button
            variant={allowVariant}
            size="md"
            disabled={locked}
            loading={approval.status === "submitting"}
            onClick={() => pickOption(decisionPlan.primaryAllow!)}
            className="approval-split-main"
          >
            {decisionPlan.primaryAllow.label}
          </Button>
        )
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
  const [allowMenuOpen, setAllowMenuOpen] = useState(false);
  const [denyMenuOpen, setDenyMenuOpen] = useState(false);
  const [planFeedbackDrafts, setPlanFeedbackDrafts] = useState<Readonly<Record<string, string>>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingApprovalConfirm | null>(null);
  const [bodyHasOverflow, setBodyHasOverflow] = useState(false);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const scrollInnerRef = useRef<HTMLDivElement | null>(null);
  const locked = readOnly || !backendOnline || approval.status === "submitting" || approval.status === "confirming";

  // 边界守卫：并发审批切换（1/N）或当前请求被外部处理自动切入下一项时，立即关闭已展开菜单与二次确认框，防止误批下一请求。
  useEffect(() => {
    setMobileSheetOpen(false);
    setAllowMenuOpen(false);
    setDenyMenuOpen(false);
    setPendingConfirm(null);
  }, [approval.id]);

  useEffect(() => {
    if (!isMobile || locked) setMobileSheetOpen(false);
    if (isMobile || locked) {
      setAllowMenuOpen(false);
      setDenyMenuOpen(false);
    }
  }, [isMobile, locked]);

  useEffect(() => {
    const el = scrollBodyRef.current;
    if (!el) {
      setBodyHasOverflow(false);
      return;
    }
    const syncOverflow = () => setBodyHasOverflow(el.scrollHeight > el.clientHeight + 1);
    syncOverflow();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(syncOverflow);
    ro.observe(el);
    if (scrollInnerRef.current) ro.observe(scrollInnerRef.current);
    return () => ro.disconnect();
  }, [approval.id, approval.command, approval.files, approval.description, approval.planMarkdown]);

  const decisionPlan = useMemo(() => resolveApprovalDecisionPlan(approval), [approval]);

  // 用户要求（approvals.js:412,451 & conversation.css:1336）：
  // - 网页处理 Claude 计划审批（kind === "plan"）：计划正文是 Markdown，使用界面字体与正常换行；
  // - 网页可关闭原版终端回退菜单（只取消、不回退，关闭前保留二次确认避免打断终端选择）。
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
    /* OPT-020（2026-12-24 定稿）：审批卡片改为三段式吸顶（头）/ 唯一中部滚动层（内容）/ 吸底（底栏），
       彻底杜绝命令框与外卡双滚动条并保证展开长命令或长文件列表时不顶走底部审批按钮。 */
    <section
      data-role="approval-dock-card"
      data-dock-layer="approval"
      data-approval-kind={approval.kind}
      aria-label={cardAriaLabel}
      className="approval-card flex max-h-[min(360px,46vh)] max-h-[min(360px,46dvh,var(--approval-available-height,46dvh))] w-full min-w-0 flex-col overflow-visible rounded-[20px] border border-line bg-side text-fg max-[760px]:max-h-[min(300px,44vh)] max-[760px]:max-h-[min(300px,44dvh,var(--approval-available-height,44dvh))] max-[760px]:rounded-[18px]"
    >
      <div className="approval-card-head shrink-0 px-3 pt-2.5 pb-1 max-[760px]:px-2.5 max-[760px]:pt-[9px]">
        <ApprovalCardHeaderRow
          approval={approval}
          identity={identity}
          deckEntries={deckEntries}
          safeDeckIdx={safeDeckIdx}
          totalApprovalCount={totalApprovalCount}
          onSelectDeckRequest={onSelectDeckRequest}
          onCollapse={onCollapse}
        />
      </div>

      <div
        ref={scrollBodyRef}
        className="approval-card-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-3 pb-1.5 max-[760px]:px-2.5"
      >
        {/* 按 approval.id 重置展开态，避免多请求 1/N 切换时把前一项的命令/文件展开态串带到下一项；内层容器供 ResizeObserver 感知展开高度变化。 */}
        <div ref={scrollInnerRef}>
          <ApprovalCardBodyDetails key={approval.id} approval={approval} />
        </div>
      </div>

      <div
        className={cn(
          "approval-card-foot shrink-0 border-t px-3 pt-1.5 pb-2.5 max-[760px]:px-2.5 max-[760px]:pb-[9px]",
          bodyHasOverflow ? "border-line" : "border-transparent",
        )}
      >
        {specialFooter !== undefined ? (
          specialFooter
        ) : (
          <ApprovalActionFooter
            approval={approval}
            locked={locked}
            isMobile={isMobile}
            mobileSheetOpen={mobileSheetOpen}
            setMobileSheetOpen={setMobileSheetOpen}
            allowMenuOpen={allowMenuOpen}
            setAllowMenuOpen={setAllowMenuOpen}
            denyMenuOpen={denyMenuOpen}
            setDenyMenuOpen={setDenyMenuOpen}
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
      </div>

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
  isDesktopClient,
  isAndroidContainer,
  readOnly = false,
  backendOnline = true,
  className,
}: ApprovalDockProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const isMobile = useIsMobileViewport(isMobileViewport, { isDesktopClient, isAndroidContainer });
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
